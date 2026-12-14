/** Paths as people write them (`~/project`) and as activity lines show them. */
import { realpathSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository root: `web/`, `src/`, and `node_modules/` live here. */
export const APP_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

export { dataDir } from "../../data-dir.ts";

/** `~` and `~/x` (also `~\x` on Windows) to absolute paths; anything else unchanged. */
export function expandHome(path: string): string {
    if (path === "~") {
        return homedir();
    }

    if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) {
        return join(homedir(), path.slice(2));
    }

    return path;
}

function hostPathCase(path: string): string {
    return process.platform === "win32" ? path.toLowerCase() : path;
}

/** `~/x` for paths under home. */
export function homePath(path: string): string {
    const home = homedir();

    const key = hostPathCase(path);
    const homeKey = hostPathCase(home);

    return key === homeKey || key.startsWith(homeKey + sep) ? `~${path.slice(home.length)}` : path;
}

/** A path as people read it in a session: relative to its folder when inside it, else `~/x` or absolute. */
export function displayPath(path: string, cwd: string): string {
    return hostPathCase(path).startsWith(hostPathCase(cwd) + sep)
        ? relative(cwd, path)
        : homePath(path);
}

/** Path relative to `cwd` when inside it (`""` if equal); otherwise kept unchanged. */
export function relativeToCwd(target: string, cwd: string, usePosix = false): string {
    const rel = usePosix ? posix.relative(cwd, target) : relative(cwd, target);
    const parentPrefix = usePosix ? "../" : `..${sep}`;
    const absolute = usePosix ? posix.isAbsolute(rel) : isAbsolute(rel);

    if (rel === ".." || rel.startsWith(parentPrefix) || absolute) {
        return target;
    }

    return rel;
}

/** The native Windows spelling is needed for identity checks; keep Unix realpath behavior. */
export function hostRealpath(path: string): string {
    return process.platform === "win32" ? realpathSync.native(path) : realpathSync(path);
}

/** Keep directory swaps synchronous; Windows antivirus can briefly hold a rename open. */
export function renameWithRetry(from: string, to: string): void {
    for (let retries = 0; ; retries++) {
        try {
            renameSync(from, to);

            return;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;

            if (
                process.platform !== "win32" ||
                retries === 4 ||
                !["EPERM", "EBUSY", "EACCES"].includes(code ?? "")
            ) {
                throw error;
            }

            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
        }
    }
}

/** Resolve `path` via `hostRealpath`, falling back to its deepest existing ancestor for non-existent children. */
export function canonicalHostPath(path: string): string {
    let current = resolve(path);
    const tail: string[] = [];

    for (;;) {
        try {
            return tail.length === 0 ? hostRealpath(current) : join(hostRealpath(current), ...tail);
        } catch {
            const parent = dirname(current);

            if (parent === current) {
                return resolve(path);
            }

            tail.unshift(basename(current));
            current = parent;
        }
    }
}
