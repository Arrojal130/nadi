/**
 * Organize skills: move a skills root's skill folders into one level of category folders, rewrite the relative links
 * the moves affect, and mark routers, as one git commit that Undo can reverse.
 *
 * - Roots come only from `listRoots` (Pi's non-project skill folders, the owner's extra skill folders, and their
 *   first-level folders that are repositories of their own); routes name a root by id, never by path. A root outside
 *   a git work tree, or one git tracks nothing in yet, is preview-only.
 * - A category is a path of 1 to 3 folders inside the root (`devops`, `tools/git`). A move up a skill's own branch
 *   happens only when the owner's draft asks for it: Classify never proposes one as its default (`up` rows).
 * - `buildWriteSet` is read-only and makes the exact write set (moves, and each edited file's bytes before and after)
 *   for both Preview and Apply; its fingerprint is a hash of that set, so Apply refuses anything Preview did not show.
 * - Every write path is checked first: no symlink on the way, nothing in a nested repository or a gitlink, nothing
 *   outside the root. Git must hold every moved file (no untracked or ignored payload, no ignored destination), and
 *   the root must be clean.
 * - Apply and Undo run one at a time in this process. The intent (HEAD before, the exact file changes) is saved before
 *   the first write; a failure before the commit restores those paths from that HEAD, and an Apply cut off by a
 *   restart is compared with its intent when Organize opens next. Staging and the commit use literal pathspecs of the
 *   changed files only, so other staged work stays staged and out of the commit.
 *
 * Limits: a writer outside Nadi that edits the same files between the checks and the commit races with Apply, and a
 * rollback can lose its uncommitted bytes in those files; commit hooks must not change what is staged (a hook that
 * reformats or stages other files changes the commit, which Organize does not check byte by byte); links from outside
 * the root, bare-text paths, scripts and Pi settings are listed, never rewritten; running sessions keep the old paths
 * until they start again. Undo for a root that left the list checks its real path and repository, not the folder's
 * identity: a different checkout put at the same path with the same commits is taken for it. Apply's vanished-skill
 * check reads the Host catalogue only, so a bot's extra folder losing a skill is not reported.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    readlinkSync,
    renameSync,
    rmdirSync,
    statSync,
    unlinkSync,
} from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type { ClassifyRequest, ClassifyResult } from "../function-models/classify.ts";
import {
    CATEGORY_LIMITS,
    parseCategories,
    readOrganizeState,
    reservedCategory,
    ROUTERS,
    validCategoryId,
    writeExclusive,
    writeOrganizeState,
    type ApplyRecord,
    type OrganizeState,
    type SkillCategory,
} from "./skill-categories.ts";
import { markRouter, rewriteLinks } from "./skill-edits.ts";
import { type Bind, containerPath } from "./skill-folders.ts";
import { HERMES_CATEGORIES, OTHER, ROUTER_SURE, sortSkills } from "./skill-sort.ts";
import { COMPUTER_HOME } from "../computer/computer.ts";
import { sharedSkillFolders } from "../../work/files/env-files.ts";
import { settingsEntries, type SkillSources } from "./skills.ts";

/** Nadi Computer finds skills at most 3 folders below a skill folder (`work/files/env-files.ts`). */
const COMPUTER_DEPTH = 3;
const SCAN_DEPTH = 10;
const TEXT_BYTES = 256 * 1024;
const COMMIT_MESSAGE = "Organize skills (Nadi)";
const NOT_GIT = "Preview only: not a git repository.";
const UNTRACKED = "Not committed to git yet";

export class OrganizeError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

// ---------------------------------------------------------------------------------------------------------- git

type GitResult = { code: number; stdout: Buffer; stderr: string };

function git(repo: string, args: string[], input = "", timeoutMs = 60_000): Promise<GitResult> {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };

    for (const key of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_LITERAL_PATHSPECS"]) {
        delete env[key];
    }

    return new Promise((resolve, reject) => {
        const child = spawn("git", ["-C", repo, ...args], { env, timeout: timeoutMs });
        const out: Buffer[] = [];
        const err: Buffer[] = [];

        child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
        child.on("error", reject);
        // A command that reads no input may exit before it is written.
        child.stdin.on("error", () => undefined);
        child.on("close", (code) =>
            resolve({
                code: code ?? 1,
                stdout: Buffer.concat(out),
                stderr: Buffer.concat(err).toString("utf8"),
            }),
        );
        child.stdin.end(input);
    });
}

async function gitText(repo: string, args: string[], input?: string): Promise<string> {
    const result = await git(repo, args, input);

    if (result.code !== 0) {
        throw new Error(`git ${args[0]} failed: ${result.stderr.trim().split("\n")[0] ?? ""}`);
    }

    return result.stdout.toString("utf8");
}

const nulList = (text: string) => text.split("\0").filter((each) => each !== "");
const literal = (paths: readonly string[]) => paths.map((path) => `:(literal)${path}\0`).join("");
const FROM_STDIN = ["--pathspec-from-file=-", "--pathspec-file-nul"];

async function headOf(repo: string): Promise<string | undefined> {
    const result = await git(repo, ["rev-parse", "--verify", "-q", "HEAD"]);

    return result.code === 0 ? result.stdout.toString("utf8").trim() : undefined;
}

/** `A`/`D`/`M` and path pairs from `--name-status -z` output. */
function nameStatus(text: string): [string, string][] {
    const parts = nulList(text);
    const pairs: [string, string][] = [];

    for (let index = 0; index + 1 < parts.length; index += 2) {
        pairs.push([parts[index]!, parts[index + 1]!]);
    }

    return pairs;
}

function sameChanges(actual: [string, string][], expected: [string, string][]): boolean {
    const key = (pairs: [string, string][]) =>
        pairs
            .map(([status, path]) => `${status} ${path}`)
            .sort()
            .join("\n");

    return key(actual) === key(expected);
}

// -------------------------------------------------------------------------------------------------------- roots

export type OrganizeRoot = {
    id: string;
    /** The path for people, with `~` for the home folder. */
    label: string;
    /** Real path. */
    dir: string;
    /** Where it comes from; `repo` is a first-level folder that is a repository of its own. */
    source: RootSource;
    /** The bot whose skill folder it is. */
    bot?: string;
    /** Skill folders in it. */
    skills: number;
    kind: "git" | "preview-only";
    /** Why a root is preview-only. */
    reason?: string;
    /** The repository's top folder, for a git root. */
    repo?: string;
    /** Its path in the Computer and the Computer skill folder holding it, for the depth warning. */
    computer?: { dir: string; base: string };
};

export type RootSource = "home" | "pi" | "settings" | "global" | "bot" | "repo";

/** The owner's extra skill folders (`skill-folders.ts`) and the Computer's binds, as the app has them. */
export type FolderSources = {
    extras: readonly { path: string; source: "global" | "bot"; bot?: string }[];
    binds: readonly Bind[];
};

function lstatOf(path: string) {
    try {
        return lstatSync(path);
    } catch {
        return undefined;
    }
}

const isFile = (path: string) => lstatOf(path)?.isFile() === true;

