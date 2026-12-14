/** The Git side of `nadi update`. Everything is asynchronous, so a server can check without blocking. */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { readDataVersion } from "../../data-version.ts";
import { CHAT_DB, inspectStore } from "./sqlite.ts";
import { sanitize, type Channel } from "./update-state.ts";

const exec = promisify(execFile);
const MAIN = "refs/heads/main";
const QUERY_TIMEOUT = 30_000;
const FETCH_TIMEOUT = 5 * 60_000;
const OUTPUT_LIMIT = 8 * 1024 * 1024;
const KILL_GRACE = 2000;

export interface UpdateCheckResult {
    ok: true;
    channel: Channel;
    remote: string;
    upToDate: boolean;
    currentSha: string;
    currentRef: string;
    currentVersion?: string;
    targetSha: string;
    targetRef: string;
    targetVersion?: string;
    /** Commits the target adds. Zero with `upToDate` false means the target is older. */
    commitCount: number;
    subjects: string[];
    computerChanged: boolean;
    launcherChanged: boolean;
    checkedAt: string;
}

export class CommandError extends Error {
    readonly code: unknown;
    readonly stdout: string;

    constructor(message: string, code: unknown, stdout: string) {
        super(message);
        this.code = code;
        this.stdout = stdout;
    }
}

function commandError(
    binary: string,
    args: string[],
    code: number | string | null | undefined,
    stdout: string,
    stderr: string,
): CommandError {
    const exit = typeof code === "number" ? `exit ${code}` : code;
    const reason = exit ? ` (${exit})` : " or timed out";
    const detail = sanitize(stderr);

    return new CommandError(
        `${basename(binary)} ${args[0]} failed${reason}.${detail && `\n${detail}`}`,
        code,
        stdout,
    );
}

/** Run a command without a terminal. Its error carries the end of stderr, without credentials. */
export async function command(
    binary: string,
    args: string[],
    cwd: string,
    timeout = 60_000,
    env = process.env,
): Promise<string> {
    const running = exec(binary, args, {
        cwd,
        timeout,
        env,
        encoding: "utf8",
        maxBuffer: OUTPUT_LIMIT,
        windowsHide: true,
    });

    running.child.stdin?.end();

    try {
        return (await running).stdout.trimEnd();
    } catch (error) {
        const {
            code,
            stdout = "",
            stderr = "",
        } = error as { code?: number | string; stdout?: string; stderr?: string };

        throw commandError(binary, args, code, stdout, stderr);
    }
}

/** Signal a command and everything it started. Windows has no groups and no gentle signal. */
function signalTree(child: ChildProcess, signal: NodeJS.Signals): void {
    if (process.platform === "win32") {
        execFile("taskkill", ["/T", "/F", "/PID", String(child.pid)], () => child.kill());

        return;
    }

    try {
        process.kill(-child.pid!, signal);
    } catch {
        // The whole group has already ended.
    }
}

/**
 * Like `command`, for long steps that `cancel` must stop. It returns only once the command and what it
 * started have ended, so nothing keeps writing to the checkout during a rollback.
 */
export async function cancellableCommand(
    cancel: AbortSignal,
    binary: string,
    args: string[],
    cwd: string,
    timeout: number,
): Promise<string> {
    cancel.throwIfAborted();
    const child = spawn(binary, args, {
        cwd,
        // Its own process group, so npm's scripts can be stopped with it.
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
    });
    let grace: NodeJS.Timeout | undefined;
    const ended = new Promise<number | string | null>((done) => {
        child.once("error", (error: NodeJS.ErrnoException) => done(error.code ?? null));
        child.once("exit", () => {
            if (grace) {
                signalTree(child, "SIGKILL");
            }
        });
        child.once("close", (exit, signal) => done(exit ?? signal));
    });
    const output = { stdout: "", stderr: "" };

    for (const name of ["stdout", "stderr"] as const) {
        child[name].setEncoding("utf8").on("data", (text: string) => {
            output[name] = (output[name] + text).slice(-OUTPUT_LIMIT);
        });
    }

    const stop = () => {
        if (grace || child.pid === undefined) {
            return;
        }

        signalTree(child, "SIGTERM");
        grace = setTimeout(() => {
            signalTree(child, "SIGKILL");
            // A process that left the group could hold these open and block "close".
            child.stdout.destroy();
            child.stderr.destroy();
        }, KILL_GRACE);
    };

    const timer = setTimeout(stop, timeout);

    cancel.addEventListener("abort", stop);

    try {
        const code = await ended;

        cancel.throwIfAborted();

        if (code !== 0 || grace) {
            throw commandError(
                binary,
                args,
                grace ? undefined : code,
                output.stdout,
                output.stderr,
            );
        }

        return output.stdout.trimEnd();
    } finally {
        clearTimeout(timer);
        clearTimeout(grace);
        cancel.removeEventListener("abort", stop);
    }
}

