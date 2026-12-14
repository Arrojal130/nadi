/**
 * Organize skills' saved state, `<dataDir>/noid-skill-organize/state.json`: the owner's skill categories (an id and a
 * one-line description each, the classifier's criteria) and the record of the last Apply. A missing file is no state
 * (the categories come from the seed); a file that cannot be read is an error, never a fresh start, so an unresolved
 * Apply is never forgotten. Writes go through `writeExclusive`.
 */
import { randomUUID } from "node:crypto";
import {
    closeSync,
    fsyncSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export type SkillCategory = { id: string; description: string };

/** One Apply or Undo: the intent written before the first change, then its outcome. */
export type ApplyRecord = {
    kind: "apply" | "undo";
    status: "applying" | "done" | "rolled-back" | "unresolved";
    rootId: string;
    /** The root's real path and its repository's top folder. */
    root: string;
    repo: string;
    headBefore: string;
    fingerprint: string;
    /** Skill folders moved, from and to, relative to the root. */
    moves: { from: string; to: string }[];
    /** Files written with new bytes, at their final place, relative to the root. */
    edited: string[];
    /** Every file change the commit must hold, relative to the repository: `A`dded, `D`eleted, `M`odified. */
    changes: [string, string][];
    sha?: string;
    /** For an unresolved record: what the owner can do by hand. */
    recovery?: string;
    /** The finished Apply this one replaced (one level): put back when this one is proven rolled back. */
    previous?: ApplyRecord;
};

export type OrganizeState = { categories?: SkillCategory[]; lastApply?: ApplyRecord };

/** `categories` is the most saved; `id` the longest segment; `depth` the most segments in a category path. */
export const CATEGORY_LIMITS = { categories: 40, id: 40, description: 200, depth: 3 } as const;
export const ROUTERS = "routers";
const SEGMENT = /^[a-z0-9][a-z0-9-]*$/;

export function stateFile(dataDir: string): string {
    return join(dataDir, "noid-skill-organize", "state.json");
}

/**
 * Whether `id` is a category path relative to its root: 1 to 3 segments joined by `/`, each lowercase letters, digits
 * and `-`, at most 40. A segment `existing` says is already a plain folder there is accepted as it is, but never empty,
 * `.`, `..` or starting with a dot.
 */
export function validCategoryId(id: unknown, existing?: (path: string) => boolean): id is string {
    if (typeof id !== "string") {
        return false;
    }

    const parts = id.split("/");

    return (
        parts.length <= CATEGORY_LIMITS.depth &&
        parts.every((part, index) => {
            if (part === "" || part.startsWith(".")) {
                return false;
            }

            const strict = part.length <= CATEGORY_LIMITS.id && SEGMENT.test(part);

            return strict || existing?.(parts.slice(0, index + 1).join("/")) === true;
        })
    );
}

/** `other` is the classifier's "none fits", and `routers` the router folder: neither starts an owner's category. */
export function reservedCategory(id: string): boolean {
    return id === "other" || id.split("/")[0] === ROUTERS;
}

export function readOrganizeState(dataDir: string): OrganizeState {
    let text: string;

    try {
        text = readFileSync(stateFile(dataDir), "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return {};
        }

        throw new Error("Organize skills' state file cannot be read.", { cause: error });
    }

    const parsed = JSON.parse(text) as unknown;

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("Organize skills' state file is not an object.");
    }

    return parsed as OrganizeState;
}

/**
 * Replace `path` with `bytes` through a new temporary file beside it, opened exclusively (never through an existing
 * file or link). Only a temporary file this call created is removed on failure.
 */
export function writeExclusive(path: string, bytes: string | Uint8Array, mode = 0o600): void {
    const temporary = join(dirname(path), `.organize-${randomUUID()}.tmp`);
    let created = false;

    try {
        const fd = openSync(temporary, "wx", mode);

        created = true;

        try {
            writeFileSync(fd, bytes);
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }

        renameSync(temporary, path);
    } catch (error) {
        if (created) {
            rmSync(temporary, { force: true });
        }

        throw error;
    }
}

export function writeOrganizeState(dataDir: string, state: OrganizeState): void {
    mkdirSync(join(dataDir, "noid-skill-organize"), { recursive: true });
    writeExclusive(stateFile(dataDir), `${JSON.stringify(state, null, 2)}\n`);
}

/** Check a list of categories from the owner; throws a message to show them. */
export function parseCategories(
    value: unknown,
    existing?: (path: string) => boolean,
): SkillCategory[] {
    if (!Array.isArray(value) || value.length < 1 || value.length > CATEGORY_LIMITS.categories) {
        throw new Error(`Send 1 to ${CATEGORY_LIMITS.categories} categories.`);
    }

    const seen = new Set<string>();

    return value.map((each: unknown) => {
        const { id, description } = (each ?? {}) as Record<string, unknown>;

        if (!validCategoryId(id, existing) || reservedCategory(id) || seen.has(id)) {
            throw new Error(
                `"${String(id)}" is not a category: use 1 to 3 parts joined by "/", each lowercase letters, digits and "-", at most 40, not starting with "routers" or being "other", each once.`,
            );
        }

        if (
            typeof description !== "string" ||
            description.trim() === "" ||
            description.length > CATEGORY_LIMITS.description ||
            description.includes("\n")
        ) {
            throw new Error(`Give "${id}" a one-line description of at most 200 characters.`);
        }

        seen.add(id);

        return { id, description: description.trim() };
    });
}
