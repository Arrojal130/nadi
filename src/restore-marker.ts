/** A restore marker lives beside the real data folder, so it remains visible between the two renames. */
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** Resolve existing ancestors even if the target has not been installed (or is between restore renames). */
export function storePath(path: string, links = 0): string {
    const absolute = resolve(path);
    const entry = lstatSync(absolute, { throwIfNoEntry: false });

    if (entry?.isSymbolicLink()) {
        if (links >= 32) {
            throw new Error("Too many links resolving the data path.");
        }

        return storePath(resolve(dirname(absolute), readlinkSync(absolute)), links + 1);
    }

    return entry
        ? realpathSync(absolute)
        : join(storePath(dirname(absolute), links), basename(absolute));
}

export function restoreMarker(data: string): string {
    const canonical = storePath(data);

    return join(dirname(canonical), `.${basename(canonical)}.nadi-restore`);
}

export function refuseDuringRestore(data: string): void {
    if (lstatSync(restoreMarker(data), { throwIfNoEntry: false })) {
        throw new Error(
            "Nadi restore is unfinished. Rerun the same nadi restore command before starting Nadi.",
        );
    }
}
