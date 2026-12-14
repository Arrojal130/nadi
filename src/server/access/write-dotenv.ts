import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
    closeSync,
    constants,
    fchmodSync,
    fstatSync,
    fsyncSync,
    lstatSync,
    openSync,
    readSync,
    realpathSync,
    renameSync,
    rmSync,
    writeFileSync,
    type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseEnv } from "node:util";
import { hostRealpath } from "../runtime/paths.ts";

const MAX_BYTES = 256 * 1024;
const TEMPLATE_SUFFIXES = new Set(["example", "sample", "template", "dist"]);
const QUOTES = new Set(["'", '"', "`"]);
const UNSAFE_SYNTAX = "The existing dotenv file has ambiguous syntax. Nothing was written.";

/** Fixed messages only: never forward native dotenv, Git or filesystem error text. */
export class DotenvError extends Error {}

function dotenvName(input: unknown): string {
    const name = input === undefined ? ".env" : input;

    if (
        typeof name !== "string" ||
        !/^\.env(?:\.[a-zA-Z0-9._-]{1,40})?$/.test(name) ||
        name.includes("..") ||
        (process.platform === "win32" && name.endsWith(".")) ||
        TEMPLATE_SUFFIXES.has(name.slice(name.lastIndexOf(".") + 1).toLowerCase())
    ) {
        throw new DotenvError(
            "Choose .env or .env.<suffix> in the workspace root, not a template.",
        );
    }

    return name;
}

type GitStatus = "ignored" | "unignored" | "not_git";

function gitAt(cwd: string, args: string[]) {
    // Do not probe a different index/worktree named by the server's inherited Git environment.
    const gitKey = process.platform === "win32" ? /^GIT_/i : /^GIT_/;
    const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !gitKey.test(key)),
    );
    const result = spawnSync("git", ["-c", "core.fsmonitor=false", ...args], {
        cwd,
        env: { ...env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 1_000,
        killSignal: "SIGKILL",
        maxBuffer: 8 * 1024,
    });

    if (result.error || result.signal) {
        throw new DotenvError("Could not check the workspace with Git. Nothing was written.");
    }

    return process.platform === "win32"
        ? {
              ...result,
              stdout: result.stdout.replaceAll("\r\n", "\n"),
              stderr: result.stderr.replaceAll("\r\n", "\n"),
          }
        : result;
}

function gitMarkerAtOrAbove(start: string): string | undefined {
    for (let folder = start; ; folder = dirname(folder)) {
        if (lstatSync(join(folder, ".git"), { throwIfNoEntry: false }) !== undefined) {
            return folder;
        }

        if (dirname(folder) === folder) {
            return undefined;
        }
    }
}

function checkEnclosingIndexes(root: string, target: string): void {
    for (let parent = dirname(root); parent !== root; parent = dirname(root)) {
        const enclosing = gitMarkerAtOrAbove(parent);

        if (enclosing === undefined) {
            return;
        }

        if (enclosingTracks(enclosing, relative(enclosing, target))) {
            throw new DotenvError(
                "The dotenv target is tracked by Git in an enclosing repository. Nothing was written.",
            );
        }

        root = enclosing;
    }
}

function caseInsensitiveIndexMatch(cwd: string, path: string, failure: string): boolean {
    // A differently cased path may be the same file on Windows or macOS, regardless of Git config.
    const pathspec = `:(icase,literal)${path.split(sep).join("/")}`;
    const tracked = gitAt(cwd, ["ls-files", "-z", "--", pathspec]);

    if (tracked.status !== 0 || tracked.stderr !== "") {
        throw new DotenvError(failure);
    }

    return tracked.stdout !== "";
}

function enclosingTracks(cwd: string, path: string) {
    const failure = "Could not verify an enclosing Git index. Nothing was written.";

    if (process.platform === "win32" || process.platform === "darwin") {
        return caseInsensitiveIndexMatch(cwd, path, failure);
    }

    const tracked = gitAt(cwd, ["--literal-pathspecs", "ls-files", "-z", "--", path]);

    if (tracked.status !== 0 || tracked.stderr !== "") {
        throw new DotenvError(failure);
    }

    return tracked.stdout.split("\0").includes(path);
}

