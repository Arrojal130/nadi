// Chrome's socket path, under TMPDIR, must stay under the Unix socket limit, and test fixtures must not land in the
// project: refuse a TMPDIR inside this checkout or the main checkout of a linked worktree. Only on Unix, also
// refuse paths longer than 48 bytes. Node must also match the project's pinned major version (.nvmrc).
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const MAX_TMPDIR_BYTES = 48;
export const REQUIRED_NODE_MAJOR = 26;

export function checkTmpdir(overrideDir?: string): void {
    const hint = process.platform === "win32" ? "set TEMP outside the project" : "use /tmp";
    const configured = overrideDir ?? tmpdir();
    const normalized = resolve(configured);
    const canonical = existsSync(configured) ? realpathSync.native(configured) : undefined;
    const directory = canonical ?? normalized;

    // In a linked worktree, the common .git directory is in the main checkout.
    const common = execFileSync(
        "git",
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        {
            encoding: "utf8",
        },
    );
    const roots = [process.cwd(), dirname(realpathSync.native(common.trim()))];

    if (roots.some((root) => insideCheckout(root, directory))) {
        throw new Error(`TMPDIR is inside the project; ${hint}`);
    }

    const bytes = Math.max(Buffer.byteLength(configured), Buffer.byteLength(directory));

    if (process.platform !== "win32" && bytes > MAX_TMPDIR_BYTES) {
        throw new Error(`TMPDIR path is too long (${bytes} bytes > ${MAX_TMPDIR_BYTES}); use /tmp`);
    }

    if (!canonical) {
        throw new Error(`TMPDIR does not exist; ${hint}`);
    }

    // Fixture path joining collapses `..` before filesystem lookup, unlike the raw path above.
    if (
        normalized !== configured &&
        (!existsSync(normalized) || realpathSync.native(normalized) !== canonical)
    ) {
        throw new Error(`TMPDIR resolves differently after path normalization; ${hint}`);
    }
}

function hasGitAncestor(folder: string) {
    for (let dir = realpathSync.native(folder); ; dir = dirname(dir)) {
        if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) {
            return true;
        }

        if (dir === dirname(dir)) {
            return false;
        }
    }
}

// Even an incomplete /tmp/.git turns every fixture below it into a project and
// lets tools add local excludes there. Never touch that marker or relax checkout guards.
export function fixtureTmpdir(directory = tmpdir()): string {
    checkTmpdir(directory);

    if (!hasGitAncestor(directory)) {
        return directory;
    }

    if (process.platform !== "win32" && existsSync("/var/tmp") && !hasGitAncestor("/var/tmp")) {
        checkTmpdir("/var/tmp");

        return "/var/tmp";
    }

    throw new Error("Temporary fixtures need a short TMPDIR outside Git");
}

function insideCheckout(root: string, directory: string) {
    if (process.platform === "win32") {
        const part = relative(realpathSync.native(root), directory);

        return part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
    }

    return directory === root || directory.startsWith(root + sep);
}

export function checkNodeVersion(
    expectedMajor = REQUIRED_NODE_MAJOR,
    currentVersion = process.versions.node,
): void {
    const major = Number(currentVersion.split(".")[0]);

    if (major !== expectedMajor) {
        throw new Error(
            `Node ${expectedMajor} is required (found v${currentVersion}); check .nvmrc / PATH`,
        );
    }
}
