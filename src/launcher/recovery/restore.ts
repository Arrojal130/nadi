import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { mountPoints } from "../../server/nadi/computer/computer-binds.ts";
import { takeLock } from "../../server/runtime/lock.ts";
import { restoreMarker, storePath } from "../../restore-marker.ts";
import { stopped } from "../maintenance.ts";
import { readJson, verifyBackup, writeJson, type Manifest } from "./backup.ts";
import { externalDestination, externalRoots, fillMissing } from "./external.ts";
import {
    bytesOf,
    checkSpace,
    copyEntries,
    digest,
    inside,
    inventory,
    privateDir,
    sameInventory,
    secureDirectory,
    type Entry,
} from "./files.ts";
import type { ChatFolder } from "./sqlite.ts";
import {
    ARCHIVE,
    computerVolume,
    desktopManagedBinds,
    refillVolume,
    type Computer,
} from "./volume.ts";

type Plan = {
    backup: string;
    checksum: string;
    retainedName: string;
    hadData: boolean;
    restoreVolume?: boolean;
};
type VolumePlan = { restoreVolume: boolean; skippedMessage?: string };
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function restorePlan(
    backup: string,
    checksum: string,
    data: string,
    marker: string,
    restoreVolume: boolean,
    hasVolume: boolean,
): Plan {
    const record = join(marker, "restore.json");

    if (!exists(record)) {
        const retainedName = `${basename(data)}.before-restore-${randomUUID()}`;
        const plan: Plan = { backup, checksum, retainedName, hadData: exists(data), restoreVolume };
        const temporary = join(marker, "restore.partial");

        rmSync(temporary, { force: true });
        writeJson(temporary, plan);
        renameSync(temporary, record);

        return plan;
    }

    const plan = readJson(record, 128 * 1024) as Partial<Plan> | null;
    const retainedPrefix = `${basename(data)}.before-restore-`;

    if (
        !plan ||
        plan.backup !== backup ||
        plan.checksum !== checksum ||
        typeof plan.hadData !== "boolean" ||
        (plan.restoreVolume !== undefined && plan.restoreVolume !== restoreVolume) ||
        typeof plan.retainedName !== "string" ||
        !plan.retainedName.startsWith(retainedPrefix) ||
        !/^[0-9a-f-]{36}$/.test(plan.retainedName.slice(retainedPrefix.length))
    ) {
        throw new Error(
            `Restore is unfinished at ${marker}. Use the original verified backup and same --data path.`,
        );
    }

    if (plan.restoreVolume === undefined && hasVolume && !restoreVolume) {
        throw new Error(
            `Restore is unfinished at ${marker} for a backup with a Computer home volume. Rerun with --restore-computer-volume so Computer home is not left partial.`,
        );
    }

    return plan as Plan;
}

function fromData(entries: Entry[]): Entry[] {
    return entries
        .filter(({ path }) => path.startsWith("data/"))
        .map((entry) => ({ ...entry, path: entry.path.slice(5) }));
}

function recoverExternal(
    backup: string,
    data: string,
    launchData: string,
    cwd: ChatFolder[],
    computer: Computer,
    manifest: Manifest,
): void {
    const roots = externalRoots(launchData, cwd, computer.binds ?? []);

    for (const file of manifest.entries) {
        if (file.kind !== "file" || !file.path.startsWith("external/")) {
            continue;
        }

        const [, id, ...segments] = file.path.split("/");
        const recorded = manifest.external[id!];
        const name = segments.join("/");
        const archived = join(backup, file.path);
        const target = externalDestination(roots.get(id!), recorded, name);

        if (!target || inside(data, target)) {
            const original = recorded ? join(recorded, name) : "unknown";

            console.log(
                `External file not restored (root changed or unavailable). Archived: ${archived}; original: ${original}`,
            );
        } else if (!fillMissing(archived, target, file.sha256)) {
            console.log(`External file differs; kept current: ${target}`);
        }
    }
}

function resolveVolumeRestore(
    manifest: Manifest,
    data: string,
    restoreComputerVolume: boolean,
): VolumePlan {
    if (!manifest.volume) {
        if (restoreComputerVolume) {
            throw new Error("This backup does not include a Computer home volume.");
        }

        return { restoreVolume: false };
    }

    const canonical = storePath(data);

    if (restoreComputerVolume || (manifest.data !== undefined && manifest.data === canonical)) {
        return { restoreVolume: true };
    }

    if (manifest.data === undefined) {
        return {
            restoreVolume: false,
            skippedMessage:
                "Computer home volume not restored: this backup manifest does not record its source --data path. Pass --restore-computer-volume to overwrite the matching Computer volume.",
        };
    }

    return {
        restoreVolume: false,
        skippedMessage: `Computer home volume not restored: backup is from "${manifest.data}", restoring to "${canonical}". Pass --restore-computer-volume to overwrite the matching Computer volume.`,
    };
}

