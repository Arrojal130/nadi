import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { takeLock } from "../../runtime/lock.ts";

export function needsAttention(detail: string): Error {
    return new Error(`The computer needs attention: ${detail}`);
}

export function claimComputer(
    engine: string,
    name: string,
    directory = "/var/tmp/nadi-computer-lifecycle",
) {
    if (!/^[a-zA-Z0-9_:-]{8,128}$/.test(engine)) {
        throw needsAttention("Docker did not identify its engine");
    }

    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const root = lstatSync(directory);

    if (
        !root.isDirectory() ||
        (process.getuid && (root.uid !== process.getuid() || (root.mode & 0o077) !== 0))
    ) {
        throw needsAttention(
            "the host's computer lock directory is not private to this service user",
        );
    }

    const key = createHash("sha256")
        .update(JSON.stringify([engine, name]))
        .digest("hex");
    const path = join(directory, key);

    try {
        return takeLock(`${path}.lock`);
    } catch {
        throw needsAttention("the computer lifecycle is busy or its host lock is unavailable");
    }
}