/** Whether `dir` is a skill for Pi: its `SKILL.md` is a file, or a link to one. Only read, never followed for writes. */
function hasMarker(dir: string): boolean {
    const marker = join(dir, "SKILL.md");
    const stat = lstatOf(marker);

    if (stat?.isSymbolicLink() === true) {
        try {
            return statSync(marker).isFile();
        } catch {
            return false;
        }
    }

    return stat?.isFile() === true;
}

/** Folders below a root: up to three category folders and the skill folder (`CATEGORY_LIMITS.depth` + 1). */
const ROOT_DEPTH = CATEGORY_LIMITS.depth + 1;

function holdsSkills(dir: string, depth: number): boolean {
    let entries;

    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch {
        return false;
    }

    return entries.some(
        (entry) =>
            entry.isDirectory() &&
            !entry.name.startsWith(".") &&
            (hasMarker(join(dir, entry.name)) ||
                (depth > 1 && holdsSkills(join(dir, entry.name), depth - 1))),
    );
}

const prefixOf = (repo: string, dir: string) => relative(repo, dir).split(sep).join("/");

/** Whether `dir` is at or below a gitlink of `repo` (an uninitialized submodule): files there are not `repo`'s. */
async function underGitlink(repo: string, dir: string): Promise<boolean> {
    const ancestors: string[] = [];

    for (let path = prefixOf(repo, dir); path !== "" && path !== "."; path = posix.dirname(path)) {
        ancestors.push(path);
    }

    if (ancestors.length === 0) {
        return false;
    }

    const index = await git(repo, [
        "ls-files",
        "-s",
        "-z",
        "--",
        ...ancestors.map((path) => `:(literal)${path}`),
    ]);

    return nulList(index.stdout.toString("utf8")).some(
        (line) =>
            line.startsWith("160000 ") && ancestors.includes(line.slice(line.indexOf("\t") + 1)),
    );
}

type RootMeta = { source: RootSource; bot?: string };

/** The Computer skill folders, for where a root sits in the Computer: the shared ones and the bound extra ones. */
function computerFolders({ extras, binds }: FolderSources): string[] {
    return [
        ...sharedSkillFolders(COMPUTER_HOME),
        ...extras.flatMap(({ path }) => containerPath(path, binds) ?? []),
    ];
}

/** The root at `dir`, or undefined when it is at or below a gitlink. */
async function rootFor(
    dir: string,
    meta: RootMeta,
    home: string,
    folders: FolderSources,
): Promise<OrganizeRoot | undefined> {
    const id = createHash("sha256").update(dir).digest("hex").slice(0, 16);
    const label = dir === home || dir.startsWith(home + sep) ? `~${dir.slice(home.length)}` : dir;
    const mounted = containerPath(dir, folders.binds);
    const base = computerFolders(folders).find(
        (folder) => mounted !== null && (mounted === folder || mounted.startsWith(`${folder}/`)),
    );
    const root = {
        id,
        label,
        dir,
        ...meta,
        skills: scan(dir, new Set()).skills.filter(({ linked }) => linked !== true).length,
        ...(mounted !== null && base !== undefined ? { computer: { dir: mounted, base } } : {}),
    };
    const top = await git(dir, ["rev-parse", "--show-toplevel"]);
    const repo = top.code === 0 ? realpathSync(top.stdout.toString("utf8").trim()) : undefined;

    if (repo === undefined) {
        return { ...root, kind: "preview-only", reason: NOT_GIT };
    }

    if (await underGitlink(repo, dir)) {
        return undefined;
    }

    const prefix = prefixOf(repo, dir);
    const tracked = await git(repo, [
        "ls-files",
        "-z",
        "--",
        ...(prefix === "" ? [] : [`:(literal)${prefix}`]),
    ]);

    return tracked.stdout.length === 0
        ? { ...root, kind: "preview-only", reason: UNTRACKED }
        : { ...root, kind: "git", repo };
}

const isFolder = (path: string) => lstatOf(path)?.isDirectory() === true;

/**
 * The places to organize, in Pi's order: Pi's own folder, `~/.agents/skills`, each Pi settings path that is a
 * folder of skills, and the owner's extra skill folders, when they hold skills; plus each of their first-level
 * folders that is a repository of its own (`shared`). Not a single skill, nor a folder inside a root already listed;
 * none at a gitlink.
 */
export async function listRoots(
    sources: SkillSources,
    folders: FolderSources,
): Promise<OrganizeRoot[]> {
    const home = realpathSync(sources.home);
    const places: (RootMeta & { dir: string })[] = [
        { dir: join(sources.agentDir, "skills"), source: "pi" },
        { dir: join(sources.home, ".agents", "skills"), source: "home" },
        ...settingsEntries(sources).map((dir) => ({ dir, source: "settings" as const })),
        ...folders.extras.map(({ path, source, bot }) => ({
            dir: path,
            source,
            ...(bot === undefined ? {} : { bot }),
        })),
    ];
    const listed: string[] = [];
    const roots: (OrganizeRoot | undefined)[] = [];

    for (const { dir: path, ...meta } of places) {
        const dir = tryRealpath(path);

        // A Pi settings path inside a listed root is that root's own folder; an extra folder the owner named stays.
        if (
            dir === undefined ||
            !isFolder(dir) ||
            hasMarker(dir) ||
            listed.includes(dir) ||
            (meta.source === "settings" && listed.some((each) => inside(dir, each)))
        ) {
            continue;
        }

        if (holdsSkills(dir, ROOT_DEPTH)) {
            listed.push(dir);
            roots.push(await rootFor(dir, meta, home, folders));
        }

        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const folder = join(dir, entry.name);

            if (
                entry.isDirectory() &&
                !entry.name.startsWith(".") &&
                !listed.includes(folder) &&
                lstatOf(join(folder, ".git")) !== undefined &&
                holdsSkills(folder, ROOT_DEPTH)
            ) {
                listed.push(folder);
                roots.push(await rootFor(folder, { ...meta, source: "repo" }, home, folders));
            }
        }
    }

    return roots.filter((root) => root !== undefined);
}

// --------------------------------------------------------------------------------------------------------- scan

type ScannedSkill = { id: string; name: string; description: string; linked?: true };

type Scan = {
    skills: ScannedSkill[];
    /** Markdown and other text files outside nested repositories, relative to the root. */
    markdown: string[];
    others: string[];
    symlinks: { path: string; target?: string }[];
};

function tryRealpath(path: string): string | undefined {
    try {
        return realpathSync(path);
    } catch {
        return undefined;
    }
}

function skillInfo(id: string, file: string): ScannedSkill {
    const name = posix.basename(id);

    try {
        const { frontmatter } = parseFrontmatter(readFileSync(file, "utf8")) as {
            frontmatter: { name?: unknown; description?: unknown };
        };

        return {
            id,
            name: typeof frontmatter.name === "string" ? frontmatter.name : name,
            description: typeof frontmatter.description === "string" ? frontmatter.description : "",
        };
    } catch {
        return { id, name, description: "" };
    }
}