async function eligibleComputer(
    manifest: Manifest,
): Promise<Exclude<Computer, { omitted: string }>> {
    const computer = await computerVolume();

    if (
        "omitted" in computer ||
        !manifest.volume ||
        computer.volume.name !== manifest.volume.name ||
        computer.volume.container !== manifest.volume.container
    ) {
        throw new Error(
            "The backup includes a Computer home. Restore needs the matching stopped local Computer and volume.",
        );
    }

    return computer;
}

function recoverVolume(
    backup: string,
    retained: string,
    manifest: Manifest,
    computer: Exclude<Computer, { omitted: string }>,
): void {
    const archive = join(backup, ARCHIVE);
    const expected = manifest.entries.find((entry) => entry.path === ARCHIVE);

    if (expected?.kind !== "file" || digest(archive) !== expected.sha256) {
        throw new Error("The Computer archive changed since verification.");
    }

    refillVolume(computer.run, computer.volume, archive, retained);
}

async function applyRestore(
    backup: string,
    data: string,
    marker: string,
    verified: ReturnType<typeof verifyBackup>,
    launchData: string,
    volumePlan: VolumePlan,
): Promise<string> {
    const { manifest, cwd, checksum } = verified;
    const plan = restorePlan(
        backup,
        checksum,
        data,
        marker,
        volumePlan.restoreVolume,
        manifest.volume !== undefined,
    );
    const retained = join(dirname(data), plan.retainedName);
    const old = join(retained, "data");
    const next = join(marker, "staged-data");
    const entries = fromData(manifest.entries);

    console.log(
        `Restore in progress. Previous data and Computer archive, if present, are kept under: ${retained}`,
    );

    if (exists(data) && (!plan.hadData || exists(old))) {
        if (exists(next) || !sameInventory(inventory(data), entries)) {
            throw new Error(
                "Both retained and current data exist but the restore did not match. Leave them in place for recovery.",
            );
        }

        return retained;
    }

    if (plan.hadData && !exists(data) && !exists(old)) {
        throw new Error(
            "Cannot find the previous data folder. Leave the marker in place and investigate.",
        );
    }

    if (!exists(retained)) {
        privateDir(retained);
    } else if (lstatSync(retained).isDirectory()) {
        secureDirectory(retained);
    } else {
        throw new Error("The retained data path is not a regular directory.");
    }

    rmSync(next, { recursive: true, force: true });
    checkSpace(marker, bytesOf(entries));
    mkdirSync(next, { mode: 0o700 });
    copyEntries(join(backup, "data"), next, entries);

    if (!sameInventory(inventory(next), entries)) {
        throw new Error("Staged data did not match the backup.");
    }

    if (volumePlan.restoreVolume) {
        const computer = await eligibleComputer(manifest);

        recoverVolume(backup, retained, manifest, computer);
        recoverExternal(backup, data, launchData, cwd, computer, manifest);
    } else {
        if (volumePlan.skippedMessage) {
            console.log(volumePlan.skippedMessage);
        }

        const binds = await desktopManagedBinds();

        recoverExternal(
            backup,
            data,
            launchData,
            cwd,
            { omitted: volumePlan.skippedMessage ?? "Computer volume not restored.", binds },
            manifest,
        );
    }

    if (exists(data)) {
        renameSync(data, old);
    }

    renameSync(next, data);

    return retained;
}

export async function restore(
    backup: string,
    data: string,
    launchData = data,
    restoreComputerVolume = false,
): Promise<void> {
    if (inside(data, backup) || inside(backup, data)) {
        throw new Error("Restore needs a backup separate from its target data folder.");
    }

    if (
        process.platform === "linux" &&
        mountPoints(readFileSync("/proc/self/mountinfo", "utf8")).includes(data)
    ) {
        throw new Error(
            "Cannot restore directly onto a mount point. Use a data directory inside the mount.",
        );
    }

    const marker = restoreMarker(data);
    const verified = verifyBackup(backup);
    const volumePlan = resolveVolumeRestore(verified.manifest, data, restoreComputerVolume);

    await stopped(
        data,
        async () => {
            const hadMarker = exists(marker);

            if (!hadMarker && volumePlan.restoreVolume) {
                await eligibleComputer(verified.manifest);
            }

            if (!hadMarker) {
                mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
                privateDir(marker);
            }

            if (!lstatSync(marker).isDirectory()) {
                throw new Error("The restore marker is not a regular directory.");
            }

            secureDirectory(marker);
        },
        true,
    );

    const unlock = takeLock(join(marker, "operation.lock"));
    let retained: string;

    try {
        retained = await applyRestore(backup, data, marker, verified, launchData, volumePlan);
    } catch (error) {
        const volumeFlag = restoreComputerVolume ? " --restore-computer-volume" : "";

        console.error(
            `Restore not finished. Keep Nadi stopped. Rerun nadi restore "${backup}" --data "${launchData}"${volumeFlag}.`,
        );

        throw error;
    } finally {
        unlock();
    }

    rmSync(marker, { recursive: true });
    console.log(`Restore complete. Previous files, if any, were kept in ${retained}.`);
}
