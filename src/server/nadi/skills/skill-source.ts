/**
 * A folder of someone else's skills, read for an owner's trust card: what skills it has, what it runs, and one hash
 * (the manifest) of every entry's relative path, type, size and content. The card binds that hash. Trusting reads
 * the folder again, each file once through a descriptor that never follows a link, and refuses on any difference:
 * the owner only ever trusts what the card showed. With a downloads folder set, those same bytes are written to a
 * private stage there and moved into place without replacing anything; without one, the folder is trusted where it is.
 *
 * Limits: links, pipes and devices are refused rather than followed. A trusted folder that changes later is not
 * checked again: trusting is of a folder at one moment.
 */
import { createHash } from "node:crypto";
import {
    chmodSync,
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readdirSync,
    readSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { parse } from "yaml";
import { HttpError } from "../../runtime/errors.ts";
import { canonicalHostPath, hostRealpath } from "../../runtime/paths.ts";
import { FOLDER_LIMITS } from "./skill-folders.ts";

const MAX_BYTES = 64 * 1024 * 1024;
const SCRIPT = /\.(m?js|cjs|ts|py|sh|bash|rb|pl)$/;
const SIGNALS: [RegExp, string][] = [
    [/\b(fetch\(|https?:\/\/|curl\b|wget\b|axios|requests\.(get|post))/, "network"],
    [
        /\b(npm (i|install|ci)\b|npx\b|pip3? install|pnpm (add|install)|yarn add)/,
        "installs packages",
    ],
    [/\b(child_process|execSync|spawn\(|subprocess|os\.system|eval\()/, "runs commands"],
];

export type SkillSourceScan = {
    root: string;
    /** sha256 over every entry's relative path, type, size and content hash, in order. */
    manifest: string;
    skills: { name: string; description: string; folder: string }[];
    scripts: string[];
    signals: string[];
    license: string[];
    files: number;
    bytes: number;
};

type Entry =
    { rel: string; dir: true } | { rel: string; dir: false; content: Buffer; mode: number };

/** Every entry under `root`, sorted, each file read once; refuses links, special files and folders past the bounds. */
function walkSource(root: string, visit: (entry: Entry) => void): string {
    const lines: string[] = [];
    let entries = 0;
    let bytes = 0;

    if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
        throw new HttpError(400, `${root} is not a folder.`);
    }

    const realRoot = hostRealpath(root);

    const walk = (folder: string, depth: number) => {
        if (depth > FOLDER_LIMITS.depth) {
            throw new HttpError(400, `${root} is more than ${FOLDER_LIMITS.depth} levels deep.`);
        }

        if (!inside(hostRealpath(folder), realRoot)) {
            throw new HttpError(400, `${folder} leads outside ${root}.`);
        }

        for (const name of readdirSync(folder).sort()) {
            const path = join(folder, name);
            const rel = relative(root, path).split(sep).join("/");
            const stat = lstatSync(path);

            if (++entries > FOLDER_LIMITS.entries) {
                throw new HttpError(400, `${root} has more than ${FOLDER_LIMITS.entries} entries.`);
            }

            if (stat.isDirectory()) {
                lines.push(`${rel}\0dir`);
                visit({ rel, dir: true });
                walk(path, depth + 1);
            } else if (stat.isFile()) {
                const { content, mode } = readOnce(path);

                bytes += content.length;

                if (bytes > MAX_BYTES) {
                    throw new HttpError(400, `${root} holds more than 64 MiB.`);
                }

                lines.push(`${rel}\0file\0${content.length}\0${sha256(content)}`);
                visit({ rel, dir: false, content, mode });
            } else {
                // A link could lead out of the folder after it was trusted; a pipe could hang the read.
                throw new HttpError(
                    400,
                    `${rel} in ${root} is a link or special file; remove it first.`,
                );
            }
        }
    };

    walk(root, 1);

    return sha256(Buffer.from(lines.join("\n")));
}

export function scanSkillSource(root: string): SkillSourceScan {
    const scan: SkillSourceScan = {
        root,
        manifest: "",
        skills: [],
        scripts: [],
        signals: [],
        license: [],
        files: 0,
        bytes: 0,
    };
    const signals = new Set<string>();

    const rootName = basename(root);

    scan.manifest = walkSource(root, (entry) => {
        scan.files += 1;

        if (!entry.dir) {
            scan.bytes += entry.content.length;
            noteFile(entry.rel, entry.content, scan, signals, rootName);
        }
    });
    scan.signals = [...signals];

    return scan;
}

function noteFile(
    rel: string,
    content: Buffer,
    scan: SkillSourceScan,
    signals: Set<string>,
    rootName: string,
) {
    const base = rel.split("/").at(-1)!;

    if (!rel.includes("/") && /^(licen[cs]e|copying)/i.test(base)) {
        scan.license.push(base);
    }

    if (base === "SKILL.md") {
        const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content.toString("utf8"))?.[1];
        let meta: Record<string, unknown> = {};

        try {
            meta = (front === undefined ? {} : parse(front)) ?? {};
        } catch {
            meta = {};
        }

        const folder = rel === "SKILL.md" ? "." : rel.slice(0, -"/SKILL.md".length);

        scan.skills.push({
            name:
                typeof meta.name === "string"
                    ? meta.name
                    : folder === "."
                      ? rootName
                      : (folder.split("/").at(-1) ?? folder),
            description: typeof meta.description === "string" ? meta.description : "",
            folder,
        });

        for (const key of ["license", "author"]) {
            const value = meta[key];

            if (typeof value === "string" && !scan.license.includes(value)) {
                scan.license.push(value);
            }
        }
    }

    if (SCRIPT.test(base) || base === "package.json") {
        scan.scripts.push(rel);

        const text = content.toString("utf8");

        for (const [pattern, what] of SIGNALS) {
            if (pattern.test(text)) {
                signals.add(`${rel}: ${what}`);
            }
        }
    }
}

/** The bytes and permission bits of a regular file, read through one descriptor that never follows a link. */
function readOnce(path: string): { content: Buffer; mode: number } {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

    try {
        const stat = fstatSync(fd);

        if (!stat.isFile() || stat.size > MAX_BYTES) {
            throw new HttpError(400, `${path} is not a readable file.`);
        }

        const buffer = Buffer.alloc(stat.size);
        let read = 0;

        while (read < stat.size) {
            const count = readSync(fd, buffer, read, stat.size - read, read);

            if (count === 0) {
                break;
            }

            read += count;
        }

        return { content: buffer.subarray(0, read), mode: stat.mode & 0o755 };
    } finally {
        closeSync(fd);
    }
}

function sha256(content: Buffer): string {
    return createHash("sha256").update(content).digest("hex");
}

const inside = (path: string, folder: string) => {
    const rel = relative(folder, path);

    return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
};

/** Where trusting `root` puts it: itself without a downloads folder or when already in it, else a free name there. */
export function skillSourceTarget(root: string, downloads: string | undefined): string {
    const realRoot = canonicalHostPath(root);

    if (downloads === undefined) {
        return realRoot;
    }

    const realDownloads = canonicalHostPath(downloads);

    if (inside(realRoot, realDownloads)) {
        return realRoot;
    }

    const slug =
        basename(realRoot)
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, "-")
            .replace(/^[-.]+|-+$/g, "") || "skills";

    for (let n = 1; n < 100; n++) {
        const path = join(realDownloads, n === 1 ? slug : `${slug}-${n}`);

        if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
            return path;
        }
    }

    throw new HttpError(409, `${downloads} has too many folders called ${slug}.`);
}