const NOT_REPO =
    /^fatal: not a git repository \((?:or any of the parent directories\): \.git|or any parent up to mount point [^\n]+\))\n/;

function worktreeRoot(output: string) {
    if (process.platform !== "win32") {
        return /^true\n(\/[\s\S]*)\n$/.exec(output)?.[1];
    }

    const root = /^true\n(.+)\n$/.exec(output)?.[1];

    return root !== undefined && isAbsolute(root) ? hostRealpath(resolve(root)) : undefined;
}

function gitStatus(cwd: string, workspace: string, name: string): GitStatus {
    const repo = gitAt(cwd, ["rev-parse", "--is-inside-work-tree", "--show-toplevel"]);

    if (
        repo.status === 128 &&
        NOT_REPO.test(repo.stderr) &&
        gitMarkerAtOrAbove(workspace) === undefined
    ) {
        return "not_git";
    }

    const root = worktreeRoot(repo.stdout);

    if (repo.status !== 0 || root === undefined || repo.stderr !== "") {
        throw new DotenvError("Could not verify the Git worktree. Nothing was written.");
    }

    if (indexTracks(cwd, name)) {
        throw new DotenvError("The dotenv target is tracked by Git. Nothing was written.");
    }

    checkEnclosingIndexes(root, join(workspace, name));
    const ignore = gitAt(cwd, ["check-ignore", "-q", "--", name]);

    if (ignore.stderr !== "" || (ignore.status !== 0 && ignore.status !== 1)) {
        throw new DotenvError("Could not check Git ignore rules. Nothing was written.");
    }

    return ignore.status === 0 ? "ignored" : "unignored";
}

function indexTracks(cwd: string, name: string) {
    const failure = "Could not verify the Git index. Nothing was written.";

    if (process.platform === "win32" || process.platform === "darwin") {
        return caseInsensitiveIndexMatch(cwd, name, failure);
    }

    const tracked = gitAt(cwd, ["ls-files", "--error-unmatch", "--", name]);

    if (tracked.status === 0) {
        return true;
    }

    if (
        tracked.status !== 1 ||
        tracked.stderr !==
            `error: pathspec '${name}' did not match any file(s) known to git\nDid you forget to 'git add'?\n`
    ) {
        throw new DotenvError(failure);
    }

    return false;
}

function readTarget(path: string, expected: Stats | undefined): string {
    if (expected === undefined) {
        return "";
    }

    if (!expected.isFile()) {
        throw new DotenvError("The dotenv target must be a regular file, not a symlink.");
    }

    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

    try {
        const stat = fstatSync(fd);

        if (!stat.isFile() || !sameFile(expected, stat)) {
            throw new DotenvError("The dotenv target changed. Nothing was written.");
        }

        if (stat.size > MAX_BYTES) {
            throw new DotenvError("The existing dotenv file is larger than 256 KiB.");
        }

        const bytes = Buffer.alloc(MAX_BYTES + 1);
        let size = 0;

        while (size < bytes.length) {
            const count = readSync(fd, bytes, size, bytes.length - size, null);

            if (count === 0) {
                // Keep a UTF-8 BOM, if there is one, and refuse rather than corrupt non-UTF-8 bytes.
                return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
                    bytes.subarray(0, size),
                );
            }

            size += count;
        }

        throw new DotenvError("The existing dotenv file is larger than 256 KiB.");
    } finally {
        closeSync(fd);
    }
}

function sameFile(before: Stats | undefined, after: Stats | undefined): boolean {
    return before === undefined || after === undefined
        ? before === after
        : before.dev === after.dev &&
              before.ino === after.ino &&
              before.size === after.size &&
              before.mtimeMs === after.mtimeMs &&
              before.ctimeMs === after.ctimeMs;
}

