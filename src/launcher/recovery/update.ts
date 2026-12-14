import { randomUUID } from "node:crypto";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { refuseDuringRestore, storePath } from "../../restore-marker.ts";
import { readDataVersion } from "../../data-version.ts";
import { resolveNpm } from "../../npm-cli.ts";
import {
    checkSpace,
    copyEntries,
    digest,
    inside,
    inventory,
    bytesOf,
    writeEntry,
    type Entry,
} from "./files.ts";
import { makeBackup, readJson } from "./backup.ts";
import { stopped } from "../maintenance.ts";
import { isLockHeldByPid } from "../../server/runtime/lock.ts";
import { renameWithRetry } from "../../server/runtime/paths.ts";
import { waitForNadiReady } from "../running.ts";
import { controlManagedService, inspectManagedService } from "../service.ts";
import {
    inspectLocalComputerRunning,
    refuseCamofoxWriter,
    startLocalComputer,
    stopLocalComputer,
} from "./volume.ts";
import {
    applyStash,
    cancellableCommand,
    checkForUpdate,
    clearEdits,
    command,
    createStash,
    dropStash,
    editsId,
    git,
    headSha,
    isGitCheckout,
    moveBack,
    moveTo,
    position,
    refuseObstructions,
    refuseSchemaDowngrade,
    refuseSqliteDowngrade,
    refuseUnpublishedCommits,
    trackedChanges,
    untrackedFiles,
    type CommandError,
    type Position,
    type UpdateCheckResult,
} from "./update-git.ts";
import {
    CHANNELS,
    isChannel,
    readUpdateState,
    recordUpdate,
    recordUpdateStart,
    sanitize,
    saveChannel,
    type Channel,
    type LastUpdate,
    type UpdateOutcome,
} from "./update-state.ts";

/** How long a service that was told to stop may take to release its data locks. */
const LOCK_WAIT = 30_000;
const READY_WAIT = 30_000;

type Run = (binary: string, args: string[], cwd: string, timeout: number) => Promise<string>;

function npmCi(checkout: string, run: Run): Promise<string> {
    const { command, prefixArgs } = resolveNpm({ posixOrder: "path-first" });

    return run(command, [...prefixArgs, "ci"], checkout, 20 * 60_000);
}

/** Doctor exits with 1 and explains itself on stdout when something blocks a start. */
function doctorError(error: unknown): Error {
    try {
        const { checks } = JSON.parse((error as CommandError).stdout) as {
            checks: { id: string; detail: string; blocking?: boolean }[];
        };
        const blocking = checks.filter((check) => check.blocking);

        return new Error(
            sanitize(
                `Doctor failed. ${blocking.map(({ id, detail }) => `${id}: ${detail}`).join("\n")}`,
            ),
        );
    } catch {
        return error as Error;
    }
}

async function installAndCheck(
    checkout: string,
    data: string,
    port: number,
    run: Run = command,
): Promise<void> {
    checkSpace(checkout, 128 * 1024 * 1024);
    await npmCi(checkout, run);
    const report = await run(
        process.execPath,
        ["bin/nadi.js", "doctor", "--data", data, "--port", String(port), "--json"],
        checkout,
        90_000,
    ).catch((error: unknown) => {
        throw doctorError(error);
    });

    if (!(JSON.parse(report) as { ok?: unknown }).ok) {
        throw new Error("Doctor did not confirm the new checkout is usable.");
    }
}

function nadiSource(path: string, strict = false): boolean {
    try {
        const packageData = readJson(join(path, "package.json"), 1024 * 1024) as { name?: unknown };

        return (
            packageData.name === "nadi" &&
            lstatSync(join(path, "package-lock.json")).isFile() &&
            lstatSync(join(path, "bin", "nadi.js")).isFile() &&
            (!strict ||
                (lstatSync(join(path, "src", "server", "main.ts")).isFile() &&
                    lstatSync(join(path, "src", "launcher", "main.ts")).isFile()))
        );
    } catch {
        return false;
    }
}

/** Browser uploads may only contain regular files/directories and have a bounded expanded size. */
async function checkZipEntries(program: string, archive: string, stage: string, windows: boolean) {
    const args = windows ? ["-tvf", archive] : ["-Z", "-l", archive];
    const lines = (await command(program, args, stage)).split(/\r?\n/);
    const entry = windows
        ? /^[-d]\S+\s+\d+\s+\S+\s+\S+\s+(\d+)\s/
        : /^[-d]\S+\s+\S+\s+\S+\s+(\d+)\s/;
    let total = 0;

    for (const line of windows ? lines : lines.slice(2, -1)) {
        const bytes = entry.exec(line)?.[1];

        if (bytes === undefined) {
            throw new Error("ZIP contains a link, special file, or unreadable entry.");
        }

        total += Number(bytes);
    }

    if (total > 512 * 1024 * 1024) {
        throw new Error("ZIP expands beyond 512 MiB.");
    }

    checkSpace(stage, total);
}

