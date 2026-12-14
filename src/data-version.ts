/**
 * Which Nadi wrote a data folder, in `<data>/data-version.json`. Raise `NADI_DATA_VERSION` when an older
 * Nadi could no longer open the data. `nadi update` reads that line from the commit it moves to, so keep
 * its form. Only Node's own imports: the server reads this before it loads anything else.
 */
import { randomUUID } from "node:crypto";
import {
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    openSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { refuseDuringRestore } from "./restore-marker.ts";

export const NADI_DATA_VERSION = 2;

const FILE = "data-version.json";
const SIZE_LIMIT = 1024;

function readRegular(file: string): string {
    // Windows has no O_NOFOLLOW, so look at the name first. O_NONBLOCK: a pipe must not hang this.
    if (!lstatSync(file).isFile()) {
        throw new Error("not a regular file");
    }

    const fd = openSync(
        file,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );

    try {
        const info = fstatSync(fd);

        if (!info.isFile() || info.size > SIZE_LIMIT) {
            throw new Error("not a small regular file");
        }

        return readFileSync(fd, "utf8");
    } finally {
        closeSync(fd);
    }
}

/** Undefined for a data folder from before versions. A file that cannot be read is an error, not a guess. */
export function readDataVersion(data: string): number | undefined {
    const file = join(data, FILE);

    if (!lstatSync(file, { throwIfNoEntry: false })) {
        return undefined;
    }

    let version: unknown;

    try {
        version = (JSON.parse(readRegular(file)) as { version?: unknown } | null)?.version;
    } catch (error) {
        throw new Error(`Cannot read ${file}: ${(error as Error).message}`, { cause: error });
    }

    if (!Number.isSafeInteger(version) || (version as number) < 1) {
        throw new Error(`${file} has no valid data version. Restore it from a Nadi backup.`);
    }

    return version as number;
}

/** Before the database opens: an older Nadi must not touch what a newer one wrote. */
export function refuseNewerDataVersion(data: string): void {
    const version = readDataVersion(data);

    if (version !== undefined && version > NADI_DATA_VERSION) {
        throw new Error(
            `The data in ${data} has version ${version}, and this Nadi supports up to ${NADI_DATA_VERSION}. Start the newer Nadi again, or restore a backup made before it with \`nadi restore <backup>\`.`,
        );
    }
}

/** After the database opened: from now on an older Nadi is refused. */
export function stampDataVersion(data: string): void {
    if ((readDataVersion(data) ?? 0) >= NADI_DATA_VERSION) {
        return;
    }

    const temporary = join(data, `.${FILE}.${randomUUID()}.tmp`);

    refuseDuringRestore(data);

    try {
        writeFileSync(temporary, `${JSON.stringify({ version: NADI_DATA_VERSION })}\n`, {
            flag: "wx",
            mode: 0o600,
            flush: true,
        });
        renameSync(temporary, join(data, FILE));
    } catch (error) {
        rmSync(temporary, { force: true });

        throw error;
    }
}
