/**
 * Confined read-only `.agents/memory` project discovery for Computer bots.
 * Maps a container `cwd` strictly through verified active Docker bind mounts (never saved drafts),
 * caps upward discovery at the bot's authorized root, rejects symlinks escaping that root, and
 * excludes Nadi's canonical server checkout and global memory roots.
 */
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { basename, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { hostRealpath } from "../../runtime/paths.ts";
import type { ComputerBind } from "../computer/computer-binds.ts";
import {
    COMPUTER_WORKSPACES,
    COMPUTER_WORKSPACES_BOTS,
    inRetiredComputerWorkspaces,
} from "../computer/computer.ts";

export type ComputerSamskaraProject = {
    project: string;
    label: string;
    confinementRoot: string;
};

const NADI_CHECKOUT_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));

function safeRealpath(path: string): string | undefined {
    try {
        return hostRealpath(path);
    } catch {
        return undefined;
    }
}

function isWithinRoot(root: string, candidate: string): boolean {
    const rel = relative(root, candidate);

    return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function normalizePosixPath(raw: string): string | undefined {
    if (!raw.startsWith("/")) {
        return undefined;
    }

    const normalized = posix.normalize(raw).replace(/\/+$/, "") || "/";

    return normalized.split("/").includes("..") ? undefined : normalized;
}

function findMatchingMount(
    containerCwd: string,
    activeMounts: readonly ComputerBind[],
): ComputerBind | undefined {
    let best: ComputerBind | undefined;

    for (const mount of activeMounts) {
        const target = normalizePosixPath(mount.target);

        if (target === undefined) {
            continue;
        }

        if (containerCwd !== target && !containerCwd.startsWith(`${target}/`)) {
            continue;
        }

        if (best === undefined || target.length > best.target.length) {
            best = { ...mount, target };
        }
    }

    return best;
}

/** Verify every path segment under `realRoot` resolves inside `realRoot` without symlink escape. */
function resolveConfinedPath(realRoot: string, segments: readonly string[]): string | undefined {
    let current = realRoot;

    for (const segment of segments) {
        if (segment === "" || segment === "." || segment === "..") {
            return undefined;
        }

        current = join(current, segment);

        try {
            lstatSync(current);
        } catch {
            return undefined;
        }

        const resolved = safeRealpath(current);

        if (resolved === undefined || !isWithinRoot(realRoot, resolved)) {
            return undefined;
        }
    }

    return safeRealpath(current);
}

function isNonSymlinkDir(path: string): boolean {
    try {
        const st = lstatSync(path);

        return !st.isSymbolicLink() && st.isDirectory();
    } catch {
        return false;
    }
}

function isConfinedPath(
    realRoot: string,
    path: string | undefined,
    excludedRoots: readonly string[],
    excludedSubtrees: readonly string[],
): path is string {
    return (
        path !== undefined &&
        isWithinRoot(realRoot, path) &&
        !isExcludedProject(path, excludedRoots, excludedSubtrees)
    );
}

function hasConfinedMemoryEntries(
    realRoot: string,
    realMem: string,
    excludedRoots: readonly string[],
    excludedSubtrees: readonly string[],
): boolean {
    try {
        if (!statSync(realMem).isDirectory()) {
            return false;
        }

        for (const entry of readdirSync(realMem, { withFileTypes: true })) {
            const resolved = safeRealpath(join(realMem, entry.name));

            if (
                entry.isSymbolicLink() ||
                !isConfinedPath(realRoot, resolved, excludedRoots, excludedSubtrees)
            ) {
                return false;
            }
        }
    } catch {
        return false;
    }

    return true;
}

/** Confirm `.agents/memory` and its card files stay strictly inside `realRoot` with no symlinks or excluded targets. */
function hasConfinedMemoryDir(
    realRoot: string,
    projectDir: string,
    excludedRoots: readonly string[],
    excludedSubtrees: readonly string[],
): boolean {
    const agentsDir = join(projectDir, ".agents");
    const memDir = join(agentsDir, "memory");

    if (!existsSync(memDir) || !isNonSymlinkDir(agentsDir) || !isNonSymlinkDir(memDir)) {
        return false;
    }

    const realAgents = safeRealpath(agentsDir);
    const realMem = safeRealpath(memDir);

    if (
        !isConfinedPath(realRoot, realAgents, excludedRoots, excludedSubtrees) ||
        !isConfinedPath(realRoot, realMem, excludedRoots, excludedSubtrees)
    ) {
        return false;
    }

    return hasConfinedMemoryEntries(realRoot, realMem, excludedRoots, excludedSubtrees);
}

function resolveAuthorizedRoot(
    mount: ComputerBind,
    containerCwd: string,
    botSlug: string | undefined,
): { realRoot: string; relSegments: string[] } | undefined {
    const realMountRoot = safeRealpath(mount.source);

    if (realMountRoot === undefined) {
        return undefined;
    }

    if (mount.target === COMPUTER_WORKSPACES) {
        if (!botSlug || botSlug.includes("/") || botSlug.includes("\\") || botSlug.includes("..")) {
            return undefined;
        }

        const wsPrefix = `${COMPUTER_WORKSPACES_BOTS}/${botSlug}`;

        if (containerCwd !== wsPrefix && !containerCwd.startsWith(`${wsPrefix}/`)) {
            return undefined;
        }

        const botsDir = join(realMountRoot, "bots");

        if (!isNonSymlinkDir(botsDir)) {
            return undefined;
        }

        const realBotsDir = safeRealpath(botsDir);

        if (realBotsDir === undefined || !isWithinRoot(realMountRoot, realBotsDir)) {
            return undefined;
        }

        const botWs = join(realBotsDir, botSlug);

        if (!isNonSymlinkDir(botWs)) {
            return undefined;
        }

        const realBotWs = safeRealpath(botWs);

        if (realBotWs === undefined || !isWithinRoot(realBotsDir, realBotWs)) {
            return undefined;
        }

        const suffix = containerCwd.slice(wsPrefix.length).replace(/^\/+/, "");

        return {
            realRoot: realBotWs,
            relSegments: suffix === "" ? [] : suffix.split("/"),
        };
    }

    const suffix = containerCwd.slice(mount.target.length).replace(/^\/+/, "");

    return {
        realRoot: realMountRoot,
        relSegments: suffix === "" ? [] : suffix.split("/"),
    };
}

function isExcludedProject(
    candidate: string,
    excludedRoots: readonly string[],
    excludedSubtrees: readonly string[],
): boolean {
    if (excludedRoots.some((root) => relative(root, candidate) === "")) {
        return true;
    }

    return excludedSubtrees.some((root) => isWithinRoot(root, candidate));
}

function walkUpToMemoryProject(
    realRoot: string,
    mappedCwd: string,
    excludedRoots: readonly string[],
    excludedSubtrees: readonly string[],
): ComputerSamskaraProject | undefined {
    let current = mappedCwd;

    for (;;) {
        if (!isWithinRoot(realRoot, current)) {
            return undefined;
        }

        if (hasConfinedMemoryDir(realRoot, current, excludedRoots, excludedSubtrees)) {
            if (isExcludedProject(current, excludedRoots, excludedSubtrees)) {
                return undefined;
            }

            const label = basename(current);

            return label !== "" && label !== "." && label !== "/" && label !== "\\"
                ? { project: current, label, confinementRoot: realRoot }
                : undefined;
        }

        if (relative(realRoot, current) === "") {
            return undefined;
        }

        const parent = resolve(current, "..");

        if (parent === current) {
            return undefined;
        }

        current = parent;
    }
}

/**
 * Resolve a read-only `.agents/memory` project root for a Computer bot from its recorded container `cwd`
 * and verified active Docker bind mounts (never saved drafts).
 */
export function findEligibleComputerSamskaraProject(
    cwd: string,
    botSlug: string | undefined,
    activeMounts: readonly ComputerBind[],
    options: {
        home: string;
        agentsHome: string;
        globalDir: string;
        checkoutRoot?: string;
    },
): ComputerSamskaraProject | undefined {
    const containerCwd = normalizePosixPath(cwd);

    if (
        containerCwd === undefined ||
        inRetiredComputerWorkspaces(containerCwd) ||
        activeMounts.length === 0
    ) {
        return undefined;
    }

    const mount = findMatchingMount(containerCwd, activeMounts);
    const authorized =
        mount === undefined ? undefined : resolveAuthorizedRoot(mount, containerCwd, botSlug);
    const realRoot = authorized?.realRoot;
    const mappedCwd =
        realRoot === undefined || authorized === undefined
            ? undefined
            : resolveConfinedPath(realRoot, authorized.relSegments);

    if (realRoot === undefined || mappedCwd === undefined) {
        return undefined;
    }

    const excludedRoots = [safeRealpath(options.home)].filter(
        (value): value is string => value !== undefined,
    );
    const excludedSubtrees = [
        safeRealpath(options.agentsHome),
        safeRealpath(options.globalDir),
        safeRealpath(options.checkoutRoot ?? NADI_CHECKOUT_ROOT),
    ].filter((value): value is string => value !== undefined);

    return walkUpToMemoryProject(realRoot, mappedCwd, excludedRoots, excludedSubtrees);
}