/** Use only the shared literal syntax of Node and dotenv, not shell escapes or expansion. */
function literal(name: string, value: string): string {
    const candidates = [...QUOTES]
        .filter(
            (quote) =>
                !value.includes(quote) &&
                !value.endsWith("\\") &&
                (quote !== '"' || !/\\[nr]/.test(value)),
        )
        .map((quote) => `${quote}${value}${quote}`);

    if (
        !QUOTES.has(value[0] ?? "") &&
        !value.includes("#") &&
        !value.endsWith("\\") &&
        value.trim() === value
    ) {
        candidates.push(value);
    }

    for (const candidate of candidates) {
        if (parseEnv(`${name}=${candidate}\n`)[name] === value) {
            return candidate;
        }
    }

    throw new DotenvError(
        "A requested secret cannot be represented literally in dotenv syntax. Nothing was written.",
    );
}

const ASSIGNMENT = /^([ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*)([\s\S]*)$/;
const bodyOf = (line: string) => line.replace(/\r?\n$/, "");

/** How far an existing assignment extends, and any same-line spaces/comment after its value. */
function valueEnd(lines: string[], start: number, value: string) {
    const quote = value[0] ?? "";

    if (!QUOTES.has(quote)) {
        const [raw = ""] = value.split("#", 1);
        const end = raw.trimEnd().length;

        if (raw.slice(0, end).endsWith("\\")) {
            throw new DotenvError(UNSAFE_SYNTAX);
        }

        return { last: start, suffix: value.slice(end) };
    }

    for (let i = start; i < lines.length; i++) {
        const body = i === start ? value.slice(1) : bodyOf(lines[i]!);
        const closing = body.indexOf(quote);

        if (closing !== -1) {
            const suffix = body.slice(closing + 1);

            if (body[closing - 1] === "\\" || !/^[ \t]*(?:#[\s\S]*)?$/.test(suffix)) {
                throw new DotenvError(UNSAFE_SYNTAX);
            }

            return { last: i, suffix };
        }
    }

    throw new DotenvError(UNSAFE_SYNTAX);
}

function replaceAssignments(lines: string[], values: Record<string, string>) {
    const pending = new Map(Object.entries(values));

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const body = bodyOf(line);

        if (/^[ \t]*(?:#[\s\S]*)?$/.test(body)) {
            continue;
        }

        const assignment = ASSIGNMENT.exec(body);

        if (assignment === null) {
            throw new DotenvError(UNSAFE_SYNTAX);
        }

        const prefix = assignment[1]!;
        const name = assignment[2]!;
        const { last, suffix } = valueEnd(lines, i, assignment[3]!);

        // Preserve unrelated multiline assignments verbatim; refuse duplicate, ambiguous or multiline target syntax.
        if (Object.hasOwn(values, name)) {
            if (last !== i || !pending.delete(name)) {
                throw new DotenvError(
                    "A requested dotenv key has duplicate or multiline assignments. Nothing was written.",
                );
            }

            lines[i] =
                `${prefix}${literal(name, values[name]!)}${suffix}${line.slice(body.length)}`;
        }

        i = last;
    }

    return pending;
}

function upsert(text: string, values: Record<string, string>): string {
    if (/\0|\r(?!\n)/.test(text)) {
        throw new DotenvError(UNSAFE_SYNTAX);
    }

    const bom = text.startsWith("\ufeff") ? "\ufeff" : "";
    const lines = text.slice(bom.length).match(/[^\n]*\n|[^\n]+$/g) ?? [];
    const pending = replaceAssignments(lines, values);
    const newline = /\r?\n/.exec(text)?.[0] ?? "\n";
    let next = bom + lines.join("");

    if (pending.size > 0) {
        if (next.length > bom.length && !next.endsWith("\n")) {
            next += newline;
        }

        for (const [name, value] of pending) {
            next += `${name}=${literal(name, value)}${newline}`;
        }
    }

    if (Buffer.byteLength(next) > MAX_BYTES) {
        throw new DotenvError("The updated dotenv file would exceed 256 KiB. Nothing was written.");
    }

    // Verify the whole file, not just the new lines: syntax around them must not change their interpretation.
    const parsed = parseEnv(next);

    if (
        Object.entries(values).some(
            ([name, value]) => parsed[name] !== value || !value.isWellFormed(),
        )
    ) {
        throw new DotenvError(
            "The dotenv file would not preserve a requested value. Nothing was written.",
        );
    }

    return next;
}

function writeStage(fd: number, text: string) {
    if (process.platform !== "win32") {
        fchmodSync(fd, 0o600);
    }

    writeFileSync(fd, text);
    fsyncSync(fd);
}

function syncDirectory(dir: number) {
    try {
        fsyncSync(dir);
    } catch {
        throw new DotenvError(
            "uncertain: the dotenv file was replaced, but its directory could not be synced.",
        );
    }
}

function publish(
    directory: string,
    target: string,
    before: Stats | undefined,
    text: string,
    checkWorkspace: () => void,
) {
    const temp = join(directory, `.env.${randomBytes(12).toString("hex")}.tmp`);
    const portable = process.platform === "win32" || process.platform === "darwin";
    let cleanup = false;

    try {
        if (portable) {
            checkWorkspace();
        }

        const fd = openSync(
            temp,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
            0o600,
        );

        cleanup = true;

        try {
            if (portable) {
                checkWorkspace();
            }

            writeStage(fd, text);
        } finally {
            closeSync(fd);
        }

        checkWorkspace();

        if (!sameFile(before, lstatSync(target, { throwIfNoEntry: false }))) {
            throw new DotenvError("The workspace or dotenv target changed. Nothing was written.");
        }

        renameSync(temp, target);
        cleanup = false;
    } finally {
        if (cleanup) {
            rmSync(temp, { force: true });
        }
    }
}

function updateDotenv(
    directory: string,
    workspace: string,
    name: string,
    values: Record<string, string>,
    checkWorkspace: () => void,
) {
    checkWorkspace();
    const git = gitStatus(directory, workspace, name);

    if (directory === workspace) {
        checkWorkspace();
    }

    const target = join(directory, name);
    const before = lstatSync(target, { throwIfNoEntry: false });
    const text = upsert(readTarget(target, before), values);

    publish(directory, target, before, text, checkWorkspace);

    return { path: name, git };
}

function portableWorkspaceCheck(workspace: string) {
    const before = lstatSync(workspace);

    return () => {
        const current = lstatSync(workspace);

        if (
            !current.isDirectory() ||
            before.ino !== current.ino ||
            before.dev !== current.dev ||
            realpathSync.native(workspace) !== workspace
        ) {
            throw new DotenvError("The workspace changed. Nothing was written.");
        }
    };
}

/** The caller already verified workspace identity and all vault grants. No await through the check and publish. */
export function writeDotenv(
    workspace: string,
    input: unknown,
    values: Record<string, string>,
): { path: string; git: GitStatus } {
    const name = dotenvName(input);

    if (process.platform === "win32" || process.platform === "darwin") {
        // No /proc dirfd path. The workspace must not be writable by untrusted local users.
        return updateDotenv(workspace, workspace, name, values, portableWorkspaceCheck(workspace));
    }

    if (process.platform !== "linux") {
        throw new DotenvError("Safe dotenv export needs Host directory descriptors on Linux.");
    }

    const dir = openSync(
        workspace,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );

    try {
        const directory = `/proc/${process.pid}/fd/${dir}`;
        const result = updateDotenv(directory, workspace, name, values, () => {
            if (realpathSync(directory) !== workspace) {
                throw new DotenvError("The workspace changed. Nothing was written.");
            }
        });

        syncDirectory(dir);

        return result;
    } finally {
        closeSync(dir);
    }
}