async function unpack(archive: string, stage: string, strict = false): Promise<string> {
    const windows = process.platform === "win32";
    const program = windows ? "tar.exe" : "unzip";
    // Use the OS extractor on a trusted Nadi release, but refuse paths outside the staging folder.
    const names = (
        await command(program, windows ? ["-tf", archive] : ["-Z1", archive], stage)
    ).split(/\r?\n/);

    if (names.some((name) => /^[\\/]|^[A-Za-z]:|\\/.test(name) || name.split("/").includes(".."))) {
        throw new Error("ZIP contains paths outside the release folder.");
    }

    if (strict) {
        if (names.some((name) => /[\x00-\x1f:]|[ .](?:\/|$)/.test(name))) {
            throw new Error("ZIP contains unsupported paths.");
        }

        await checkZipEntries(program, archive, stage, windows);
    }

    if (process.platform === "darwin") {
        await command("/usr/bin/ditto", ["-x", "-k", archive, stage], stage, 5 * 60_000);
    } else {
        await command(program, windows ? ["-xf", archive] : ["-q", archive], stage, 5 * 60_000);
    }

    const children = readdirSync(stage, { withFileTypes: true });
    const source =
        children.length === 1 && children[0]!.isDirectory()
            ? join(stage, children[0]!.name)
            : stage;

    if (!nadiSource(source, strict)) {
        throw new Error("ZIP does not contain a Nadi checkout with a lockfile.");
    }

    return source;
}

function zipVersion(source: string, data: string): string {
    const { version, dependencies } = readJson(join(source, "package.json"), 1024 * 1024) as {
        version?: unknown;
        dependencies?: Record<string, string | undefined>;
    };

    if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)) {
        throw new Error("ZIP does not declare a Nadi package version.");
    }

    const versions = ["src/data-version.ts", "src/server/storage/data-version.ts"];
    const file = versions.map((path) => join(source, path)).find(existsSync);
    const info = file ? lstatSync(file) : undefined;
    const marker = /^export const (?:NADI_)?DATA_VERSION = (\d+);/m;
    const text = file && info?.isFile() && info.size < 64 * 1024 ? readFileSync(file, "utf8") : "";
    const supported = file ? Number(marker.exec(text)?.[1]) : 0;

    if (!Number.isSafeInteger(supported) || (readDataVersion(data) ?? 0) > supported) {
        throw new Error("Downgrade refused: the ZIP does not support this data folder's version.");
    }

    refuseSqliteDowngrade(data, dependencies?.["@earendil-works/pi-durable"]);

    return version;
}

async function withZip<T>(archive: string, dir: string, use: (source: string) => T | Promise<T>) {
    const stage = mkdtempSync(join(dir, ".nadi-update-"));

    try {
        return await use(await unpack(archive, stage, true));
    } finally {
        removeTree(stage);
    }
}

export function inspectZipArchive(archive: string, data: string) {
    return withZip(resolve(archive), tmpdir(), (source) => ({
        targetVersion: zipVersion(source, data),
    }));
}

async function stageZip(
    checkout: string,
    from: string,
    data: string,
    port: number,
): Promise<string> {
    const parent = dirname(checkout);
    const final = join(parent, `${basename(checkout)}-updated-${randomUUID().slice(0, 8)}`);
    const stage = mkdtempSync(join(parent, ".nadi-update-"));

    try {
        const source = resolve(from);
        const info = lstatSync(source);
        let staged: string;

        if (info.isFile() && source.toLowerCase().endsWith(".zip")) {
            checkSpace(parent, info.size);
            staged = await unpack(source, stage);
        } else if (info.isDirectory() && nadiSource(source) && !inside(source, stage)) {
            const entries = inventory(source, new Set([".git", "node_modules", ".env"]));

            checkSpace(parent, bytesOf(entries));
            copyEntries(source, stage, entries);
            staged = stage;
        } else {
            throw new Error(
                "Pass --from with a trusted Nadi ZIP or a separate extracted release folder.",
            );
        }

        await installAndCheck(staged, data, port);
        renameWithRetry(staged, final);

        return final;
    } finally {
        rmSync(stage, { recursive: true, force: true });
    }
}

const short = (sha: string) => sha.slice(0, 7);

async function backUp(data: string, checkout: string, launchData: string) {
    const backup =
        existsSync(data) && statSync(data).isDirectory()
            ? await makeBackup(data, checkout, undefined, launchData)
            : undefined;

    console.log(`Backup: ${backup ?? "none — no data folder yet"}`);

    return backup;
}

async function refuseLocalChanges(checkout: string): Promise<void> {
    const changes = await trackedChanges(checkout);

    if (changes.length > 0) {
        throw new Error(
            `Update refused: the checkout has local changes. Preserve them first, or pass --stash to put them back after the update:\n${changes.map((path) => `  ${sanitize(path)}`).join("\n")}`,
        );
    }
}

/**
 * A stop signal, or the launcher's message, cancels npm or Doctor. Then the update rolls back instead of
 * dying halfway.
 */
async function uninterrupted<T>(work: (cancel: AbortSignal) => Promise<T>): Promise<T> {
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    const controller = new AbortController();

    const cancel = (signal: string) => {
        controller.abort(new Error(`Update interrupted (${signal}).`));
    };

    const onMessage = (message: { type?: unknown } | null) => {
        if (message?.type === "cancel-update") {
            cancel("Nadi is quitting");
        }
    };

    for (const signal of signals) {
        process.on(signal, cancel);
    }

    if (process.send) {
        process.on("message", onMessage);
    }

    try {
        return await work(controller.signal);
    } finally {
        for (const signal of signals) {
            process.off(signal, cancel);
        }

        // A listener left here would keep this process running.
        process.off("message", onMessage);
    }
}

/** What the update has changed so far, which is what a rollback must undo. */
interface Changes {
    /** The stash with the local edits, kept until Doctor passes or a rollback puts them back. */
    stash?: string;
    /** The edits that stash put on the new commit, as `editsId` sees them. */
    edits?: string;
    /** True once the edits are in the tree, so the stash is only a copy. */
    applied?: boolean;
    /** The previous node_modules, kept beside the new one until Doctor passes. */
    modules?: string;
    /** "moving" while a step can leave the tree halfway: a rollback then clears it by force. */
    git?: "moving" | "moved";
}