/** A link in the root: listed for warnings, and a linked skill when it leads to one (never moved). */
function addLink(found: Scan, path: string, abs: string, inSkill: boolean): void {
    const target = tryRealpath(abs);

    found.symlinks.push({ path, target });

    if (!inSkill && target !== undefined && isFile(join(target, "SKILL.md"))) {
        found.skills.push({ ...skillInfo(path, join(target, "SKILL.md")), linked: true });
    }
}

/** The root's skills (folders with a `SKILL.md`) and text files, never following a link or entering a nested repo. */
function scan(root: string, gitlinks: ReadonlySet<string>): Scan {
    const found: Scan = { skills: [], markdown: [], others: [], symlinks: [] };

    const walk = (dir: string, inSkill: boolean, depth: number): void => {
        for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
            const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
            const abs = join(root, path);

            if (entry.name.startsWith(".") || entry.name === "node_modules") {
                continue;
            }

            if (entry.isSymbolicLink()) {
                addLink(found, path, abs, inSkill);
            } else if (entry.isDirectory()) {
                if (gitlinks.has(path) || lstatOf(join(abs, ".git")) !== undefined) {
                    continue;
                }

                const skill = !inSkill && hasMarker(abs);

                // A linked `SKILL.md` makes a skill Pi sees, but Organize never moves it.
                if (skill) {
                    found.skills.push({
                        ...skillInfo(path, join(abs, "SKILL.md")),
                        ...(isFile(join(abs, "SKILL.md")) ? {} : { linked: true as const }),
                    });
                }

                if (depth < SCAN_DEPTH) {
                    walk(path, inSkill || skill, depth + 1);
                }
            } else if (entry.isFile()) {
                (entry.name.endsWith(".md") ? found.markdown : found.others).push(path);
            }
        }
    };

    walk("", false, 0);
    found.skills.sort((left, right) => (left.id < right.id ? -1 : 1));

    return found;
}

/** Every entry below a moved folder (files and links as they are), and whether it holds a `.git`. */
function treeFiles(root: string, dir: string): { files: string[]; repo: boolean } {
    const files: string[] = [];
    let repo = false;

    const walk = (path: string): void => {
        for (const entry of readdirSync(join(root, path), { withFileTypes: true })) {
            const each = `${path}/${entry.name}`;

            if (entry.name === ".git") {
                repo = true;
            } else if (entry.isDirectory()) {
                walk(each);
            } else {
                files.push(each);
            }
        }
    };

    walk(dir);

    return { files, repo };
}

/** The root's paths in the git index, relative to the root: gitlinks, and every other file (none outside git). */
type Inventory = { gitlinks: Set<string>; tracked?: Set<string> };

async function inventoryOf(root: OrganizeRoot): Promise<Inventory> {
    if (root.repo === undefined) {
        return { gitlinks: new Set() };
    }

    const found = { gitlinks: new Set<string>(), tracked: new Set<string>() };

    const prefix = prefixOf(root.repo, root.dir);
    const text = await gitText(root.repo, [
        "ls-files",
        "-s",
        "-z",
        "--",
        ...(prefix === "" ? [] : [`:(literal)${prefix}`]),
    ]);

    for (const line of nulList(text)) {
        const path = line
            .slice(line.indexOf("\t") + 1)
            .slice(prefix === "" ? 0 : prefix.length + 1);

        (line.startsWith("160000 ") ? found.gitlinks : found.tracked).add(path);
    }

    return found;
}

/**
 * Why writing `path` (relative to the root) is refused: a link on the way, a nested repository, or a gitlink. Only
 * the folders that exist are checked, so for a new path this is its nearest existing folder.
 */
function confinement(
    root: string,
    path: string,
    gitlinks: ReadonlySet<string>,
): string | undefined {
    let current = "";

    for (const part of path.split("/")) {
        current = current === "" ? part : `${current}/${part}`;

        if (part === "" || part === "." || part === "..") {
            return `${path} is not a plain path inside the root`;
        }

        if (gitlinks.has(current)) {
            return `${current} is a nested repository`;
        }

        const stat = lstatOf(join(root, current));

        if (stat === undefined) {
            return undefined;
        }

        if (stat.isSymbolicLink()) {
            return `${current} is a link`;
        }

        if (stat.isDirectory() && lstatOf(join(root, current, ".git")) !== undefined) {
            return `${current} is a nested repository`;
        }
    }

    return undefined;
}

// ---------------------------------------------------------------------------------------------------- write set

export type Draft = { skills: Record<string, { to?: string; router?: boolean }> };

type Move = { from: string; to: string };
type Edit = { path: string; final: string; before: Buffer; after: Buffer };

export type WriteSet = {
    root: OrganizeRoot;
    moves: Move[];
    edits: Edit[];
    skips: string[];
    warnings: string[];
    /** Why Apply would refuse: empty when it may go ahead. */
    blocked: string[];
    /** Every file change the commit holds, relative to the repository. */
    changes: [string, string][];
    headBefore?: string;
    fingerprint: string;
};

export function parseDraft(value: unknown): Draft {
    const skills = (value as { skills?: unknown } | null)?.skills;

    if (typeof skills !== "object" || skills === null || Array.isArray(skills)) {
        throw new OrganizeError(400, "Send a draft: { skills: { <skill id>: { to, router } } }.");
    }

    const parsed: Draft["skills"] = {};

    for (const [id, choice] of Object.entries(skills as Record<string, unknown>)) {
        const { to, router } = (choice ?? {}) as Record<string, unknown>;

        if (
            !(to === undefined || to === null || typeof to === "string") ||
            !(router === undefined || typeof router === "boolean")
        ) {
            throw new OrganizeError(400, `The draft for ${id} is not { to, router }.`);
        }

        parsed[id] = {
            ...(typeof to === "string" && to !== "" ? { to } : {}),
            ...(router === true ? { router } : {}),
        };
    }

    return { skills: parsed };
}

function projector(moves: readonly Move[]): (path: string) => string {
    return (path) => {
        for (const { from, to } of moves) {
            if (path === from || path.startsWith(`${from}/`)) {
                return to + path.slice(from.length);
            }
        }

        return path;
    };
}

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const inside = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A text file's contents; `exact` is false when it is not valid UTF-8 (shown for warnings, never edited). */
function readText(path: string): { text: string; exact: boolean } | undefined {
    try {
        if (statSync(path).size > TEXT_BYTES) {
            return undefined;
        }

        const bytes = readFileSync(path);

        if (bytes.includes(0)) {
            return undefined;
        }

        try {
            return { text: UTF8.decode(bytes), exact: true };
        } catch {
            return { text: bytes.toString("utf8"), exact: false };
        }
    } catch {
        return undefined;
    }
}

/** Mentions of moved paths that are not parsed links: listed, never changed. */
function bareText(path: string, text: string, spans: [number, number][], moves: Move[]): string[] {
    let plain = text;

    for (const [start, end] of spans) {
        plain = plain.slice(0, start) + " ".repeat(end - start) + plain.slice(end);
    }

    const named = moves
        .map(({ from }) => from)
        .filter((from) =>
            new RegExp(`(?:^|[^\\w.-])${from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`).test(plain),
        );

    return named.length === 0 ? [] : [`${path} names moved paths in text: ${named.join(", ")}.`];
}