export function git(checkout: string, args: string[], timeout?: number): Promise<string> {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

    // Inherited from a Git hook, these would point the commands below at another repository.
    for (const name of [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
    ]) {
        delete env[name];
    }

    return command("git", args, checkout, timeout, env);
}

/** For questions Git answers with exit code 1. Any other failure is still an error. */
async function ask(checkout: string, args: string[]): Promise<string | undefined> {
    try {
        return await git(checkout, args);
    } catch (error) {
        if (error instanceof CommandError && error.code === 1) {
            return undefined;
        }

        throw error;
    }
}

export function isGitCheckout(checkout: string): boolean {
    return existsSync(join(checkout, ".git"));
}

export function headSha(checkout: string): Promise<string> {
    return git(checkout, ["rev-parse", "--verify", "HEAD^{commit}"]);
}

export function currentBranch(checkout: string): Promise<string | undefined> {
    return ask(checkout, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
}

export function localMain(checkout: string): Promise<string | undefined> {
    return ask(checkout, ["rev-parse", "--verify", "--quiet", MAIN]);
}

async function isAncestor(checkout: string, older: string, newer: string): Promise<boolean> {
    return (await ask(checkout, ["merge-base", "--is-ancestor", older, newer])) !== undefined;
}

async function packageAt(checkout: string, sha: string) {
    try {
        return JSON.parse(await git(checkout, ["show", `${sha}:package.json`])) as {
            version?: string;
            dependencies?: Record<string, string>;
        };
    } catch {
        return undefined;
    }
}

async function remoteOf(checkout: string, branch: string | undefined): Promise<string> {
    const remote = branch && (await ask(checkout, ["config", "--get", `branch.${branch}.remote`]));

    // "." means the branch follows another local branch.
    return remote && remote !== "." && !remote.startsWith("-") ? remote : "origin";
}

function versionOf(text: string): number[] | undefined {
    return text
        .match(/^v(\d+)\.(\d+)\.(\d+)$/)
        ?.slice(1)
        .map(Number);
}

function compareVersions(a: number[], b: number[]): number {
    return a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
}

function refLines(output: string): [sha: string, ref: string][] {
    return output
        .split("\n")
        .filter((line) => /^[0-9a-f]{40,64}\t/.test(line))
        .map((line) => line.split("\t") as [string, string]);
}

type Target = { sha: string; ref: string; name: string; tags?: Map<string, string> };

/** The newest release tag on the remote itself: a local tag proves nothing about what was released. */
async function stableTarget(checkout: string, remote: string, timeout: number): Promise<Target> {
    const tags = new Map<string, string>();

    // An annotated tag is listed twice; the second line (`^{}`) has the commit it points at.
    for (const [sha, ref] of refLines(
        await git(checkout, ["ls-remote", "--tags", remote], timeout),
    )) {
        const name = ref.replace("refs/tags/", "").replace(/\^\{\}$/, "");

        if (versionOf(name) && (ref.endsWith("^{}") || !tags.has(name))) {
            tags.set(name, sha);
        }
    }

    const newest = [...tags].sort(([a], [b]) => compareVersions(versionOf(b)!, versionOf(a)!))[0];

    if (!newest) {
        throw new Error(
            `No release tag (vX.Y.Z) on ${sanitize(remote)}. Use --channel main to follow its main branch.`,
        );
    }

    return { name: newest[0], sha: newest[1], ref: `refs/tags/${newest[0]}`, tags };
}

async function mainTarget(checkout: string, remote: string, timeout: number): Promise<Target> {
    const main = refLines(await git(checkout, ["ls-remote", remote, MAIN], timeout)).find(
        ([, ref]) => ref === MAIN,
    );

    if (main) {
        return { name: "main", sha: main[0], ref: MAIN };
    }

    const output = await git(checkout, ["ls-remote", "--symref", remote, "HEAD"], timeout);
    const ref = output.match(/^ref: (refs\/heads\/\S+)\tHEAD$/m)?.[1];
    const head = refLines(output).find(([, name]) => name === "HEAD");

    if (!ref || !head) {
        throw new Error(`${sanitize(remote)} has no main or default branch.`);
    }

    return { name: ref.replace("refs/heads/", ""), sha: head[0], ref };
}

/** Ask the remote what this channel offers. Downloads commits, but never moves a branch or a file. */
export async function checkForUpdate(
    checkout: string,
    channel: Channel,
    { timeout = QUERY_TIMEOUT, fetchTimeout = FETCH_TIMEOUT } = {},
): Promise<UpdateCheckResult> {
    if (!isGitCheckout(checkout)) {
        throw new Error(
            "This is not a Git checkout. Update it with --from <new ZIP or extracted folder>.",
        );
    }

    const currentSha = await headSha(checkout);
    const branch = await currentBranch(checkout);
    const remote = await remoteOf(checkout, branch);
    const target = await (channel === "stable" ? stableTarget : mainTarget)(
        checkout,
        remote,
        timeout,
    );
    const upToDate = currentSha === target.sha;

    if (!upToDate) {
        await git(checkout, ["fetch", "--quiet", "--no-tags", remote, target.ref], fetchTimeout);
        const fetched = await git(checkout, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);

        if (fetched !== target.sha) {
            throw new Error(
                `${target.name} moved on ${sanitize(remote)} during the check. Try again.`,
            );
        }
    }

    const range = `${currentSha}..${target.sha}`;
    const subjects = upToDate ? "" : await git(checkout, ["log", "--format=%s", "-n10", range]);

    const changed = async (...paths: string[]) =>
        !upToDate &&
        (await git(checkout, [
            "diff",
            "--name-only",
            "--no-renames",
            currentSha,
            target.sha,
            "--",
            ...paths,
        ])) !== "";

    return {
        ok: true,
        channel,
        remote: sanitize(remote),
        upToDate,
        currentSha,
        currentRef:
            branch ??
            [...(target.tags ?? [])].find(([, sha]) => sha === currentSha)?.[0] ??
            ((await git(checkout, ["tag", "--points-at", currentSha])).split("\n")[0] ||
                currentSha.slice(0, 7)),
        currentVersion: (await packageAt(checkout, currentSha))?.version,
        targetSha: target.sha,
        targetRef: target.name,
        targetVersion: (await packageAt(checkout, target.sha))?.version,
        commitCount: upToDate ? 0 : Number(await git(checkout, ["rev-list", "--count", range])),
        subjects: subjects
            .split("\n")
            .filter(Boolean)
            .map((subject) => sanitize(subject, 200)),
        computerChanged: await changed("computer", "skills"),
        launcherChanged: await changed("src/launcher", "bin"),
        checkedAt: new Date().toISOString(),
    };
}

/** Tracked files with staged or unstaged edits. Untracked files do not count. */
export async function trackedChanges(checkout: string): Promise<string[]> {
    const status = await git(checkout, [
        "status",
        "--porcelain",
        "-z",
        "--no-renames",
        "--untracked-files=no",
    ]);

    return status
        .split("\0")
        .filter(Boolean)
        .map((entry) => entry.slice(3));
}

export async function untrackedFiles(checkout: string): Promise<string[]> {
    const output = await git(checkout, ["ls-files", "--others", "--exclude-standard", "-z"]);

    return output.split("\0").filter(Boolean);
}

/** What stands where Git would put `path` back: a folder at its place, or a file at a parent folder's. */
function obstruction(checkout: string, path: string): string | undefined {
    for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) {
        try {
            if (!lstatSync(join(checkout, parent)).isDirectory()) {
                return parent;
            }
        } catch {
            // Missing, or below the file that a parent further up will find.
        }
    }

    try {
        return lstatSync(join(checkout, path)).isDirectory() ? path : undefined;
    } catch {
        return undefined;
    }
}