async function install(
    checkout: string,
    target: UpdateCheckResult,
    stash: boolean,
    changes: Changes,
    cancel: AbortSignal,
    prepare: () => Promise<void>,
): Promise<void> {
    if (stash && (await trackedChanges(checkout)).length > 0) {
        changes.stash = await createStash(checkout);
        await git(checkout, ["reset", "--quiet", "--hard", "HEAD"]);
    }

    const modules = join(checkout, "node_modules");

    if (existsSync(modules)) {
        const previous = join(checkout, `.nadi-prev-node_modules-${randomUUID().slice(0, 8)}`);

        renameWithRetry(modules, previous);
        changes.modules = previous;
    }

    cancel.throwIfAborted();
    changes.git = "moving";
    await moveTo(checkout, target);
    changes.git = "moved";
    cancel.throwIfAborted();

    // Before npm and Doctor, so they check the code that will really run.
    if (changes.stash) {
        changes.git = "moving";
        changes.applied = await putBack(checkout, changes.stash, target.targetSha);
        changes.edits = changes.applied ? await editsId(checkout) : undefined;
        changes.git = "moved";
        cancel.throwIfAborted();
    }

    await prepare();
    cancel.throwIfAborted();
}

/** Needs no network. Returns the stash that still holds local edits, if they could not be put back. */
async function rollBack(
    checkout: string,
    before: Position,
    changes: Changes,
): Promise<string | undefined> {
    if (changes.edits) {
        await clearEdits(checkout, changes.edits);
        changes.edits = undefined;
    }

    if (changes.git) {
        await moveBack(checkout, before, changes.git === "moving");
    }

    // Once Git moved, any node_modules here is the failed install's: the previous one was set aside.
    const modules = join(checkout, "node_modules");

    if (changes.git) {
        rmSync(modules, { recursive: true, force: true, maxRetries: 3 });
    }

    if (changes.modules) {
        renameWithRetry(changes.modules, modules);
        changes.modules = undefined;
    }

    if (changes.stash && (await putBack(checkout, changes.stash, before.sha))) {
        await discardStash(checkout, changes.stash);

        return undefined;
    }

    return changes.stash;
}

/** False when the edits do not fit and stay only in the stash. */
async function putBack(checkout: string, oid: string, head: string): Promise<boolean> {
    if (await applyStash(checkout, oid, head)) {
        return true;
    }

    console.error(
        `Your local changes no longer apply cleanly. They are safe in stash ${oid}: put them back with \`git stash apply ${oid}\`.`,
    );

    return false;
}

/** The edits are in the tree, so a stash that cannot be dropped is only a spare copy. */
async function discardStash(checkout: string, oid: string): Promise<void> {
    try {
        await dropStash(checkout, oid);
    } catch (error) {
        console.error(
            `Your local changes are back, but their stash ${oid} could not be removed. ${messageOf(error)}`,
        );
    }
}

/** Everything that can be decided while Nadi still runs. */
interface Plan {
    target: UpdateCheckResult;
    before: Position;
    stash: boolean;
    refuseUnsafe(): Promise<void>;
}

