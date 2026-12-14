import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { deadlineError, MAX_ENTRIES, unavailable, type HistoryBudget } from "../bounds.ts";
import { exactPath, outsideData } from "../paths.ts";

const MAX_SESSION_KEY = 384;

export type Candidate = { key: string; mtime: number };

export function safeName(name: string) {
    return (
        name !== "" &&
        !name.startsWith(".") &&
        !/[/\\\p{Cc}]/u.test(name) &&
        name.toLowerCase() !== "auth.json"
    );
}

export function safeKey(key: string, parts: string[]) {
    return Buffer.byteLength(key) <= MAX_SESSION_KEY && parts.every(safeName);
}

async function pathInfo(path: string) {
    try {
        return await lstat(path);
    } catch (error) {
        // Optional files and directories may be absent or disappear during enumeration.
        if (!["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) {
            throw error;
        }

        return undefined;
    }
}

export async function jsonlRoot(root: string, dataDir: string) {
    exactPath(root);
    outsideData(root, await realpath(dataDir), true);

    if ((await realpath(root)) !== root || !(await lstat(root)).isDirectory()) {
        throw unavailable();
    }

    return root;
}

export async function openJsonlDir(path: string) {
    if ((await pathInfo(path))?.isDirectory() && (await realpath(path)) === path) {
        return opendir(path, { bufferSize: 1 });
    }

    return undefined;
}

export async function* directoryEntries(path: string) {
    const dir = await openJsonlDir(path);

    if (dir) {
        yield* dir;
    }
}

async function fileInfo(root: string, key: string) {
    const parts = key.split("/");
    const path = join(root, key);
    let parent = root;

    // Includes Gemini's fixed hidden directories. Never follow a discovered symlink to a transcript.
    for (const part of parts.slice(0, -1)) {
        parent = join(parent, part);

        if (!(await pathInfo(parent))?.isDirectory()) {
            return undefined;
        }
    }

    const info = await pathInfo(path);

    return info?.isFile() && info.nlink === 1 && (await realpath(path)) === path ? info : undefined;
}

export async function jsonlCandidate(root: string, fileKey: string, since: number, key = fileKey) {
    const info = await fileInfo(root, fileKey);

    return info && info.mtimeMs >= since ? { key, mtime: info.mtimeMs } : undefined;
}

export async function openJsonl(root: string, key: string | undefined, budget: HistoryBudget) {
    if (!key) {
        throw unavailable();
    }

    if (!budget.canRead) {
        throw deadlineError();
    }

    const before = await fileInfo(root, key);

    if (!before) {
        throw unavailable();
    }

    if (!budget.canRead) {
        throw deadlineError();
    }

    const path = join(root, key);

    budget.scannedFiles++;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

    try {
        const info = await file.stat();

        if (
            !info.isFile() ||
            info.nlink !== 1 ||
            info.dev !== before.dev ||
            info.ino !== before.ino ||
            (await realpath(path)) !== path
        ) {
            throw unavailable();
        }

        return { file, info };
    } catch (error) {
        await file.close();

        throw error;
    }
}

export function newestMtime(a: Candidate, b: Candidate) {
    return b.mtime - a.mtime || a.key.localeCompare(b.key);
}

type CandidateLookup = (key: string, since: number) => Promise<Candidate | undefined>;

/** Yield once per directory entry, including rejected entries. Null is an uncharged deadline checkpoint. */
export class EntryWalk {
    readonly #entries: AsyncGenerator<string | null | undefined, void>;
    readonly #candidate: CandidateLookup;
    readonly #order: (a: Candidate, b: Candidate) => number;
    #done = false;

    constructor(
        entries: AsyncGenerator<string | null | undefined, void>,
        candidate: CandidateLookup,
        order = newestMtime,
    ) {
        this.#entries = entries;
        this.#candidate = candidate;
        this.#order = order;
    }

    get done() {
        return this.#done;
    }

    async collect(budget: HistoryBudget, since: number) {
        const batch: Candidate[] = [];

        while (!this.#done && budget.entries < MAX_ENTRIES && budget.remainingMs > 0) {
            const entry = await this.#entries.next();

            if (entry.done) {
                this.#done = true;
                break;
            }

            if (entry.value === null) {
                continue;
            }

            budget.entries++;

            if (entry.value) {
                const candidate = await this.#candidate(entry.value, since);

                if (candidate) {
                    batch.push(candidate);
                }
            }
        }

        return batch.sort(this.#order);
    }

    async close() {
        this.#done = true;
        await this.#entries.return();
    }
}