/** A stash leaves out untracked files, and a hard reset deletes those that took a tracked path's place. */
export async function refuseObstructions(checkout: string): Promise<void> {
    const found = (await trackedChanges(checkout))
        .map((path) => obstruction(checkout, path))
        .filter((path) => path !== undefined);

    if (found.length > 0) {
        throw new Error(
            `Refused: a tracked file was replaced by a folder, or a tracked folder by a file. Git would delete what is there. Move it away first:\n${[...new Set(found)].map((path) => `  ${sanitize(path)}`).join("\n")}`,
        );
    }
}

/** Following main moves the local `main`, so nothing on it or on the current branch may be unpublished. */
export async function refuseUnpublishedCommits(checkout: string, targetSha: string): Promise<void> {
    const branch = await currentBranch(checkout);

    if ((await localMain(checkout)) && !(await isAncestor(checkout, MAIN, targetSha))) {
        throw new Error(
            "Update refused: the local main branch has commits that are not on the remote. Push them or move them to another branch first.",
        );
    }

    if (branch && !(await isAncestor(checkout, "HEAD", targetSha))) {
        throw new Error(
            `Update refused: branch ${branch} has commits that are not on the remote main. Push them, or check out main yourself first.`,
        );
    }
}

/** The data version that the Nadi at `sha` supports. Zero for one from before data versions. */
async function dataVersionAt(checkout: string, sha: string): Promise<number> {
    const path = "src/data-version.ts";

    if (!(await git(checkout, ["ls-tree", "--name-only", sha, "--", path]))) {
        return 0;
    }

    const source = await git(checkout, ["show", `${sha}:${path}`]);
    const version = source.match(/^export const NADI_DATA_VERSION = (\d+);/m)?.[1];

    if (version === undefined) {
        throw new Error(`Update refused: cannot read the data version in ${path} at ${sha}.`);
    }

    return Number(version);
}