function settingsWarnings(sources: SkillSources, root: string, moves: Move[]): string[] {
    const warnings: string[] = [];

    for (const raw of sources.settingsPaths) {
        const entry = raw.trim().replace(/^[-+!]/, "");

        if (entry === "" || /[*?]/.test(entry)) {
            continue;
        }

        const path =
            entry === "~" || entry.startsWith("~/")
                ? join(sources.home, entry.slice(1))
                : join(entry.startsWith("/") ? "" : sources.agentDir, entry);
        const real = tryRealpath(path) ?? path;

        if (moves.some(({ from }) => inside(real, join(root, from)))) {
            warnings.push(`Pi's skills setting "${raw}" points into a moved folder; update it.`);
        }
    }

    return warnings;
}

/** Each moved file as a deletion and an addition (relative to the repository), refusing what cannot move. */
function moveChanges(
    root: string,
    { gitlinks, tracked }: Inventory,
    moves: readonly Move[],
    inRepo: (path: string) => string,
    blocked: string[],
): { changes: [string, string][]; added: string[] } {
    const changes: [string, string][] = [];
    const added: string[] = [];

    for (const { from, to } of moves) {
        for (const path of [from, to]) {
            const refused = confinement(root, path, gitlinks);

            if (refused !== undefined) {
                blocked.push(`${refused}; nothing is written there.`);
            }
        }

        if (lstatOf(join(root, to)) !== undefined) {
            blocked.push(`${to} already exists.`);
            continue;
        }

        const tree = treeFiles(root, from);

        if (tree.repo || [...gitlinks].some((link) => inside(link, from))) {
            blocked.push(`${from} holds a nested repository.`);
        }

        const untracked = tree.files.filter((file) => tracked !== undefined && !tracked.has(file));

        if (untracked.length > 0) {
            blocked.push(
                `Files git does not track would be moved: ${untracked.slice(0, 5).join(", ")}.`,
            );
        }

        for (const file of tree.files) {
            const moved = inRepo(to + file.slice(from.length));

            changes.push(["D", inRepo(file)], ["A", moved]);
            added.push(moved);
        }
    }

    return { changes, added };
}

/**
 * The checks, file changes and fingerprint for `moves` and `edits`, shared by Apply and Undo. Read-only.
 */
async function assemble(
    root: OrganizeRoot,
    index: Inventory,
    plan: Plan,
    record: ApplyRecord | undefined,
): Promise<WriteSet> {
    const { moves, edits, blocked } = plan;
    const prefix = root.repo === undefined ? "" : prefixOf(root.repo, root.dir);
    const inRepo = (path: string) => (prefix === "" ? path : `${prefix}/${path}`);
    const { changes, added } = moveChanges(root.dir, index, moves, inRepo, blocked);

    for (const edit of edits) {
        const refused = confinement(root.dir, edit.path, index.gitlinks);

        if (refused !== undefined) {
            blocked.push(`${refused}; nothing is written there.`);
        }

        if (!moves.some(({ to }) => inside(edit.final, to))) {
            changes.push(["M", inRepo(edit.final)]);
        }
    }

    if (record !== undefined && ["applying", "unresolved"].includes(record.status)) {
        blocked.push("An earlier Apply is not resolved yet: see its record first.");
    }

    let headBefore: string | undefined;

    if (root.kind !== "git" || root.repo === undefined) {
        blocked.push(root.reason ?? NOT_GIT);
    } else if (moves.length > 0 || edits.length > 0) {
        headBefore = await gitChecks(root.repo, prefix, added, blocked);
    }

    const fingerprint = createHash("sha256")
        .update(
            JSON.stringify({
                root: root.dir,
                moves,
                changes,
                edits: edits.map((edit) => [
                    edit.path,
                    edit.final,
                    sha(edit.before),
                    sha(edit.after),
                ]),
            }),
        )
        .digest("hex");

    return { ...plan, root, changes, headBefore, fingerprint };
}

async function gitChecks(
    repo: string,
    prefix: string,
    added: string[],
    blocked: string[],
): Promise<string | undefined> {
    const headBefore = await headOf(repo);
    const scope = prefix === "" ? [] : [`:(literal)${prefix}`];
    const status = await gitText(repo, [
        "status",
        "--porcelain",
        "-z",
        "--untracked-files=all",
        "--",
        ...scope,
    ]);
    const ignored = await git(
        repo,
        ["check-ignore", "-z", "--stdin"],
        added.map((path) => `${path}\0`).join(""),
    );

    if (headBefore === undefined) {
        blocked.push("The repository has no commit yet.");
    }

    if (status !== "") {
        const paths = nulList(status)
            .slice(0, 5)
            .map((line) => line.slice(3));

        blocked.push(
            `The root has uncommitted changes (${paths.join(", ")}): commit or stash them first.`,
        );
    }

    if (ignored.code === 0) {
        blocked.push(
            `Git would ignore: ${nulList(ignored.stdout.toString("utf8")).slice(0, 5).join(", ")}.`,
        );
    }

    if ((await git(repo, ["var", "GIT_COMMITTER_IDENT"])).code !== 0) {
        blocked.push("Git has no committer name and email for this repository.");
    }

    return headBefore;
}

type Plan = {
    moves: Move[];
    edits: Edit[];
    skips: string[];
    warnings: string[];
    blocked: string[];
};

/** Where `id` goes for the owner's `choice`, undefined when it stays, or why it cannot go there. */
function target(
    root: string,
    id: string,
    to: string,
    taken: ReadonlySet<string>,
): string | { refusal: string } | undefined {
    if (to !== ROUTERS && !eligibleIn(root)(to)) {
        return { refusal: `"${to}" is not a category path.` };
    }

    const refusal = prefixRefusal(root, to, taken);

    if (refusal !== undefined) {
        return { refusal };
    }

    const path = `${to}/${posix.basename(id)}`;

    return path === id ? undefined : path;
}

/** Whether `id` can be a destination in `root`: one rule for drafts, saved categories and classifier choices. */
export function eligibleIn(root: string): (id: string) => boolean {
    const plain = (path: string) => isFolder(join(root, path));

    return (id) => validCategoryId(id, plain) && !reservedCategory(id);
}

/**
 * Why the folder `to` cannot take a skill, checked on every prefix before anything is written: a skill there (now, or
 * after this write set's own moves) or a file. `confinement` refuses links and nested repositories on the same path.
 */
function prefixRefusal(root: string, to: string, taken: ReadonlySet<string>): string | undefined {
    const parts = to.split("/");

    for (let length = 1; length <= parts.length; length++) {
        const prefix = parts.slice(0, length).join("/");
        const stat = lstatOf(join(root, prefix));

        if (
            taken.has(prefix) ||
            (stat !== undefined && !stat.isDirectory() && !stat.isSymbolicLink()) ||
            (stat?.isDirectory() === true && hasMarker(join(root, prefix)))
        ) {
            return `The category "${to}" is inside a skill or a file (${prefix}).`;
        }
    }

    return undefined;
}