/** Undefined when there is nothing to install, which it then reports. */
async function planUpdate(
    checkout: string,
    data: string,
    { channel = readUpdateState(data).channel, stash = false }: UpdateOptions,
): Promise<Plan | undefined> {
    const target = await checkForUpdate(checkout, channel);
    const { targetSha, targetRef } = target;

    if (target.upToDate) {
        recordUpdate(data, { lastCheck: target });
        console.log(`Already up to date (${targetRef} @ ${short(targetSha)}).`);

        return undefined;
    }

    resolveNpm({ posixOrder: "path-first" });

    if (lstatSync(join(checkout, "node_modules"), { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error("Update refused: node_modules is linked to another checkout.");
    }

    const before = await position(checkout);

    const refuseUnsafe = async () => {
        if ((await headSha(checkout)) !== target.currentSha) {
            throw new Error("The checkout changed during the update; update refused.");
        }

        if (channel === "main") {
            await refuseUnpublishedCommits(checkout, targetSha);
        }

        await (stash ? refuseObstructions : refuseLocalChanges)(checkout);
    };

    await refuseUnsafe();

    return { target, before, stash, refuseUnsafe };
}

/** Back up, install and check, or roll back. Caller owns both store locks. */
async function applyPlan(
    { checkout, data, launchData, port }: Installation,
    { target, before, stash, refuseUnsafe }: Plan,
    cancel: AbortSignal,
    tree: Tree,
): Promise<void> {
    const { targetSha, targetRef, channel } = target;

    await refuseSchemaDowngrade(checkout, data, targetSha);
    console.log(
        `Previous Git SHA: ${before.sha}. If interrupted, rerun the installer in this checkout. To roll back after starting the new build (in case the database schema migrated), stop Nadi, keep the migrated data folder, restore the pre-update backup printed below with \`nadi restore <backup>\`, then check out ${before.sha} separately and install its dependencies before using --data "${launchData}".`,
    );
    const backup = await backUp(data, checkout, launchData);

    cancel.throwIfAborted();
    // A backup can take minutes, enough for someone to commit or edit.
    await refuseUnsafe();
    const changes: Changes = {};
    const record = {
        at: new Date().toISOString(),
        channel,
        fromSha: before.sha,
        toSha: targetSha,
        targetRef,
        computerChanged: target.computerChanged,
        launcherChanged: target.launcherChanged,
        backup,
    };

    // Replaced by the real outcome below. It stays only when the updater is killed halfway.
    recordUpdateStart(data, {
        ...record,
        ok: false,
        error: "The update was interrupted halfway.",
        rolledBack: false,
        unrecoverable: true,
    });
    tree.runnable = false;

    try {
        await install(checkout, target, stash, changes, cancel, () =>
            installAndCheck(checkout, data, port, (...step) => cancellableCommand(cancel, ...step)),
        );
    } catch (error) {
        const reason = messageOf(error);
        let kept = changes.stash;
        let outcome = `Rolled back to ${before.branch ?? "detached"} @ ${before.sha}.`;
        let rolledBack = true;

        try {
            kept = await rollBack(checkout, before, changes);
            tree.runnable = true;
        } catch (failure) {
            rolledBack = false;
            outcome = [
                `ROLLBACK FAILED: ${messageOf(failure)}`,
                "Do not start Nadi from this checkout yet. Kept for recovery:",
                `  previous Git SHA: ${before.sha}${before.branch ? ` (branch ${before.branch})` : ""}`,
                `  previous local main: ${before.main ?? "none"}`,
                `  previous node_modules: ${changes.modules ?? "in place"}`,
                `  stash with your changes: ${changes.stash ?? "none"}`,
                `  data backup: ${backup ?? "none"}`,
            ].join("\n");
        }

        const message = `Update to ${targetRef} failed: ${reason}\n${outcome}`;

        recordUpdate(
            data,
            {
                lastUpdate: {
                    ...record,
                    ok: false,
                    error: reason,
                    rolledBack,
                    unrecoverable: !rolledBack,
                    stash: kept,
                },
            },
            message,
        );

        throw new Error(message, { cause: error });
    }

    tree.runnable = true;
    // The new build is installed and checked: from here on problems are reported, not rolled back.
    await finish(checkout, target, changes, data, record);
}

async function finish(
    checkout: string,
    target: UpdateCheckResult,
    changes: Changes,
    data: string,
    record: Omit<LastUpdate, "ok">,
): Promise<void> {
    const { targetRef, targetSha } = target;
    const stash = changes.applied ? undefined : changes.stash;

    if (changes.stash && changes.applied) {
        await discardStash(checkout, changes.stash);
    }

    if (changes.modules) {
        try {
            rmSync(changes.modules, { recursive: true, force: true, maxRetries: 3 });
        } catch {
            console.error(`Could not delete ${changes.modules}. It is no longer needed.`);
        }
    }

    recordUpdate(
        data,
        { lastCheck: undefined, lastUpdate: { ...record, ok: true, stash } },
        `Updated ${record.fromSha} to ${targetRef} @ ${targetSha}.`,
    );
    console.log(`Updated to ${targetRef} @ ${short(targetSha)} and Doctor passed.`);

    if (target.computerChanged) {
        console.log("The Computer image changed: rebuild it in Settings → Computer.");
    }
}

function messageOf(error: unknown): string {
    return sanitize(error instanceof Error ? error.message : String(error), 4000);
}

export interface UpdateOptions {
    /** For this update only; otherwise the saved channel. */
    channel?: Channel;
    stash?: boolean;
}

/** Which Nadi to update. `launchData` is the data path as the owner wrote it. */
interface Installation {
    checkout: string;
    data: string;
    launchData: string;
    port: number;
}

/** False while an update is halfway, and after a rollback that failed: nothing may start from it then. */
interface Tree {
    runnable: boolean;
}

/** The active managed service, once it is proven to run exactly this installation. */
function activeService({ checkout, data, port }: Installation): boolean {
    const service = inspectManagedService();

    if (service.unknown) {
        throw new Error(
            "Update refused: could not check whether the Nadi service is running. Nothing was changed. Run the update from your own login session, with access to the user service manager (`nadi service status` must work there).",
        );
    }

    if (!service.managed || !service.active) {
        return false;
    }

    if (
        !service.checkout ||
        !service.data ||
        storePath(service.checkout) !== checkout ||
        storePath(service.data) !== data ||
        service.port !== port
    ) {
        throw new Error(
            `Update refused: the running Nadi service is another installation. Nothing was stopped. To update that one, run this from ${service.checkout ?? "its checkout"}:\n  node bin/nadi.js update --data "${service.data ?? "<data-folder>"}" --port ${service.port ?? "<port>"}`,
        );
    }

    return true;
}

/** Stopping the service also ends every command started by it, such as an update run by a bot. */
function refuseInsideService(): void {
    let cgroup = "";

    try {
        cgroup = readFileSync(process.env.NADI_CGROUP_FILE ?? "/proc/self/cgroup", "utf8");
    } catch {
        // Only Linux has it.
    }

    if (/\/nadi\.service(\/|$)/m.test(cgroup)) {
        throw new Error(
            "Update refused: this command runs inside the Nadi service, so stopping Nadi would end it halfway. Nothing was stopped. Update from Settings → Server, or from a terminal outside Nadi.",
        );
    }
}

/**
 * A backup needs the Computer stopped. It runs again afterwards, unless the checkout cannot run.
 * Returns the id of a Computer that could not be started again after work that succeeded.
 */
async function withComputerStopped(
    data: string,
    tree: Tree,
    work: () => Promise<void>,
): Promise<string | undefined> {
    const computer = existsSync(data) ? await inspectLocalComputerRunning() : undefined;

    if (computer === undefined) {
        await work();

        return undefined;
    }

    await refuseCamofoxWriter(computer);
    let down: string | undefined;

    try {
        console.log("Stopping the Computer during the update.");
        stopLocalComputer(computer);
        await work();
    } finally {
        if (tree.runnable) {
            // Also after a failed stop: Docker may have stopped it anyway, and starting it twice is harmless.
            try {
                startLocalComputer(computer);
                console.log("The Computer is running again.");
            } catch (error) {
                down = computer.id;
                console.error(
                    `Could not start the Computer again: ${messageOf(error)} Start it with \`docker start ${down}\`.`,
                );
            }
        } else {
            console.error(
                `The Computer stays stopped, because the checkout needs repair first. Afterwards start it with \`docker start ${computer.id}\`.`,
            );
        }
    }

    const { lastUpdate } = readUpdateState(data);

    // Recorded before Nadi starts again, so Settings can show it.
    if (down && lastUpdate?.ok) {
        recordUpdate(data, { lastUpdate: { ...lastUpdate, computerDown: down } });
    }

    return down;
}

/**
 * Start Nadi again; false when that failed. It restarts rather than starts, so a stop that timed out or is
 * still under way cannot end Nadi afterwards. A service manager can refuse meanwhile: try a few times.
 */
async function bringBack(): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
        try {
            controlManagedService("restart");
            console.log("Nadi was started again.");

            return true;
        } catch (error) {
            if (attempt === 5) {
                console.error(`Nadi could not be started again: ${messageOf(error)}`);

                return false;
            }

            await sleep(1000);
        }
    }
}

