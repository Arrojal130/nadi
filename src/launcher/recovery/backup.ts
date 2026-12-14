import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { storePath } from "../../restore-marker.ts";
import { STORE_LOCKS } from "../maintenance.ts";
import { copyExternal, externalRoots } from "./external.ts";
import {
    bytesOf,
    checkSpace,
    copyEntries,
    digest,
    inside,
    inventory,
    privateDir,
    sameInventory,
    type Entry,
} from "./files.ts";
import { CHAT_DB, inspectStore } from "./sqlite.ts";
import { ARCHIVE, computerVolume, saveVolume, type Volume } from "./volume.ts";

const MANIFEST = "manifest.json";
const SIZE_LIMIT = 32 * 1024 * 1024;
const LOCKS = new Set([
    ...STORE_LOCKS.flatMap((name) => [name, `${name}.identity`, `${name}.reaping`]),
    "cloudflared.log",
]);

export const NOT_COPIED = [
    "Nadi process locks and ephemeral cloudflared.log are excluded. External Pi sign-in, external personal browsers, and Docker images are not copied.",
    "Computer Homebrew volume, Host workspace files, and managed Computer workspace files in ~/Nadi/computer/ are not copied (back them up with your Host files). Samskara project discovery uses recorded chat folders and supported active Computer binds; ad hoc scopes without a recorded folder are not copied.",
];

export type Manifest = {
    format: 1;
    sqliteSchema: number | null;
    data?: string;
    entries: Entry[];
    external: Record<string, string>;
    volume?: Volume;
    omitted: string[];
};

export function writeJson(path: string, object: unknown): void {
    writeFileSync(path, `${JSON.stringify(object, null, 2)}\n`, {
        flag: "wx",
        mode: 0o600,
        flush: true,
    });
}

export function readJson(path: string, maxBytes: number): unknown {
    const info = lstatSync(path);

    if (!info.isFile() || info.size > maxBytes) {
        throw new Error(`Not a regular record within the size limit: ${path}`);
    }

    return JSON.parse(readFileSync(path, "utf8"));
}

function targetRoot(to: string | undefined, data: string, checkout: string): string {
    const root = storePath(to ?? join(homedir(), "nadi-backups"));

    if (inside(data, root) || inside(checkout, root)) {
        throw new Error("Choose a backup directory outside both the checkout and the data folder.");
    }

    mkdirSync(root, { mode: 0o700, recursive: true });

    return root;
}

/** Caller owns both existing store locks for the complete backup. A partial generation is never published. */
export async function makeBackup(
    data: string,
    checkout: string,
    to?: string,
    launchData = data,
): Promise<string> {
    const hadChatDb = lstatSync(join(data, CHAT_DB), { throwIfNoEntry: false }) !== undefined;
    const omitted = [...NOT_COPIED];
    const copied = inventory(data, LOCKS, omitted);
    const root = targetRoot(to, data, checkout);
    const id = `nadi-${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const final = join(root, id);
    const stage = join(root, `.${id}.partial`);
    const snapshot = join(stage, "data");

    checkSpace(root, bytesOf(copied));
    privateDir(stage);

    try {
        mkdirSync(snapshot, { mode: 0o700 });
        copyEntries(data, snapshot, copied);

        if (!sameInventory(inventory(snapshot), copied)) {
            throw new Error("Copied Nadi data did not match the source inventory.");
        }

        const { schema, cwd } = inspectStore(snapshot);

        if (schema === null) {
            if (hadChatDb) {
                throw new Error(`The source ${CHAT_DB} was not copied. No backup was published.`);
            }

            omitted.push(
                `No chat database (${CHAT_DB}) was found. This backup contains no chats; check --data.`,
            );
        }

        const computer = await computerVolume();
        const external = copyExternal(
            stage,
            data,
            externalRoots(launchData, cwd, computer.binds ?? []),
            omitted,
        );
        let volume: Volume | undefined;

        if ("omitted" in computer) {
            omitted.push(computer.omitted);
        } else {
            volume = computer.volume;
            saveVolume(computer.run, volume, stage);
        }

        const entries = inventory(stage);
        const manifest: Manifest = {
            format: 1,
            sqliteSchema: schema,
            data: storePath(data),
            entries,
            external,
            volume,
            omitted,
        };
        const record = join(stage, MANIFEST);

        writeJson(record, manifest);

        if (lstatSync(record).size > SIZE_LIMIT) {
            throw new Error("The backup inventory is too large for this version to restore.");
        }

        renameSync(stage, final);
        console.log(
            `Verified backup: ${final}\nKeep it private: it contains secrets and browser sign-ins.`,
        );

        for (const reason of omitted) {
            console.log(`Not included: ${reason}`);
        }

        return final;
    } catch (error) {
        rmSync(stage, { recursive: true, force: true });

        throw error;
    }
}

function manifestShape(value: unknown): value is Manifest {
    if (!value || typeof value !== "object") {
        return false;
    }

    const record = value as Partial<Manifest>;

    return (
        record.format === 1 &&
        (record.data === undefined || typeof record.data === "string") &&
        Array.isArray(record.entries) &&
        Array.isArray(record.omitted) &&
        record.external !== null &&
        typeof record.external === "object" &&
        !Array.isArray(record.external) &&
        Object.values(record.external).every((root) => typeof root === "string")
    );
}

export function verifyBackup(path: string) {
    const manifestFile = join(path, MANIFEST);
    const manifest = readJson(manifestFile, SIZE_LIMIT);
    const entries = inventory(path, new Set([MANIFEST]));

    if (
        !manifestShape(manifest) ||
        !entries.some(({ path, kind }) => path === "data" && kind === "dir") ||
        !sameInventory(entries, manifest.entries)
    ) {
        throw new Error("Backup manifest or file hashes do not match.");
    }

    if (
        Boolean(manifest.volume) !==
        entries.some(({ path, kind }) => path === ARCHIVE && kind === "file")
    ) {
        throw new Error("Backup Computer archive and manifest do not match.");
    }

    const { schema, cwd } = inspectStore(join(path, "data"));

    if (schema !== manifest.sqliteSchema) {
        throw new Error("Backup manifest and durable database schema do not match.");
    }

    return { manifest, cwd, checksum: digest(manifestFile) };
}