/** An older Nadi would misread data that a newer one wrote. Reads no database, so a running Nadi may ask. */
export async function refuseDataDowngrade(
    checkout: string,
    data: string,
    targetSha: string,
): Promise<void> {
    const stored = readDataVersion(data);

    if (stored === undefined) {
        return;
    }

    const supported = await dataVersionAt(checkout, targetSha);

    if (stored > supported) {
        throw new Error(
            `Downgrade refused: the data folder has version ${stored}, and the target supports ${supported || "none"}. To go back, restore a backup made before that version with \`nadi restore <backup>\`, then check out ${targetSha} yourself.`,
        );
    }
}

/** An older Nadi cannot open a chat database that Pi Durable 1.8.0+ already migrated. */
export function refuseSqliteDowngrade(
    data: string,
    durable: string | undefined,
    suffix = "",
): void {
    if (!existsSync(join(data, CHAT_DB))) {
        return;
    }

    const { schema } = inspectStore(data);
    const version = versionOf(`v${durable?.replace(/^[\^~]/, "")}`);

    if (schema !== null && schema >= 3 && (!version || compareVersions(version, [1, 8, 0]) < 0)) {
        throw new Error(
            `Downgrade refused: the chat database uses schema ${schema}, which needs Pi Durable 1.8.0 or newer, and the target has ${durable ?? "an unknown version"}.${suffix}`,
        );
    }
}

/** An older Nadi cannot open a database that a newer Pi Durable already migrated. */
export async function refuseSchemaDowngrade(
    checkout: string,
    data: string,
    targetSha: string,
): Promise<void> {
    await refuseDataDowngrade(checkout, data, targetSha);

    // A newer commit can go back to an older Pi Durable too, so the commit order proves nothing.
    const durable = (await packageAt(checkout, targetSha))?.dependencies?.[
        "@earendil-works/pi-durable"
    ];

    refuseSqliteDowngrade(
        data,
        durable,
        ` To go back, restore a backup made before the migration with \`nadi restore <backup>\`, then check out ${targetSha} yourself.`,
    );
}