/** After a failed update, beside its error: whether the Nadi from before came back. */
async function reportRestored(port: number): Promise<void> {
    if (await waitForNadiReady(port, READY_WAIT)) {
        console.log(`Nadi is ready again on port ${port}, without the update.`);
    } else {
        console.error(
            `Nadi was started again without the update, but is not ready after ${READY_WAIT / 1000} seconds. Check \`nadi service status\`.`,
        );
    }
}

/** After an installed update. `down` is the Computer that could not be started again. */
async function reportUpdated(port: number, started: boolean, down?: string): Promise<void> {
    const ready = started && (await waitForNadiReady(port, READY_WAIT));

    if (ready) {
        console.log(`Nadi is ready on port ${port}.`);
    } else {
        console.error(
            started
                ? `The update is installed, but Nadi is not ready after ${READY_WAIT / 1000} seconds. Check \`nadi service status\` before you restart it.`
                : "The update is installed, but Nadi did not start. Check `nadi service status`, then run `nadi service start`.",
        );
        process.exitCode = 1;
    }

    if (down) {
        reportComputerDown(ready ? "Nadi ready" : "Nadi not ready", down);
    }
}

function reportComputerDown(nadi: string, computer: string): void {
    console.error(`Update installed; ${nadi}; Computer not restarted (${computer}).`);
    process.exitCode = 1;
}

/** Stop the managed service, update, and start it again unless the checkout cannot run. */
async function updateService(nadi: Installation, plan: Plan): Promise<void> {
    const tree: Tree = { runnable: true };
    let started = false;
    let down: string | undefined;

    try {
        down = await uninterrupted(async (cancel) => {
            try {
                console.log("Stopping Nadi during the update.");
                controlManagedService("stop");

                return await stopped(
                    nadi.data,
                    () => {
                        cancel.throwIfAborted();

                        return withComputerStopped(nadi.data, tree, () =>
                            applyPlan(nadi, plan, cancel, tree),
                        );
                    },
                    false,
                    LOCK_WAIT,
                );
            } finally {
                // The locks are free by now, so the server can take them.
                if (tree.runnable) {
                    started = await bringBack();
                } else {
                    console.error("Nadi stays stopped, because its checkout needs repair first.");
                }
            }
        });
    } catch (error) {
        if (started) {
            await reportRestored(nadi.port);
        }

        throw error;
    }

    await reportUpdated(nadi.port, started, down);
}

/** The exact move the owner confirmed in Settings. */
interface Expected {
    from: string;
    to: string;
}

/** Returns once the launcher has it: a failed update exits right after. Without a launcher to tell, it does nothing. */
async function reportOutcome(outcome: UpdateOutcome): Promise<void> {
    if (process.send) {
        await new Promise<void>((sent) => process.send!(outcome, () => sent()));
    }
}

/**
 * Run by the launcher after its server stopped for an update from Settings. The launcher starts the server
 * again only when the reported outcome allows it. Settings reads update.json, so every failure is recorded there.
 */
async function updateUnderLauncher(
    nadi: Installation,
    channel: Channel,
    expected: Expected | { archive: string; sha256: string },
): Promise<void> {
    const { checkout, data } = nadi;
    const tree = { runnable: true };
    let launcherChanged: boolean | undefined;
    const zip = "archive" in expected;
    const record = {
        at: new Date().toISOString(),
        channel,
        fromSha: zip ? "" : expected.from,
        toSha: zip ? expected.sha256 : expected.to,
        targetRef: "ZIP",
        computerChanged: false,
        launcherChanged: false,
    };

    const work = async (cancel: AbortSignal) => {
        if (zip) {
            return applyZip(nadi, expected.archive, record, tree, cancel, () => {
                launcherChanged = true;
            });
        }

        const plan =
            (await headSha(checkout)) === expected.from
                ? await planUpdate(checkout, data, { channel })
                : undefined;

        if (plan?.before.sha !== expected.from || plan.target.targetSha !== expected.to) {
            throw new Error(
                "Update refused: the installed or the offered version changed after you confirmed. Check for updates again.",
            );
        }

        cancel.throwIfAborted();

        return withComputerStopped(data, tree, async () => {
            await applyPlan(nadi, plan, cancel, tree);
            launcherChanged = plan.target.launcherChanged;
        });
    };

    try {
        const down = await uninterrupted((cancel) =>
            stopped(data, () => work(cancel), false, LOCK_WAIT, { underLauncher: true }),
        );

        if (down) {
            reportComputerDown("Nadi starts next", down);
        }
    } catch (error) {
        const { lastUpdate, lastCheck } = readUpdateState(data);
        const recorded = lastUpdate !== undefined && lastUpdate.at >= record.at;
        const failed = zip ? launcherChanged === undefined : !recorded;
        const reason = messageOf(error);

        if (failed && isLockHeldByPid(join(data, "launcher.lock"), process.ppid)) {
            if (!zip) {
                record.targetRef =
                    lastCheck?.targetSha === record.toSha
                        ? lastCheck.targetRef
                        : short(record.toSha);
            }

            const lastUpdate = {
                ...record,
                ok: false,
                error: reason,
                rolledBack: tree.runnable,
                unrecoverable: !tree.runnable || undefined,
            };
            const log = zip ? reason : `Update not started: ${reason}`;

            recordUpdate(data, { lastUpdate }, log);
        }

        throw error;
    } finally {
        const { runnable } = tree;
        const installed = launcherChanged !== undefined;

        await reportOutcome({ type: "update-outcome", runnable, installed, launcherChanged });
    }
}