/** The moves and the router marks the draft asks for. */
function planMoves(root: string, draft: Draft, found: Scan, plan: Plan): string[] {
    const skills = new Map(found.skills.map((skill) => [skill.id, skill]));
    const routers: string[] = [];
    const targets = new Set<string>();
    // The tree as the draft leaves it: every skill where it is, and every skill where the draft sends it.
    const taken = new Set(skills.keys());

    for (const [id, { to }] of Object.entries(draft.skills)) {
        if (to !== undefined) {
            taken.add(`${to}/${posix.basename(id)}`);
        }
    }

    for (const [id, choice] of Object.entries(draft.skills)) {
        const skill = skills.get(id);
        const asked = choice.to !== undefined || choice.router === true;

        if (skill === undefined || skill.linked === true) {
            if (skill === undefined) {
                plan.blocked.push(`${id} is not a skill in this root.`);
            } else if (asked) {
                plan.skips.push(`${id}: not moved or marked (link).`);
            }

            continue;
        }

        if (choice.router === true) {
            routers.push(id);
        }

        const to = choice.to === undefined ? undefined : target(root, id, choice.to, taken);

        if (typeof to === "object") {
            plan.blocked.push(to.refusal);
        } else if (to !== undefined) {
            if (targets.has(to)) {
                plan.blocked.push(`Two skills would move to ${to}.`);
            }

            targets.add(to);
            plan.moves.push({ from: id, to });
        }
    }

    return routers;
}

/** Folders the moves leave empty, which Apply removes: the source folders' parents that hold nothing else. */
function prunedFolders(root: string, moves: readonly Move[]): Set<string> {
    const gone = new Set<string>();
    const emptied = (dir: string) =>
        !moves.some(({ to }) => inside(to, dir)) &&
        readdirSync(join(root, dir)).every((name) => {
            const path = `${dir}/${name}`;

            return gone.has(path) || moves.some(({ from }) => from === path);
        });
    const deepestFirst = [...moves].sort(
        (left, right) => right.from.split("/").length - left.from.split("/").length,
    );

    for (const { from } of deepestFirst) {
        for (
            let dir = posix.dirname(from);
            dir !== "." && !gone.has(dir);
            dir = posix.dirname(dir)
        ) {
            if (!emptied(dir)) {
                break;
            }

            gone.add(dir);
        }
    }

    return gone;
}

/** Why `path` is not edited: not valid UTF-8, or not tracked by git (only tracked files can be put back). */
function uneditable(path: string, exact: boolean, tracked: ReadonlySet<string> | undefined) {
    if (!exact) {
        return `${path}: not valid UTF-8; not changed.`;
    }

    return tracked === undefined || tracked.has(path)
        ? undefined
        : `${path}: git does not track it; not changed.`;
}

/** The edited files: links the moves affect, then router marks, each with its bytes before and after. */
function planEdits(
    root: string,
    found: Scan,
    routers: readonly string[],
    plan: Plan,
    index: Inventory,
): void {
    const project = projector(plan.moves);
    const gone = prunedFolders(root, plan.moves);
    const texts = new Map<string, string>();

    for (const path of found.markdown) {
        const read = readText(join(root, path));

        if (read === undefined) {
            continue;
        }

        const rewritten = rewriteLinks(read.text, {
            file: path,
            newFile: project(path),
            project,
            exists: (each) => lstatOf(join(root, each)) !== undefined,
            gone: (each) => gone.has(each),
        });

        plan.warnings.push(
            ...rewritten.warnings,
            ...bareText(path, read.text, rewritten.spans, plan.moves),
        );

        if (rewritten.text !== read.text) {
            const refused = uneditable(path, read.exact, index.tracked);

            if (refused === undefined) {
                texts.set(path, rewritten.text);
            } else {
                plan.warnings.push(refused);
            }
        }
    }

    for (const id of routers) {
        const path = `${id}/SKILL.md`;
        const read = readText(join(root, path));
        const refused =
            read === undefined ? "not a text file" : uneditable(path, read.exact, index.tracked);
        const marked =
            refused === undefined ? markRouter(texts.get(path) ?? read!.text) : { skip: refused };

        if ("skip" in marked) {
            plan.skips.push(`${id}: router mark skipped: ${marked.skip}.`);
        } else {
            texts.set(path, marked.text);
        }
    }

    for (const [path, text] of texts) {
        const before = readFileSync(join(root, path));
        const after = Buffer.from(text);

        if (!before.equals(after)) {
            plan.edits.push({ path, final: project(path), before, after });
        }
    }
}

/** Whether the relative link at `path`, moved to `project(path)`, would no longer lead where it leads now. */
function brokenByMove(root: string, path: string, project: (path: string) => string): boolean {
    const text = readlinkSync(join(root, path));

    if (posix.isAbsolute(text)) {
        return false;
    }

    const now = posix.normalize(posix.join(posix.dirname(path), text));

    return posix.normalize(posix.join(posix.dirname(project(path)), text)) !== project(now);
}

/** What the moves leave pointing at old paths, which Organize does not change. */
function planWarnings(root: OrganizeRoot, found: Scan, sources: SkillSources, plan: Plan): void {
    if (plan.moves.length === 0) {
        return;
    }

    for (const path of found.others) {
        const read = readText(join(root.dir, path));

        plan.warnings.push(
            ...(read === undefined ? [] : bareText(path, read.text, [], plan.moves)),
        );
    }

    const project = projector(plan.moves);

    for (const { path, target: real } of found.symlinks) {
        if (
            real !== undefined &&
            plan.moves.some(({ from }) => inside(real, join(root.dir, from)))
        ) {
            plan.warnings.push(`The link ${path} points into a moved folder.`);
        } else if (project(path) !== path && brokenByMove(root.dir, path, project)) {
            plan.warnings.push(`The link ${path} moves, and its relative target would not follow.`);
        }
    }

    // Measured from the Computer skill folder the root is in; none for a root the Computer cannot see.
    const place = root.computer;

    for (const { to } of plan.moves) {
        const depth =
            place === undefined ? 0 : posix.relative(place.base, posix.join(place.dir, to));

        if (depth !== 0 && depth.split("/").length > COMPUTER_DEPTH) {
            plan.warnings.push(`${to} is deeper than the Computer looks for skills.`);
        }
    }

    plan.warnings.push(
        ...settingsWarnings(sources, root.dir, plan.moves),
        "Links from outside this root (other harnesses' skill links, COLLECTION.json records) are not updated.",
    );
}

/** The exact write set for `draft` on `root`: what Preview shows and Apply writes. Writes nothing. */
export async function buildWriteSet(
    root: OrganizeRoot,
    draft: Draft,
    sources: SkillSources,
    record: ApplyRecord | undefined,
): Promise<WriteSet> {
    const index = await inventoryOf(root);
    const found = scan(root.dir, index.gitlinks);
    const plan: Plan = { moves: [], edits: [], skips: [], warnings: [], blocked: [] };
    const routers = planMoves(root.dir, draft, found, plan);

    planEdits(root.dir, found, routers, plan, index);
    planWarnings(root, found, sources, plan);

    return assemble(root, index, plan, record);
}

