import { lstatSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { checkTmpdir } from "../scripts/tmpdir-check.ts";

function hasGitAncestor(folder: string): boolean {
    for (let dir = folder; ; dir = dirname(dir)) {
        if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) {
            return true;
        }

        if (dir === dirname(dir)) {
            return false;
        }
    }
}

/** A .git in the system temp directory is a real project boundary. Callers remove the fixture. */
export function contextFolderWithoutGit(): string {
    const alternatives =
        process.platform === "win32"
            ? [process.env.TEMP, process.env.TMP, process.env.TMPDIR]
            : ["/var/tmp", "/tmp", process.env.XDG_RUNTIME_DIR];
    let cause: unknown;

    for (const dir of new Set([tmpdir(), ...alternatives])) {
        if (!dir || !isAbsolute(dir)) {
            continue;
        }

        try {
            checkTmpdir(dir);
            const base = realpathSync.native(dir);

            if (!hasGitAncestor(base)) {
                return mkdtempSync(join(base, "nadi-context-"));
            }
        } catch (error) {
            cause = error;
        }
    }

    throw new Error("Context fixture needs a writable temporary directory outside Git.", { cause });
}