const keepZipEntry = (name: string) =>
    [".git", ".env", ".worktrees"].includes(name.toLowerCase()) ||
    name.toLowerCase().startsWith(".nadi-");
const zipRoots = (path: string) => readdirSync(path).filter((name) => !keepZipEntry(name));
const removeTree = (path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 3 });

function zipEntries(source: string): Entry[] {
    const reserved = readdirSync(source).filter(keepZipEntry);
    const modules = readdirSync(source).find((name) => name.toLowerCase() === "node_modules");
    const skip = new Set(modules ? [...reserved, modules] : reserved);

    return inventory(source, skip);
}

function gitUntrackedCollision(untracked: string[], entries: Entry[]): string | undefined {
    for (const raw of untracked) {
        const file = raw.replace(/\/$/, "");

        for (const entry of entries) {
            if (
                file === entry.path ||
                entry.path.startsWith(`${file}/`) ||
                (entry.kind !== "dir" && file.startsWith(`${entry.path}/`))
            ) {
                return file;
            }
        }
    }

    return undefined;
}

function restoreOverlay(
    checkout: string,
    previous: string,
    created: string[],
    moved: string[],
    installing: boolean,
) {
    if (installing) {
        removeTree(join(checkout, "node_modules"));
    }

    for (let index = created.length - 1; index >= 0; index -= 1) {
        removeTree(join(checkout, created[index]!));
    }

    for (let index = moved.length - 1; index >= 0; index -= 1) {
        const rel = moved[index]!;
        const dest = join(checkout, rel);

        removeTree(dest);
        mkdirSync(dirname(dest), { recursive: true });
        renameWithRetry(join(previous, rel), dest);
    }
}

async function swapZipOverlay(
    checkout: string,
    source: string,
    entries: Entry[],
    install: () => Promise<void>,
    tree: Tree,
) {
    const previous = join(checkout, `.nadi-prev-tree-${randomUUID().slice(0, 8)}`);
    const moved: string[] = [];
    const created: string[] = [];
    let installing = false;

    mkdirSync(previous, { mode: 0o700 });
    tree.runnable = false;

    try {
        if (lstatSync(join(checkout, "node_modules"), { throwIfNoEntry: false })) {
            renameWithRetry(join(checkout, "node_modules"), join(previous, "node_modules"));
            moved.push("node_modules");
        }

        for (const entry of entries) {
            const dest = join(checkout, entry.path);
            const existing = lstatSync(dest, { throwIfNoEntry: false });

            if (entry.kind === "dir") {
                if (!existing) {
                    mkdirSync(dest, { mode: 0o700 });
                    created.push(entry.path);
                } else if (!existing.isDirectory()) {
                    mkdirSync(dirname(join(previous, entry.path)), { recursive: true });
                    renameWithRetry(dest, join(previous, entry.path));
                    moved.push(entry.path);
                    mkdirSync(dest, { mode: 0o700 });
                    created.push(entry.path);
                }

                continue;
            }

            if (existing) {
                mkdirSync(dirname(join(previous, entry.path)), { recursive: true });
                renameWithRetry(dest, join(previous, entry.path));
                moved.push(entry.path);
            } else {
                created.push(entry.path);
            }

            writeEntry(source, checkout, entry);
        }

        installing = true;
        await install();
    } catch (error) {
        try {
            restoreOverlay(checkout, previous, created, moved, installing);
        } catch (failure) {
            throw new Error(
                `Rollback failed: ${messageOf(failure)}. Recovery files: ${previous}.`,
                { cause: error },
            );
        }

        tree.runnable = true;
        removeTree(previous);

        throw error;
    }

    tree.runnable = true;

    return previous;
}

async function swapZipTree(
    checkout: string,
    source: string,
    entries: Entry[],
    install: () => Promise<void>,
    tree: Tree,
) {
    const previous = join(checkout, `.nadi-prev-tree-${randomUUID().slice(0, 8)}`);
    let movedTree = false;

    mkdirSync(previous, { mode: 0o700 });
    tree.runnable = false;

    try {
        for (const name of zipRoots(checkout)) {
            renameWithRetry(join(checkout, name), join(previous, name));
        }

        movedTree = true;
        copyEntries(source, checkout, entries);
        await install();
    } catch (error) {
        try {
            for (const name of movedTree ? zipRoots(checkout) : []) {
                removeTree(join(checkout, name));
            }

            for (const name of readdirSync(previous)) {
                renameWithRetry(join(previous, name), join(checkout, name));
            }
        } catch (failure) {
            throw new Error(
                `Rollback failed: ${messageOf(failure)}. Recovery files: ${previous}.`,
                { cause: error },
            );
        }

        tree.runnable = true;
        removeTree(previous);

        throw error;
    }

    tree.runnable = true;

    return previous;
}