/** Save tracked edits, staged or not, and return the stash commit. The caller then clears the tree. */
export async function createStash(checkout: string): Promise<string> {
    const oid = await git(checkout, ["stash", "create"]);

    if (!oid) {
        throw new Error("Git could not stash the local changes. Commit or undo them first.");
    }

    const name = `nadi-update-autostash-${new Date().toISOString()}`;

    await git(checkout, ["stash", "store", "-m", name, oid]);

    return oid;
}

/**
 * Put the edits back as they were, staged ones included. False when they do not fit: the tree is then
 * at `expectedHead` again. The stash stays in both cases. Throws when the tree could not be cleaned.
 */
export async function applyStash(
    checkout: string,
    oid: string,
    expectedHead: string,
): Promise<boolean> {
    // Someone edited files during the update: clearing a conflict would delete those edits.
    if ((await trackedChanges(checkout)).length > 0) {
        return false;
    }

    try {
        await git(checkout, ["stash", "apply", "--quiet", "--index", oid]);

        return true;
    } catch {
        await git(checkout, ["reset", "--quiet", "--hard", expectedHead]);

        return false;
    }
}

/** Drop only that stash: others may have been added since. */
export async function dropStash(checkout: string, oid: string): Promise<void> {
    const entry = (await git(checkout, ["stash", "list", "--format=%gd %H"]))
        .split("\n")
        .find((line) => line.endsWith(` ${oid}`));

    if (entry) {
        await git(checkout, ["stash", "drop", "--quiet", entry.split(" ")[0]!]);
    }
}

/** Identifies the staged and unstaged edits in the tree. Empty when there are none. */
export async function editsId(checkout: string): Promise<string> {
    const oid = await git(checkout, ["stash", "create"]);

    return oid && git(checkout, ["rev-parse", `${oid}^{tree}`, `${oid}^2^{tree}`]);
}

/** Clear edits that a stash still holds, unless the tree has anything else by now. */
export async function clearEdits(checkout: string, expected: string): Promise<void> {
    await refuseObstructions(checkout);

    if ((await editsId(checkout)) !== expected) {
        throw new Error("Tracked files changed during the update. They were left as they are.");
    }

    await git(checkout, ["reset", "--quiet", "--hard", "HEAD"]);
}

/** Move to the target. Ignored files are the owner's too, so Git may not overwrite them. */
export async function moveTo(
    checkout: string,
    { channel, targetSha }: Pick<UpdateCheckResult, "channel" | "targetSha">,
): Promise<void> {
    const move = ["checkout", "--quiet", "--no-overwrite-ignore"];

    if (channel === "stable") {
        await git(checkout, [...move, "--detach", targetSha]);
    } else if (await localMain(checkout)) {
        await git(checkout, [...move, "main", "--"]);
        await git(checkout, ["merge", "--quiet", "--ff-only", "--no-overwrite-ignore", targetSha]);
    } else {
        await git(checkout, [...move, "-b", "main", targetSha]);
    }
}

export type Position = { sha: string; branch?: string; main?: string };

export async function position(checkout: string): Promise<Position> {
    return {
        sha: await headSha(checkout),
        branch: await currentBranch(checkout),
        main: await localMain(checkout),
    };
}

/** Undo `moveTo`: files, local `main` and current branch. `force` also clears a half-finished move. */
export async function moveBack(checkout: string, before: Position, force: boolean): Promise<void> {
    const move = ["checkout", "--quiet", "--no-overwrite-ignore"];

    await git(checkout, [...move, ...(force ? ["--force"] : []), "--detach", before.sha]);
    const main = await localMain(checkout);

    if (main && main !== before.main) {
        await git(
            checkout,
            before.main
                ? ["update-ref", MAIN, before.main, main]
                : ["update-ref", "-d", MAIN, main],
        );
    }

    if (before.branch) {
        await git(checkout, [...move, before.branch, "--"]);
    }

    if ((await headSha(checkout)) !== before.sha) {
        throw new Error("The checkout is not back at its previous commit.");
    }
}