// -------------------------------------------------------------------------------------------- apply and rollback

function removeEmptyFolders(root: string, path: string): void {
    for (let dir = path; dir !== "." && dir !== ""; dir = posix.dirname(dir)) {
        try {
            rmdirSync(join(root, dir));
        } catch {
            return;
        }
    }
}

/** The moves, then each edited file through a new temporary file, refusing a file that changed since the write set. */
function writeFiles(set: WriteSet): void {
    const root = set.root.dir;

    for (const { from, to } of set.moves) {
        mkdirSync(join(root, posix.dirname(to)), { recursive: true });
        renameSync(join(root, from), join(root, to));
        removeEmptyFolders(root, posix.dirname(from));
    }

    for (const edit of set.edits) {
        const file = join(root, edit.final);

        if (!readFileSync(file).equals(edit.before)) {
            throw new Error(`${edit.path} changed after the preview`);
        }

        writeExclusive(file, edit.after, lstatSync(file).mode & 0o777);
    }
}

/** Put the paths of `changes` back as they are in `head`, in the index and the work tree. */
async function rollback(
    { repo, root }: { repo: string; root: string },
    head: string,
    changes: [string, string][],
): Promise<void> {
    const all = changes.map(([, path]) => path);
    const kept = changes.filter(([status]) => status !== "A").map(([, path]) => path);
    const added = changes.filter(([status]) => status === "A").map(([, path]) => path);

    await gitText(repo, ["reset", "-q", head, ...FROM_STDIN], literal(all));

    if (kept.length > 0) {
        await gitText(
            repo,
            ["restore", `--source=${head}`, "--worktree", ...FROM_STDIN],
            literal(kept),
        );
    }

    for (const path of added) {
        try {
            unlinkSync(join(repo, path));
        } catch {
            // Not written yet.
        }

        removeEmptyFolders(
            root,
            posix.dirname(relative(root, join(repo, path)).split(sep).join("/")),
        );
    }
}

const quoted = (paths: readonly string[]) =>
    paths.map((path) => `':(literal)${path.replaceAll("'", "'\\''")}'`).join(" ");

/** What the owner can check and run by hand, in the repository, for exactly the recorded paths. */
function recoveryText(record: ApplyRecord, head: string | undefined): string {
    const { repo, headBefore, changes } = record;
    const paths = (wanted: (status: string) => boolean) =>
        quoted(changes.filter(([status]) => wanted(status)).map(([, path]) => path));

    if (head !== headBefore) {
        return `In ${repo}, HEAD has advanced from ${headBefore} to ${head ?? "nothing"}. Organize counts it as done only when HEAD is one commit on ${headBefore} holding exactly the recorded changes, and as put back only when HEAD is ${headBefore} again with those paths clean (git diff ${headBefore} -- ${paths(() => true)}). Until then Apply stays blocked; Organize checks again each time it lists the roots.`;
    }

    return [
        `In ${repo}, HEAD is unchanged (${headBefore}). To put the recorded paths back:`,
        `git reset -q ${headBefore} -- ${paths(() => true)}`,
        `git restore --source=${headBefore} --worktree -- ${paths((status) => status !== "A")}`,
        `then delete only these added files: ${paths((status) => status === "A") || "none"}.`,
        "Organize checks again each time it lists the roots.",
    ].join("\n");
}

/** What became of an Apply or Undo whose outcome was not recorded: done, rolled back, or for the owner to check. */
async function settle(record: ApplyRecord): Promise<ApplyRecord> {
    const head = await headOf(record.repo);

    if (head !== undefined && head !== record.headBefore) {
        const parent = await git(record.repo, ["rev-parse", "--verify", "-q", `${head}^`]);
        const diff = await git(record.repo, [
            "diff-tree",
            "-r",
            "-z",
            "--no-commit-id",
            "--name-status",
            "--no-renames",
            head,
        ]);

        if (
            parent.stdout.toString("utf8").trim() === record.headBefore &&
            sameChanges(nameStatus(diff.stdout.toString("utf8")), record.changes)
        ) {
            return { ...record, status: "done", sha: head, recovery: undefined };
        }
    } else if (head === record.headBefore) {
        const paths = record.changes.map(([, path]) => path);
        const status = await git(record.repo, [
            "status",
            "--porcelain",
            "-z",
            "--untracked-files=all",
            "--",
            ...paths.map((path) => `:(literal)${path}`),
        ]);

        if (status.code === 0 && status.stdout.length === 0) {
            return { ...record, status: "rolled-back", recovery: undefined };
        }
    }

    return { ...record, status: "unresolved", recovery: recoveryText(record, head) };
}

/** Write, stage, check and commit `set` as one commit; on a failure before the commit, put everything back. */
/** The record to keep for `settled`: the finished one it replaced when it is proven rolled back. */
function outcome(settled: ApplyRecord): ApplyRecord {
    if (settled.status === "rolled-back" && settled.previous !== undefined) {
        return settled.previous;
    }

    return settled.status === "done" ? { ...settled, previous: undefined } : settled;
}

async function execute(
    set: WriteSet,
    kind: ApplyRecord["kind"],
    last: ApplyRecord | undefined,
    save: (record: ApplyRecord) => void,
): Promise<ApplyRecord> {
    const repo = set.root.repo!;
    const headBefore = set.headBefore!;
    const record: ApplyRecord = {
        kind,
        status: "applying",
        rootId: set.root.id,
        root: set.root.dir,
        repo,
        headBefore,
        fingerprint: set.fingerprint,
        moves: set.moves,
        edited: set.edits.map(({ final }) => final),
        changes: set.changes,
        previous: last?.status === "done" ? { ...last, previous: undefined } : undefined,
    };
    const paths = set.changes.map(([, path]) => path);

    save(record);

    try {
        writeFiles(set);
        await gitText(repo, ["add", "-A", ...FROM_STDIN], literal(paths));
        const staged = nameStatus(
            await gitText(repo, [
                "diff",
                "--cached",
                "--name-status",
                "--no-renames",
                "-z",
                headBefore,
            ]),
        ).filter(([, path]) => paths.includes(path));

        if (!sameChanges(staged, set.changes)) {
            throw new Error("the staged changes are not the previewed ones");
        }

        const commit = await git(
            repo,
            ["commit", "-q", "-m", COMMIT_MESSAGE, ...FROM_STDIN],
            literal(paths),
            300_000,
        );

        if (commit.code !== 0 && (await headOf(repo)) === headBefore) {
            throw new Error(`the commit failed: ${commit.stderr.trim().split("\n")[0] ?? ""}`);
        }
    } catch (error) {
        try {
            await rollback(record, headBefore, set.changes);
        } catch {
            const unresolved = await settle(record);

            save(outcome(unresolved));

            return unresolved;
        }

        const rolled = await settle(record);

        save(outcome(rolled));

        throw new OrganizeError(
            409,
            `${kind === "apply" ? "Apply" : "Undo"} stopped (${(error as Error).message}); ${rolled.status === "rolled-back" ? "everything was put back" : "check the record"}.`,
        );
    }

    const settled = await settle(record);

    save(outcome(settled));

    return settled;
}