function computerTree(path: string) {
    const skip = readdirSync(path).filter((name) => name !== "computer" && name !== "skills");

    return JSON.stringify(inventory(path, new Set(skip)));
}

async function applyZip(
    { checkout, data, launchData, port }: Installation,
    archive: string,
    record: Omit<LastUpdate, "ok">,
    tree: Tree,
    cancel: AbortSignal,
    installed: () => void,
) {
    if (
        inside(checkout, data) ||
        !inside(data, storePath(archive)) ||
        !lstatSync(archive).isFile() ||
        digest(archive) !== record.toSha
    ) {
        throw new Error(
            "Update refused: the ZIP changed or the data folder is not separate from the checkout.",
        );
    }

    resolveNpm({ posixOrder: "path-first" });
    const git = isGitCheckout(checkout);

    return withZip(archive, dirname(checkout), async (source) => {
        const entries = zipEntries(source);

        if (git) {
            if ((await trackedChanges(checkout)).length > 0) {
                throw new Error(
                    "Update refused: commit or stash your Git changes before applying a ZIP update.",
                );
            }

            const collision = gitUntrackedCollision(await untrackedFiles(checkout), entries);

            if (collision) {
                throw new Error(
                    `Update refused: untracked file would be overwritten by the ZIP (${collision}).`,
                );
            }
        }

        record.targetRef = `v${zipVersion(source, data)}`;
        record.computerChanged = computerTree(checkout) !== computerTree(source);

        return await withComputerStopped(data, tree, async () => {
            record.backup = await backUp(data, checkout, launchData);
            cancel.throwIfAborted();
            recordUpdateStart(data, {
                ...record,
                ok: false,
                unrecoverable: true,
                error: "The update was interrupted halfway.",
            });

            const runInstall = async () => {
                await installAndCheck(checkout, data, port, (...step) =>
                    cancellableCommand(cancel, ...step),
                );
                cancel.throwIfAborted();
            };

            const previous = git
                ? await swapZipOverlay(checkout, source, entries, runInstall, tree)
                : await swapZipTree(checkout, source, entries, runInstall, tree);

            installed();
            recordUpdate(data, {
                lastCheck: undefined,
                lastUpdate: { ...record, ok: true, launcherChanged: true },
            });
            removeTree(previous);
            rmSync(archive, { force: true });
        });
    });
}

async function updateGit(nadi: Installation, options: UpdateOptions): Promise<void> {
    const { checkout, data } = nadi;

    if (!activeService(nadi)) {
        // The lock comes before the network: a running Nadi is refused at once.
        await stopped(data, async () => {
            const plan = await planUpdate(checkout, data, options);

            if (plan) {
                const tree: Tree = { runnable: true };
                const down = await uninterrupted((cancel) =>
                    withComputerStopped(data, tree, () => applyPlan(nadi, plan, cancel, tree)),
                );

                console.log("Start Nadi yourself; no service was restarted.");

                if (down) {
                    reportComputerDown("Nadi not started", down);
                }
            }
        });

        return;
    }

    refuseInsideService();
    refuseDuringRestore(data);
    const plan = await planUpdate(checkout, data, options);

    if (!plan) {
        return;
    }

    // The download can take minutes, enough for the service to change.
    if (!activeService(nadi)) {
        throw new Error("The Nadi service was stopped during the check. Run the update again.");
    }

    await updateService(nadi, plan);
}

/** Update an installation without Git, beside the old one. It never touches a service. Caller owns both store locks. */
export async function update(
    checkout: string,
    data: string,
    port: number,
    from?: string,
    launchData = data,
): Promise<string> {
    if (isGitCheckout(checkout)) {
        throw new Error("Git updates use the checkout's remote, not --from.");
    }

    if (from === undefined) {
        throw new Error("ZIP updates need --from <new ZIP or extracted folder>.");
    }

    resolveNpm({ posixOrder: "path-first" });
    console.log(
        `The previous checkout stays at ${checkout}. If the update fails before starting the new build, start ${checkout} with --data "${launchData}". To roll back after starting the new build (in case the database schema migrated), stop Nadi, keep the migrated data folder, and restore the pre-update backup printed below with \`nadi restore <backup>\` before starting ${checkout}.`,
    );
    await backUp(data, checkout, launchData);
    const next = await stageZip(checkout, from, data, port);

    console.log(
        `New checkout: ${next}\nStart from there with --data "${launchData}" --port ${port}.\nFor managed start at login: uninstall from the previous checkout, then install from the new one with the same data and port. For a manual service, update its checkout path. Nothing was restarted.`,
    );

    return next;
}

function printCheck(result: UpdateCheckResult): void {
    const { channel, currentRef, currentSha, targetRef, targetSha, commitCount } = result;

    if (result.upToDate) {
        console.log(`Already up to date (${targetRef} @ ${short(targetSha)}).`);

        return;
    }

    console.log(
        `${commitCount > 0 ? "Update available" : "Older build on this channel"} (${channel}): ${currentRef} @ ${short(currentSha)} → ${targetRef} @ ${short(targetSha)}, ${commitCount} new commit${commitCount === 1 ? "" : "s"}.`,
    );

    for (const subject of result.subjects) {
        console.log(`  - ${subject}`);
    }

    if (result.computerChanged) {
        console.log("The Computer image changes: rebuild it after updating.");
    }
}

