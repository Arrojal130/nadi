import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { restoreMarker } from "./restore-marker.ts";

function existingDirectory(path: string): string | undefined {
    // A dangling link is an existing entry, not permission to initialize a different store.
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
        return undefined;
    }

    const target = realpathSync(path);

    if (!statSync(target).isDirectory()) {
        throw new Error(`Nadi data path is not a directory: ${path}`);
    }

    accessSync(target, constants.R_OK | constants.X_OK);

    return target;
}

/** Select the one data root before opening it. Explicit settings do not probe any default path. */
export function dataDir(explicit?: string): string {
    const configured =
        explicit ?? process.env.NADI_DIR ?? process.env.NOID_DIR ?? process.env.PI_POCKET_DIR;

    if (configured !== undefined) {
        return resolve(configured);
    }

    const home = homedir();
    const current = join(home, ".nadi");
    const legacy = join(home, ".noid");
    // A restore may have moved the legacy folder away already. Do not select a fresh store during that gap.
    const interrupted = [current, legacy].find((path) =>
        lstatSync(restoreMarker(path), { throwIfNoEntry: false }),
    );

    if (interrupted) {
        return interrupted;
    }

    const currentTarget = existingDirectory(current);
    const legacyTarget = existingDirectory(legacy);

    if (currentTarget && legacyTarget && currentTarget !== legacyTarget) {
        throw new Error(
            "Nadi found two different data folders (~/.nadi and ~/.noid). Select the intended folder explicitly with --data or NADI_DIR.",
        );
    }

    // Evals and background recovery use the selected spelling, not just the resolved directory.
    return legacyTarget ? legacy : current;
}