/** The write set that puts back the last Apply's paths as they were before it. Refused when any of them changed since. */
async function undoWriteSet(root: OrganizeRoot, record: ApplyRecord): Promise<WriteSet> {
    const repo = root.repo!;
    const sha = record.sha!;
    const paths = new Set(record.changes.map(([, path]) => path));
    const since = [
        await gitText(repo, ["diff", "--name-only", "--no-renames", "-z", sha]),
        await gitText(repo, ["diff", "--cached", "--name-only", "--no-renames", "-z", sha]),
    ].flatMap(nulList);
    const changed = [...new Set(since.filter((path) => paths.has(path)))];
    const moves = record.moves.map(({ from, to }) => ({ from: to, to: from }));
    const back = projector(moves);
    const prefix = prefixOf(repo, root.dir);
    const edits: Edit[] = [];

    for (const path of record.edited) {
        const final = back(path);
        const before = await git(repo, [
            "show",
            `${sha}:${prefix === "" ? path : `${prefix}/${path}`}`,
        ]);
        const after = await git(repo, [
            "show",
            `${record.headBefore}:${prefix === "" ? final : `${prefix}/${final}`}`,
        ]);

        if (before.code !== 0 || after.code !== 0) {
            throw new OrganizeError(409, `${path} cannot be read from git; use git revert ${sha}.`);
        }

        edits.push({ path, final, before: before.stdout, after: after.stdout });
    }

    const blocked =
        changed.length === 0
            ? []
            : [
                  `These paths changed after the Apply: ${changed.slice(0, 5).join(", ")}. Use git revert ${sha} by hand.`,
              ];
    const inventory = await inventoryOf(root);
    const taken = new Set(scan(root.dir, inventory.gitlinks).skills.map(({ id }) => id));

    // The folders the skills go back to, checked as Apply checks its own, before the intent.
    for (const { to } of moves) {
        const folder = posix.dirname(to);
        const refusal = folder === "." ? undefined : prefixRefusal(root.dir, folder, taken);

        if (refusal !== undefined) {
            blocked.push(`${refusal} Use git revert ${sha} by hand.`);
        }
    }

    return assemble(root, inventory, { moves, edits, skips: [], warnings: [], blocked }, undefined);
}

// ---------------------------------------------------------------------------------------------------- organizer

/** Apply, Undo and every state write run one at a time; module scope, so an edited extension shares it. */
let queue: Promise<unknown> = Promise.resolve();

function serial<T>(task: () => Promise<T> | T): Promise<T> {
    const run = queue.then(task, task);

    queue = run.catch(() => undefined);

    return run;
}

export type OrganizeDeps = {
    dataDir: string;
    sources: () => SkillSources;
    /** The owner's extra skill folders and the Computer's binds. */
    folders: () => FolderSources | Promise<FolderSources>;
    /** Nadi's Host catalogue with the effective Pi settings: each skill's name and file. */
    catalogue: () => readonly { name: string; filePath: string }[];
    classify: (request: ClassifyRequest, signal?: AbortSignal) => Promise<ClassifyResult>;
};

export type CategoryRow = SkillCategory & { existing: boolean; saved: boolean };

/**
 * A root's categories: every folder that directly holds a skill (its full path), then the saved ones, or Hermes'
 * when none are saved. The classifier gets the first 39 and `other`, existing folders first.
 */
function categoryList(
    found: Scan,
    saved: readonly SkillCategory[] | undefined,
    eligible: (id: string) => boolean,
): CategoryRow[] {
    const descriptions = new Map(saved?.map(({ id, description }) => [id, description]));
    const existing = [
        ...new Set(
            found.skills
                .filter(({ id, linked }) => linked !== true && id.includes("/"))
                .map(({ id }) => posix.dirname(id))
                .filter(eligible),
        ),
    ].sort();
    const rows = existing.map((id) => ({
        id,
        description: descriptions.get(id) ?? `Skills now in the ${id} folder.`,
        existing: true,
        saved: descriptions.has(id),
    }));
    const others =
        saved ??
        Object.entries(HERMES_CATEGORIES)
            .filter(([id]) => id !== OTHER)
            .map(([id, description]) => ({ id, description }));

    // Folders too deep or not a valid path stay where they are: never offered as a destination.
    for (const { id, description } of others) {
        if (!existing.includes(id) && eligible(id)) {
            rows.push({ id, description, existing: false, saved: saved !== undefined });
        }
    }

    return rows;
}

/** Where a classify row would put its skill: where it is (`kept`), or up its own branch (`up`, never a default). */
function placeOf(id: string, category: string | undefined): { kept?: true; up?: true } {
    const folder = id.includes("/") ? posix.dirname(id) : "";

    if (category === undefined || category === OTHER) {
        return {};
    }

    if (category === folder) {
        return { kept: true };
    }

    return folder.startsWith(`${category}/`) ? { up: true } : {};
}

function catalogueFiles(deps: OrganizeDeps): Map<string, string> {
    const files = new Map<string, string>();

    for (const { name, filePath } of deps.catalogue()) {
        files.set(tryRealpath(filePath) ?? filePath, name);
    }

    return files;
}

/** Organize skills for one Nadi instance: its roots, categories, classify, preview, Apply, Undo and recovery. */
export class SkillOrganizer {
    readonly #deps: OrganizeDeps;

    constructor(deps: OrganizeDeps) {
        this.#deps = deps;
    }

    #state(): OrganizeState {
        return readOrganizeState(this.#deps.dataDir);
    }

    #save(record: ApplyRecord): void {
        writeOrganizeState(this.#deps.dataDir, { ...this.#state(), lastApply: record });
    }

    /**
     * The root of an earlier Apply: from the list, or rebuilt from the record's own path when the list no longer has
     * it (a folder removed from the owner's list), as long as it is still the same git root.
     */
    async #recordRoot(record: ApplyRecord): Promise<OrganizeRoot> {
        const listed = (await this.#roots()).find((each) => each.id === record.rootId);
        const root =
            listed ??
            (await rootFor(
                record.root,
                { source: "repo" },
                realpathSync(this.#deps.sources().home),
                await this.#deps.folders(),
            ));

        if (
            root?.id !== record.rootId ||
            root.kind !== "git" ||
            root.repo !== record.repo ||
            tryRealpath(record.root) !== record.root
        ) {
            throw new OrganizeError(404, "The organized root is gone: use git revert by hand.");
        }

        return root;
    }

    async #roots(): Promise<OrganizeRoot[]> {
        return listRoots(this.#deps.sources(), await this.#deps.folders());
    }

    async #root(id: unknown): Promise<OrganizeRoot> {
        const found = (await this.#roots()).find((each) => each.id === id);

        if (found === undefined) {
            throw new OrganizeError(404, "No such skills root: list the roots again.");
        }

        return found;
    }

    /**
     * The last record, after settling one an earlier process left `applying` or the owner was asked to fix by hand.
     * Call it inside the queue.
     */
    async #lastApply(): Promise<ApplyRecord | undefined> {
        const record = this.#state().lastApply;

        if (record?.status !== "applying" && record?.status !== "unresolved") {
            return record;
        }

        const kept = outcome(await settle(record));

        this.#save(kept);

        return kept;
    }