/** Only reads the remote: needs no stopped Nadi, and changes neither the branch nor any file. */
async function checkOnly(
    checkout: string,
    data: string,
    channel: Channel,
    json: boolean,
): Promise<void> {
    try {
        const result = await checkForUpdate(checkout, channel);

        recordUpdate(data, { lastCheck: result });

        if (json) {
            console.log(JSON.stringify(result, null, 2));
        } else {
            printCheck(result);
        }
    } catch (error) {
        if (!json) {
            throw error;
        }

        console.log(JSON.stringify({ ok: false, error: messageOf(error) }, null, 2));
        process.exitCode = 1;
    }
}

export interface UpdateFlags {
    check?: boolean;
    json?: boolean;
    channel?: string;
    "set-channel"?: string;
    stash?: boolean;
    from?: string;
    "under-launcher"?: boolean;
    "expected-from"?: string;
    "expected-to"?: string;
    "no-prompt"?: boolean;
    "expected-sha256"?: string;
}

function channelFlag(flags: UpdateFlags, name: "channel" | "set-channel"): Channel | undefined {
    const value = flags[name];

    if (value !== undefined && !isChannel(value)) {
        throw new Error(`--${name} must be one of: ${CHANNELS.join(", ")}`);
    }

    return value;
}

/** The launcher's own call names everything: the channel, and both commits. */
function launcherFlags(flags: UpdateFlags) {
    const { "expected-from": from, "expected-to": to, "expected-sha256": sha256 } = flags;
    const { "under-launcher": under, from: zip, check, json, stash } = flags;
    const incompatible = check || json || stash || flags["set-channel"] !== undefined;
    const error = "These update options cannot be combined.";

    if (sha256 !== undefined) {
        if (
            !under ||
            !zip ||
            !/^[a-f0-9]{64}$/i.test(sha256) ||
            incompatible ||
            from ||
            to ||
            flags.channel !== undefined
        ) {
            throw new Error(error);
        }

        return { expected: { archive: resolve(zip), sha256: sha256.toLowerCase() } };
    }

    if (!flags["under-launcher"] && from === undefined && to === undefined) {
        return undefined;
    }

    const channel = channelFlag(flags, "channel");

    if (!under || !channel || !from || !to || incompatible || zip !== undefined) {
        throw new Error(error);
    }

    return { channel, expected: { from, to } };
}

/** `nadi update`. Checking or choosing a channel never installs anything. */
export async function updateCommand(
    checkout: string,
    data: string,
    launchData: string,
    port: number,
    flags: UpdateFlags,
): Promise<void> {
    const launcher = launcherFlags(flags);

    if (launcher) {
        await updateUnderLauncher(
            { checkout, data, launchData, port },
            launcher.channel ?? readUpdateState(data).channel,
            launcher.expected,
        );

        return;
    }

    const channel = channelFlag(flags, "channel");
    const saved = channelFlag(flags, "set-channel");
    const { check = false, json = false, stash = false, from } = flags;

    if (
        (json && !check) ||
        (stash && (check || saved)) ||
        (channel && saved) ||
        (from !== undefined && (check || stash || channel || saved))
    ) {
        throw new Error("These update options cannot be combined.");
    }

    if (saved) {
        saveChannel(data, saved);

        if (!json) {
            console.log(`Update channel set to ${saved}.`);
        }
    }

    if (check) {
        await checkOnly(checkout, data, channel ?? readUpdateState(data).channel, json);
    } else if (!saved && from === undefined && isGitCheckout(checkout)) {
        await updateGit({ checkout, data, launchData, port }, { channel, stash });
    } else if (!saved) {
        checkout = await stopped(data, () => update(checkout, data, port, from, launchData));
    }

    if (!check && !saved && !flags["no-prompt"] && process.stdin.isTTY) {
        try {
            await promptStarterUpdates(checkout);
        } catch (error) {
            console.error(`Could not refresh starters: ${messageOf(error)}`);
        }
    }
}

async function promptStarterUpdates(checkout: string) {
    const { listStarterUpdates, applyStarterUpdates } = (await import(
        pathToFileURL(join(checkout, "src/server/nadi/bots/bot-packs.ts")).href
    )) as typeof import("../../server/nadi/bots/bot-packs.ts");
    const home = homedir();
    const app = {
        home,
        bots: {
            agentFolders: () => [join(home, ".agents", "agents")],
            resyncAgentFiles: async () => {},
        },
    };
    const { bots, shadowedSkills } = listStarterUpdates(app, checkout);

    if (shadowedSkills.length) {
        console.log(`Local skills override built-in copies: ${shadowedSkills.join(", ")}`);
    }

    if (!bots.length) {
        return;
    }

    for (const bot of bots) {
        console.log(
            `  [${bot.status === "clean" ? "unchanged" : "modified"}] ${sanitize(bot.name)}`,
        );

        if (bot.status === "modified" && bot.diff) {
            const preview = bot.diff.split("\n").slice(0, 12);

            for (const line of preview) {
                console.log(`    ${sanitize(line)}`);
            }
        }
    }

    const readline = createInterface({ input: process.stdin, output: process.stdout });
    const closed = new AbortController();

    readline.once("close", () => closed.abort());

    try {
        const answer = (
            await readline.question(
                "[a] update unchanged / [A] update all (saves .bak) / [n] skip: ",
                { signal: closed.signal },
            )
        ).trim();

        if (answer === "a" || answer === "A") {
            await applyStarterUpdates(
                app,
                bots.filter((bot) => answer === "A" || bot.status === "clean").map(({ id }) => id),
            );
        }
    } catch (error) {
        if (!closed.signal.aborted) {
            throw error;
        }
    } finally {
        readline.close();
    }
}
