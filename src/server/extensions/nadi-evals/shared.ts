import { createHash } from "node:crypto";
import { sep } from "node:path";

export class EvalError extends Error {}

export const evalError = (message: string): never => {
    throw new EvalError(message);
};

export const sha256 = (body: string | Uint8Array) =>
    createHash("sha256").update(body).digest("hex");

export function evalName(name: string) {
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(name)) {
        evalError("Invalid eval name");
    }

    return name;
}

export function evalSkillName(name: string) {
    if (
        !name ||
        name === "." ||
        name.includes("..") ||
        /[/\\*\s\x00-\x1f]/.test(name) ||
        name.length > 256
    ) {
        return evalError("Invalid eval skill name.");
    }

    return name;
}

export function evalPath(path: string) {
    if (
        !path ||
        path.startsWith("/") ||
        /[\\\x00-\x1f]/.test(path) ||
        path.split("/").some((part) => !part || part === "." || part === "..")
    ) {
        evalError(`Expected relative path: ${path}`);
    }

    return path;
}

// Shared by tree admission and git archive exclusions; never open secret files to hash them.
export const protectedNames = [
    ".git",
    ".worktrees",
    ".scratch",
    "node_modules",
    ".noid",
    ".nadi",
    ".ssh",
    ".gnupg",
    ".aws",
    ".env*",
    "auth.json",
    "credentials*",
    "client_secret*",
    ".netrc",
    ".npmrc",
    ".git-credentials",
];
export const protectedTrees = [".agents/memory"];

export function protectedInput(path: string) {
    const lower = path.toLowerCase();
    const parts = lower.split(sep);

    return (
        parts.some((part) =>
            protectedNames.some((name) =>
                name.endsWith("*") ? part.startsWith(name.slice(0, -1)) : part === name,
            ),
        ) || protectedTrees.some((tree) => `/${lower}/`.includes(`/${tree}/`))
    );
}