    async roots() {
        return {
            roots: await this.#roots(),
            lastApply: await serial(() => this.#lastApply()),
        };
    }

    async categories(rootId: unknown) {
        const saved = this.#state().categories;
        const root = await this.#root(rootId);
        const { gitlinks } = await inventoryOf(root);
        const { categories, depth, id } = CATEGORY_LIMITS;

        return {
            categories: categoryList(scan(root.dir, gitlinks), saved, eligibleIn(root.dir)),
            saved: saved !== undefined,
            limits: { depth, segment: id, saved: categories },
        };
    }

    /** Saves the owner's categories; with a root, a path under a folder already there is checked on its new parts only. */
    async saveCategories(value: unknown, rootId?: unknown) {
        const dir = rootId === undefined ? undefined : (await this.#root(rootId)).dir;
        const existing =
            dir === undefined ? undefined : (path: string) => isFolder(join(dir, path));
        let categories: SkillCategory[];

        try {
            categories = parseCategories(value, existing);
        } catch (error) {
            throw new OrganizeError(400, (error as Error).message);
        }

        return serial(() => {
            writeOrganizeState(this.#deps.dataDir, { ...this.#state(), categories });

            return { categories };
        });
    }

    async classify(rootId: unknown, only: readonly string[] | undefined, signal: AbortSignal) {
        const root = await this.#root(rootId);
        const found = scan(root.dir, (await inventoryOf(root)).gitlinks);
        const categories = categoryList(found, this.#state().categories, eligibleIn(root.dir));
        const criteria = Object.fromEntries(
            categories
                .slice(0, CATEGORY_LIMITS.categories - 1)
                .map(({ id, description }) => [id, description]),
        );
        const descriptions = new Map(found.skills.map(({ id, description }) => [id, description]));
        const skills = found.skills.filter(
            ({ id, linked }) => linked !== true && (only === undefined || only.includes(id)),
        );
        const { rows, model } = await sortSkills(
            this.#deps.classify,
            skills.map(({ id, description }) => ({
                skill: id,
                folder: id.includes("/") ? posix.dirname(id) : "",
                description,
            })),
            { ...criteria, [OTHER]: HERMES_CATEGORIES[OTHER]! },
            { router: true, signal },
        );

        // A pick up the skill's own branch is flagged for a look, never a default move.
        return {
            model,
            rows: rows.map((row) => {
                const place = placeOf(row.skill, row.category);

                return {
                    ...row,
                    description: descriptions.get(row.skill) ?? "",
                    ...place,
                    ...(place.up === true ? { flag: "up" } : {}),
                    ...(row.router === undefined
                        ? {}
                        : { routerSuggested: row.router >= ROUTER_SURE }),
                };
            }),
            links: found.skills.filter(({ linked }) => linked === true).map(({ id }) => id),
        };
    }

    async preview(rootId: unknown, draft: Draft) {
        const root = await this.#root(rootId);

        return view(
            await buildWriteSet(root, draft, this.#deps.sources(), this.#state().lastApply),
        );
    }

    apply(rootId: unknown, draft: Draft, fingerprint: unknown) {
        return serial(async () => {
            const root = await this.#root(rootId);
            const set = await buildWriteSet(
                root,
                draft,
                this.#deps.sources(),
                await this.#lastApply(),
            );

            if (set.fingerprint !== fingerprint) {
                throw new OrganizeError(
                    409,
                    "The plan changed since the preview: preview it again.",
                );
            }

            if (set.blocked.length > 0) {
                throw new OrganizeError(409, set.blocked.join(" "));
            }

            if (set.moves.length === 0 && set.edits.length === 0) {
                throw new OrganizeError(400, "Nothing to apply.");
            }

            const before = catalogueFiles(this.#deps);
            const record = await execute(set, "apply", this.#state().lastApply, (each) =>
                this.#save(each),
            );

            return {
                record,
                vanished: vanished(root, set.moves, before, catalogueFiles(this.#deps)),
                warnings: set.warnings,
                skips: set.skips,
            };
        });
    }

    undo() {
        return serial(async () => {
            const record = await this.#lastApply();

            if (record?.kind !== "apply" || record.status !== "done" || record.sha === undefined) {
                throw new OrganizeError(409, "There is no finished Apply to undo.");
            }

            const set = await undoWriteSet(await this.#recordRoot(record), record);
            const mirror = record.changes.map(([status, path]): [string, string] => [
                status === "A" ? "D" : status === "D" ? "A" : status,
                path,
            ]);

            if (!sameChanges(set.changes, mirror)) {
                set.blocked.push(
                    `Files were added to or removed from the moved folders after the Apply. Use git revert ${record.sha} by hand.`,
                );
            }

            if (set.blocked.length > 0) {
                throw new OrganizeError(409, set.blocked.join(" "));
            }

            return { record: await execute(set, "undo", record, (each) => this.#save(each)) };
        });
    }
}

/** Moved skills that were in Nadi's Host catalogue before Apply and are not at their new place after it. */
function vanished(
    root: OrganizeRoot,
    moves: readonly Move[],
    before: ReadonlyMap<string, string>,
    after: ReadonlyMap<string, string>,
): string[] {
    return moves.flatMap(({ from, to }) => {
        const name = before.get(join(root.dir, from, "SKILL.md"));

        return name !== undefined && !after.has(join(root.dir, to, "SKILL.md")) ? [name] : [];
    });
}

/** A short line diff: the changed middle of each edited file. */
function lineDiff(before: string, after: string): string {
    const old = before.split("\n");
    const next = after.split("\n");
    let start = 0;

    while (start < old.length && start < next.length && old[start] === next[start]) {
        start += 1;
    }

    let end = 0;

    while (
        end < old.length - start &&
        end < next.length - start &&
        old[old.length - 1 - end] === next[next.length - 1 - end]
    ) {
        end += 1;
    }

    const removed = old.slice(start, old.length - end).map((line) => `-${line}`);
    const added = next.slice(start, next.length - end).map((line) => `+${line}`);

    return [`@@ line ${start + 1}`, ...removed, ...added].join("\n");
}

function view(set: WriteSet) {
    return {
        rootId: set.root.id,
        kind: set.root.kind,
        fingerprint: set.fingerprint,
        moves: set.moves,
        edits: set.edits.map(({ path, final, before, after }) => ({
            path,
            final,
            diff: lineDiff(before.toString("utf8"), after.toString("utf8")),
        })),
        skips: set.skips,
        warnings: set.warnings,
        blocked: set.blocked,
    };
}