/**
 * Put the folder the owner trusted at `target` (from `skillSourceTarget`), as the card showed it (`manifest`):
 * in place, it is read again and compared; elsewhere, its bytes, read once, go to a private stage beside `target`
 * that becomes `target` only if their manifest matches and nothing is there yet. Throws, writing nothing, otherwise.
 */
export function placeSkillSource(root: string, target: string, manifest: string): void {
    if (target === root) {
        if (walkSource(root, () => {}) !== manifest) {
            throw new HttpError(409, `${root} changed after the owner saw it.`);
        }

        return;
    }

    // Already copied (a replay after a restart): the same manifest there is done.
    const existing = lstatSync(target, { throwIfNoEntry: false });

    if (existing !== undefined) {
        if (!existing.isSymbolicLink() && walkSource(target, () => {}) === manifest) {
            return;
        }

        throw new HttpError(409, `${target} is taken; ask again.`);
    }

    mkdirSync(dirname(target), { recursive: true });

    const stage = mkdtempSync(join(dirname(target), ".nadi-skills-"));

    try {
        const copied = walkSource(root, (entry) => {
            const path = join(stage, ...entry.rel.split("/"));

            if (entry.dir) {
                mkdirSync(path);
            } else {
                writeFileSync(path, entry.content, { flag: "wx", mode: entry.mode | 0o600 });
            }
        });

        if (copied !== manifest) {
            throw new HttpError(409, `${root} changed after the owner saw it.`);
        }

        if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) {
            throw new HttpError(409, `${target} appeared while copying; ask again.`);
        }

        chmodSync(stage, 0o755);
        // A non-empty folder at `target` makes this fail rather than be replaced.
        renameSync(stage, target);
    } catch (error) {
        rmSync(stage, { recursive: true, force: true });

        throw error;
    }
}

/** The card's lines about a scanned folder, short enough to read on a phone. Its text is the download's: one line each. */
export function describeSkillSource(scan: SkillSourceScan): string[] {
    const flat = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();

    const list = (items: string[], max: number) => {
        const shown = items.map(flat);

        return shown.length <= max
            ? shown.join(", ")
            : `${shown.slice(0, max).join(", ")} and ${shown.length - max} more`;
    };

    return [
        `Folder: ${scan.root} (${scan.files} entries, ${Math.ceil(scan.bytes / 1024)} KiB)`,
        `Skills (${scan.skills.length}): ${
            list(
                scan.skills.map(({ name, description }) =>
                    description === "" ? name : `${name} (${description.slice(0, 80)})`,
                ),
                8,
            ) || "none found"
        }`,
        `Scripts (${scan.scripts.length}): ${list(scan.scripts, 8) || "none"}`,
        `License or author: ${list(scan.license, 4) || "none found"}`,
        ...(scan.signals.length === 0 ? [] : [`⚠ ${list(scan.signals, 6)}`]),
    ];
}
