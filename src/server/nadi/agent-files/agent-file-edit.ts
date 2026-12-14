/** Compare-and-replace of a bot's bound agent file. No file change is replayed. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    chmodSync,
    closeSync,
    constants,
    fstatSync,
    type Stats,
    lstatSync,
    mkdtempSync,
    openSync,
    readSync,
    realpathSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isAlias, isMap, isScalar, parseDocument } from "yaml";
import { HttpError } from "../../runtime/errors.ts";
import {
    agentFileMemoryInjection,
    agentFilePolicy,
    agentFileStatKey,
    agentFolderOverride,
    agentFrontmatter,
    agentMigrationSettings,
    isMovableNadiField,
    isNadiAgentField,
    isNadiLink,
    MAX_AGENT_FILE_BYTES,
} from "./agent-files.ts";
import type { ToolSelection } from "../tools/policy-types.ts";
import type { TemplateBinding } from "../tools/tool-templates.ts";

export type FilePatch = {
    name?: string;
    /** The top-level `description`: the bot's role. */
    description?: string;
    instructions?: string;
    model?: string | null;
    thinking?: string | null;
    skills?: string[] | null;
    excludeSkills?: string[] | null;
    preloadSkills?: string[] | null;
    tools?: string[] | null;
    toolGroups?: string[] | null;
    excludeTools?: string[] | null;
    mcp?: string[] | null;
    codemodeTools?: string[] | null;
    system?: ToolSelection["system"] | null;
    delegates?: ToolSelection["delegates"];
    nadiFolder?: string | null;
    /** `nadi.skillFolders`, the bot's extra skill folders; null masks them. */
    skillFolders?: string[] | null;
    memoryInjection?: boolean;
    /** `nadi.template`, the bot's tool template label; null masks it. */
    template?: string | null;
    templateMode?: TemplateBinding["templateMode"] | null;
    templateOverrides?: TemplateBinding["templateOverrides"] | null;
};

function withBoundAgentFile<T>(path: string, use: (fd: number, stat: Stats) => T): T {
    if (realpathSync(path) !== path) {
        throw new Error("The bound agent file must not be a link.");
    }

    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);

    try {
        const stat = fstatSync(fd);

        if (!stat.isFile() || stat.size > MAX_AGENT_FILE_BYTES) {
            throw new Error("The bound agent file must be a regular file of at most 32 KiB.");
        }

        return use(fd, stat);
    } finally {
        closeSync(fd);
    }
}

function agentFileSnapshot(fd: number, stat: Stats) {
    const buffer = Buffer.alloc(MAX_AGENT_FILE_BYTES + 1);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, size);
    const source = bytes.toString("utf8");

    if (size > MAX_AGENT_FILE_BYTES || !Buffer.from(source).equals(bytes)) {
        throw new Error("The bound agent file must be UTF-8 and at most 32 KiB.");
    }

    return {
        stat,
        file: { bytes, source, mode: stat.mode & 0o777, revision: agentFileRevision(bytes) },
    };
}

function readAgentFileSnapshot(path: string) {
    return withBoundAgentFile(path, agentFileSnapshot);
}

export function readAgentFileForEdit(path: string) {
    return readAgentFileSnapshot(path).file;
}

type MemorySetting = { memoryInjection: boolean; fileRevision: string };
const memorySettings = new Map<string, { signature: string; setting: MemorySetting }>();

/** Read only the Samskara preference; model and tool policy validity is unrelated. */
export function readAgentMemorySetting(path: string): MemorySetting | undefined {
    try {
        return withBoundAgentFile(path, (fd, stat) => {
            const signature = agentFileStatKey(stat);
            const cached = memorySettings.get(path);

            if (cached?.signature === signature) {
                return { ...cached.setting };
            }

            const {
                file: { source, revision: fileRevision },
            } = agentFileSnapshot(fd, stat);
            const { frontmatter } = agentFrontmatter(source);
            const setting = {
                memoryInjection: agentFileMemoryInjection(frontmatter) !== false,
                fileRevision,
            };

            memorySettings.set(path, { signature, setting });

            return { ...setting };
        });
    } catch {
        memorySettings.delete(path);

        return undefined;
    }
}

export function agentFileRevision(bytes: Buffer | string): string {
    return createHash("sha256").update(bytes).digest("hex");
}

function headerOf(source: string) {
    const match = /^(\uFEFF?---[^\S\r\n]*\r?\n)([\s\S]*?)(^---[^\S\r\n]*(?:\r?\n|$))/m.exec(source);

    if (match?.index !== 0) {
        return undefined;
    }

    return { whole: match[0], opening: match[1]!, header: match[2]!, closing: match[3]! };
}

type EditOptions = {
    preserveHeader?: boolean;
    guardPermissions?: boolean;
    namespaceNadi?: boolean;
    /** A template Save writes each `nadi.X` it carries, even when it equals the shared `X` (TG-2B F2). */
    explicit?: boolean;
    /** Detach materializes private policy without mutating shared @-linked fields. */
    maskToolLinks?: boolean;
};

/** A save keeps other top-level fields' bytes and writes app overrides under `nadi:`. */
export const NADI_SAVE = { preserveHeader: true, namespaceNadi: true } as const;

function updatedSource(source: string, patch: FilePatch, options?: EditOptions): string {
    const front = headerOf(source);
    const body =
        patch.instructions === undefined
            ? source.slice(front?.whole.length ?? 0)
            : `\n${patch.instructions.trim()}\n`;

    const { instructions: _instructions, ...fields } = patch;
    const changes = Object.entries(fields).filter(([, value]) => value !== undefined);

    if (changes.length === 0) {
        return (front?.whole ?? "") + body;
    }

    const opening = front?.opening ?? "---\n";
    const closing = front?.closing ?? "---\n";

    return opening + patchHeader(front?.header, changes, options) + closing + body;
}

type FieldChange = [string, FilePatch[keyof FilePatch]];

function clearsField([key, value]: FieldChange): boolean {
    return (
        value === null || (key === "preloadSkills" && Array.isArray(value) && value.length === 0)
    );
}

function patchHeader(source: string | undefined, changes: FieldChange[], options?: EditOptions) {
    const header = parseDocument(source?.trim() ? source : "{}");

    if (header.errors.length > 0) {
        throw new Error("The agent file has invalid frontmatter.");
    }

    const namespaced = header.has("nadi") || header.has("noid") || options?.namespaceNadi === true;

    if (source?.trim() && (namespaced || options?.preserveHeader === true)) {
        return patchScopedHeader(source, header, changes, namespaced, options);
    }

    // A first save starts a block root, so the next scoped save can keep other fields' bytes.
    if (isMap(header.contents)) {
        header.contents.flow = false;
    }

    const changed = new Set(
        changes.flatMap((change) => patchField(header, namespaced, change, options?.maskToolLinks)),
    );

    return renderHeader(header, changed);
}

function patchScopedHeader(
    source: string,
    header: ReturnType<typeof parseDocument>,
    changes: FieldChange[],
    namespaced: boolean,
    options?: EditOptions,
): string {
    const before = header.toJS() as Record<string, unknown>;
    const { toolSelection } = agentFilePolicy(before);
    const edits = changes.filter(
        (change) => options?.explicit || !unchangedSharedList(toolSelection, change),
    );

    if (namespaced) {
        guardNamespaceEdits(header, edits);
    }

    const changed = new Set(
        edits.flatMap((change) => patchField(header, namespaced, change, options?.maskToolLinks)),
    );
    const next = replaceHeaderFields(source, renderHeader(header, changed), changed);
    const after = parseDocument(next).toJS() as Record<string, unknown>;

    // Even byte-identical fields could resolve differently if they alias a node that was edited.
    for (const [key, value] of Object.entries(before)) {
        if (!changed.has(key) && !isDeepStrictEqual(value, after[key])) {
            throw new Error("The edit would change an unrelated YAML field.");
        }
    }

    return next;
}

/** Reads can resolve aliases; choosing a write destination needs a directly editable namespace. */
type NamespaceOnly =
    "template" | "templateMode" | "templateOverrides" | "skillFolders" | "memoryInjection";

function namespaceOnly(key: string): key is NamespaceOnly {
    return [
        "template",
        "templateMode",
        "templateOverrides",
        "skillFolders",
        "memoryInjection",
    ].includes(key);
}

function guardNamespaceEdits(header: ReturnType<typeof parseDocument>, changes: FieldChange[]) {
    for (const namespace of ["nadi", "noid"]) {
        if (!isAlias(header.get(namespace, true))) {
            continue;
        }

        const relevant = changes.some(([key, value]) => {
            if (key === "memoryInjection") {
                return namespace === "nadi";
            }

            if (namespaceOnly(key)) {
                // Clearing a namespace-only key may need to mask the legacy value.
                return namespace === "nadi" || value === null;
            }

            return isNadiAgentField(key) && (namespace === "nadi" || !header.hasIn(["nadi", key]));
        });

        if (relevant) {
            throw new HttpError(
                409,
                `${namespace}: is a YAML alias. Replace it with a map before saving.`,
            );
        }
    }
}

function renderHeader(header: ReturnType<typeof parseDocument>, changed: Set<string>) {
    const rendered = header.toString({ lineWidth: 0 });

    if (changed.has("noid") && !/^noid: \{[^\r\n]*\}(?:[ \t]*#.*)?$/m.test(rendered)) {
        throw new Error("Cannot keep this noid map on one line.");
    }

    return rendered;
}

function unchangedSharedList(before: ToolSelection, [key, value]: FieldChange) {
    return (
        (key === "tools" || key === "excludeTools" || key === "skills") &&
        Array.isArray(value) &&
        isDeepStrictEqual(before[key], value)
    );
}

function patchField(
    header: ReturnType<typeof parseDocument>,
    namespaced: boolean,
    change: FieldChange,
    maskToolLinks = false,
) {
    const [key, value] = change;

    if (namespaceOnly(key)) {
        return patchNamespaceOnly(header, key, value);
    }

    if (!namespaced || !isNadiAgentField(key)) {
        if (clearsField(change)) {
            header.delete(key);
        } else {
            header.set(key, value);
        }

        return [key];
    }

    if (key === "nadiFolder") {
        const folder = agentFolderOverride(header.toJS() as Record<string, unknown>);

        if (folder !== undefined && isNadiLink(folder.key, folder.value)) {
            if (folder.key === "noidFolder") {
                throw new HttpError(
                    409,
                    "The workspace links the old shared key. Edit the file to unlink it before saving.",
                );
            }

            return patchLinkedField(header, key, value, folder.namespace);
        }
    }

    const namespace = header.hasIn(["nadi", key]) ? "nadi" : "noid";

    const mask =
        maskToolLinks && ["tools", "toolGroups", "excludeTools", "mcp", "system"].includes(key);

    if (!mask && isNadiLink(key, header.getIn([namespace, key]))) {
        return patchLinkedField(header, key, value, namespace);
    }

    // A clear is final; never reveal a legacy or shared value when reopening the file.
    nadiMap(header).set(key, header.createNode(value));

    return ["nadi"];
}

function nadiMap(header: ReturnType<typeof parseDocument>) {
    if (!header.has("nadi")) {
        const map = header.createNode({});

        map.flow = true;
        header.set("nadi", map);
    }

    const nadi = header.get("nadi", true);

    if (!isMap(nadi)) {
        throw new Error("nadi must be a YAML map to edit it here.");
    }

    return nadi;
}

/** These Nadi settings never write a top-level copy or link. */
function patchNamespaceOnly(
    header: ReturnType<typeof parseDocument>,
    key: NamespaceOnly,
    value: FilePatch[keyof FilePatch],
) {
    const nadi = nadiMap(header);

    if (value === null && !header.hasIn(["noid", key])) {
        nadi.delete(key);
    } else {
        // A detached bot may need to mask an old mode without introducing a malformed one.
        const masked = key === "templateMode" && value === null ? "compare" : value;

        nadi.set(key, header.createNode(masked));
    }

    return ["nadi"];
}

function patchLinkedField(
    header: ReturnType<typeof parseDocument>,
    key: string,
    value: FilePatch[keyof FilePatch],
    namespace: "nadi" | "noid",
) {
    if (clearsField([key, value])) {
        throw new HttpError(
            409,
            `${namespace}.${key} links the shared ${key}. Edit the file to unlink it before clearing it.`,
        );
    }

    header.set(key, value);

    return [key];
}

/** Keep the exact YAML spelling of other harnesses' fields, including indentation and quotes. */
function replaceHeaderFields(source: string, rendered: string, changed: Set<string>): string {
    const before = headerFieldRanges(source);
    const after = headerFieldRanges(rendered);
    const newline = source.includes("\r\n") ? "\r\n" : "\n";
    const edits = [...changed].map((key) => {
        const [start, end] = before.get(key) ?? [source.length, source.length];
        const replacement = after.get(key);
        const text = replacement ? rendered.slice(...replacement).replaceAll("\n", newline) : "";

        return { start, end, text };
    });
    let next = source;

    for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
        next = next.slice(0, start) + text + next.slice(end);
    }

    return next;
}

function headerFieldRanges(source: string): Map<string, [number, number]> {
    const { contents, errors } = parseDocument(source);

    if (errors.length > 0 || !isMap(contents) || contents.flow) {
        throw new Error("The agent file needs a block YAML header to edit it here.");
    }

    const ranges = new Map<string, [number, number]>();

    for (const { key, value } of contents.items) {
        if (!isScalar(key) || typeof key.value !== "string" || key.range === undefined) {
            throw new Error("The agent file needs simple YAML field names to edit it here.");
        }

        ranges.set(
            key.value,
            fieldLineRange(source, key.range[0], value?.range?.[2] ?? key.range[2]),
        );
    }

    return ranges;
}

export function fieldLineRange(source: string, from: number, to: number): [number, number] {
    const start = source.lastIndexOf("\n", from - 1) + 1;
    const end = source[to - 1] === "\n" ? to : source.indexOf("\n", to) + 1 || source.length;

    return [start, end];
}

/** The message is safe to show to the operator (no source bytes or YAML parser snippets). */
export class AgentFileMigrationError extends Error {}

/** Build the exact candidate for one owner-reviewed migration; never writes a file. */
export function previewAgentFileMigration(source: string): { next: string; fields: string[] } {
    const { frontmatter } = agentFrontmatter(source);
    const before = agentMigrationSettings(frontmatter);
    const fields = Object.keys(frontmatter).filter(isMovableNadiField);

    if (fields.length === 0) {
        return { next: source, fields };
    }

    const front = headerOf(source);

    if (front === undefined || /\r(?!\n)/.test(source)) {
        throw new AgentFileMigrationError("Expected a YAML header with LF or CRLF line endings.");
    }

    const header = parseDocument(front.header);

    moveLegacyFields(header, frontmatter, fields);
    const changed = new Set(["nadi", ...fields]);
    const nextHeader = replaceHeaderFields(front.header, renderHeader(header, changed), changed);
    const next = front.opening + nextHeader + front.closing + source.slice(front.whole.length);
    const after = agentMigrationSettings(agentFrontmatter(next).frontmatter);

    if (Buffer.byteLength(next) > MAX_AGENT_FILE_BYTES || !isDeepStrictEqual(before, after)) {
        throw new AgentFileMigrationError(
            "Migration would change the effective profile or exceed its size limit.",
        );
    }

    return { next, fields };
}

function moveLegacyFields(
    header: ReturnType<typeof parseDocument>,
    frontmatter: Record<string, unknown>,
    fields: string[],
) {
    const legacy = header.get("noid", true);
    const current = nadiMap(header);

    if (header.has("noid") && !isMap(legacy)) {
        throw new AgentFileMigrationError("Migration needs a simple legacy YAML map.");
    }

    current.flow = true;

    for (const key of fields) {
        const name = key === "noidFolder" ? "nadiFolder" : key;
        const legacyValue = (frontmatter.noid as Record<string, unknown> | undefined)?.[key];
        const currentValue = (frontmatter.nadi as Record<string, unknown> | undefined)?.[name];

        if (
            (isMap(legacy) &&
                legacy.has(key) &&
                !isDeepStrictEqual(frontmatter[key], legacyValue)) ||
            (current.has(name) && !isDeepStrictEqual(frontmatter[key], currentValue))
        ) {
            throw new AgentFileMigrationError(`Conflicting copies of ${name}.`);
        }

        if (!current.has(name)) {
            current.set(name, header.get(key, true));
        }

        header.delete(key);
    }
}

/**
 * Write Nadi's exported policy inside `nadi:` only, retaining the original bytes elsewhere. A null is
 * an exported absence. Refuse an existing canonical key or a link anywhere that owns a migrated key.
 */
export function previewNamespaceOverride(source: string, policy: FilePatch) {
    const front = headerOf(source);

    if (front === undefined || /\r(?!\n)/.test(source)) {
        throw new AgentFileMigrationError("Expected a YAML header with LF or CRLF line endings.");
    }

    const header = parseDocument(front.header);

    if (header.errors.length > 0) {
        throw new AgentFileMigrationError("The agent file has invalid frontmatter.");
    }

    const before = agentMigrationSettings(agentFrontmatter(source).frontmatter);

    const legacy = header.get("noid", true);
    const current = nadiMap(header);

    if (header.has("noid") && !isMap(legacy)) {
        throw new AgentFileMigrationError("Migration needs a simple legacy YAML map.");
    }

    current.flow = true;

    for (const [key, value] of Object.entries(policy)) {
        if (
            !isNadiAgentField(key) ||
            header.hasIn(["nadi", key]) ||
            (isMap(legacy) && isNadiLink(key, legacy.get(key)))
        ) {
            throw new AgentFileMigrationError(
                `nadi.${key} cannot take Nadi's saved value here; migrate it by hand.`,
            );
        }

        current.set(key, header.createNode(value ?? null));
    }

    const changed = new Set(["nadi"]);
    const nextHeader = replaceHeaderFields(front.header, renderHeader(header, changed), changed);
    const next = front.opening + nextHeader + front.closing + source.slice(front.whole.length);
    const after = agentMigrationSettings(agentFrontmatter(next).frontmatter);
    const kept = (settings: Record<string, unknown>) =>
        Object.fromEntries(Object.entries(settings).filter(([key]) => !Object.hasOwn(policy, key)));

    if (Buffer.byteLength(next) > MAX_AGENT_FILE_BYTES) {
        throw new AgentFileMigrationError("Migration would exceed the agent file size limit.");
    }

    if (outsideNadiNamespace(next) !== outsideNadiNamespace(source)) {
        throw new AgentFileMigrationError("Migration would change bytes outside the nadi map.");
    }

    if (!isDeepStrictEqual(kept(before), kept(after))) {
        throw new AgentFileMigrationError("Migration would change settings it does not migrate.");
    }

    return { next, policy: agentFilePolicy(agentFrontmatter(next).frontmatter) };
}

/** The file without its `nadi:` entry, to prove a migration touched nothing else. */
function outsideNadiNamespace(source: string): string {
    const front = headerOf(source)!;
    const [start, end] = headerFieldRanges(front.header).get("nadi") ?? [0, 0];
    const header = front.header.slice(0, start) + front.header.slice(end);

    return front.opening + header + front.closing + source.slice(front.whole.length);
}

export class AgentFilePermissionError extends Error {}

/** On Linux a rename keeps only the replacement inode's metadata. Refuse what we cannot verify. */
function linuxAttributes(path: string) {
    const result = spawnSync(
        "getfattr",
        [
            "--no-dereference",
            "--absolute-names",
            "--dump",
            "--match",
            "^(security[.]|system[.])",
            "--encoding=hex",
            "--",
            path,
        ],
        {
            encoding: "utf8",
            timeout: 2_000,
            maxBuffer: 16 * 1024,
            env: { PATH: process.env.PATH ?? "", LC_ALL: "C" },
        },
    );

    if (result.status !== 0 || result.stderr !== "") {
        throw new AgentFilePermissionError(
            "Cannot verify permission metadata with getfattr; no replacement was made.",
        );
    }

    const attrs = result.stdout
        .split("\n")
        .filter((line) => line !== "" && !line.startsWith("# file: "));

    if (attrs.some((entry) => entry.startsWith("system."))) {
        throw new AgentFilePermissionError(
            "Unsupported access ACL or system permission attribute; no replacement was made.",
        );
    }

    if (!attrs.every((entry) => /^security\.[\w.-]+=0x[0-9a-f]*$/.test(entry))) {
        throw new AgentFilePermissionError(
            "Cannot verify permission metadata; no replacement was made.",
        );
    }

    return attrs.sort();
}

function permissions(path: string) {
    const attrs = process.platform === "darwin" ? [] : linuxAttributes(path);
    const { uid, gid, mode } = lstatSync(path);

    return { uid, gid, mode, attrs };
}

type ReplacementGuard = { check?(temporary: string): void; selinux?: string; revision?: string };
const SELINUX = "security.selinux=0x";

export function checkAgentFilePermissions(path: string): ReplacementGuard {
    if (process.platform === "win32") {
        return {};
    }

    const before = permissions(path);

    if ((before.mode & 0o7000) !== 0) {
        throw new AgentFilePermissionError(
            "Unsupported special mode bits; no replacement was made.",
        );
    }

    return {
        revision: agentFileRevision(JSON.stringify(before)),
        selinux: before.attrs.find((entry) => entry.startsWith(SELINUX))?.slice(SELINUX.length),
        check(temporary) {
            const staged = permissions(temporary);

            if (
                !isDeepStrictEqual(permissions(path), before) ||
                !isDeepStrictEqual({ ...staged, mode: before.mode }, before)
            ) {
                throw new AgentFilePermissionError(
                    "The replacement would not preserve file ownership, mode, or security attributes.",
                );
            }
        },
    };
}

// fscreate context is local to this child. Check it on the exclusive fd before supplying file bytes.
const SELINUX_STAGE = String.raw`
import ctypes, os, stat, sys
label = bytes.fromhex(sys.argv[2])
if not label.endswith(b"\0") or b"\0" in label[:-1] or len(label) < 2:
    raise SystemExit(1)
set_context = ctypes.CDLL("libselinux.so.1").setfscreatecon_raw
set_context.argtypes = [ctypes.c_char_p]
set_context.restype = ctypes.c_int
os.umask(0o077)
if set_context(label[:-1]) != 0:
    raise SystemExit(1)
try:
    fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
finally:
    if set_context(None) != 0:
        raise SystemExit(1)
with os.fdopen(fd, "wb") as out:
    info = os.fstat(out.fileno())
    if stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or os.getxattr(out.fileno(), "security.selinux") != label:
        raise SystemExit(1)
    limit = int(sys.argv[3])
    content = sys.stdin.buffer.read(limit + 1)
    if len(content) > limit:
        raise SystemExit(1)
    out.write(content)
`;

function writeStage(path: string, source: string, selinux?: string): void {
    if (selinux === undefined) {
        writeFileSync(path, source, { flag: "wx", mode: 0o600 });

        return;
    }

    const result = spawnSync(
        "/usr/bin/python3",
        ["-I", "-S", "-c", SELINUX_STAGE, path, selinux, String(MAX_AGENT_FILE_BYTES)],
        {
            stdio: ["pipe", "ignore", "ignore"],
            input: source,
            timeout: 2_000,
            killSignal: "SIGKILL",
            env: { LC_ALL: "C" },
        },
    );

    if (result.status !== 0) {
        throw new AgentFilePermissionError(
            "Cannot create an exact SELinux stage; no replacement was made.",
        );
    }
}

export function previewAgentFileEdit(source: string, patch: FilePatch, options?: EditOptions) {
    if (/\r(?!\n)/.test(source)) {
        throw new Error("Save the agent file with LF or CRLF line endings before editing it here.");
    }

    agentFrontmatter(source);
    const next = updatedSource(source, patch, options);

    if (Buffer.byteLength(next) > MAX_AGENT_FILE_BYTES) {
        throw new Error("The edit would make the agent file larger than 32 KiB.");
    }

    const policy = agentFilePolicy(agentFrontmatter(next).frontmatter);

    return { next, policy };
}

export function editAgentFile(
    path: string,
    revision: string | undefined,
    patch: FilePatch,
    options?: EditOptions,
): boolean {
    // Synchronous through rename: two calls in this server cannot interleave their compare/write.
    const before = readAgentFileForEdit(path);

    if (before.revision !== revision) {
        throw new Error("The agent file changed. Reload its revision before editing.");
    }

    const { next } = previewAgentFileEdit(before.source, patch, options);

    const guard =
        options?.guardPermissions === true && next !== before.source
            ? checkAgentFilePermissions(path)
            : undefined;

    return compareAndReplaceAgentFile(path, before, next, guard);
}

/** Callers validate next before this shared CAS boundary. */
export function compareAndReplaceAgentFile(
    path: string,
    before: ReturnType<typeof readAgentFileForEdit>,
    next: string,
    guard?: ReplacementGuard,
): boolean {
    if (Buffer.byteLength(next) > MAX_AGENT_FILE_BYTES) {
        throw new Error("Agent files are limited to 32 KiB.");
    }

    if (next === before.source) {
        return false;
    }

    const staged = stageAgentFileReplacement(path, before, next, guard);

    try {
        staged.replace();
    } finally {
        staged.clean();
    }

    return true;
}

/** A batch can verify every replacement before publishing any of them. */
export function stageAgentFileReplacement(
    path: string,
    before: ReturnType<typeof readAgentFileForEdit>,
    next: string,
    guard?: ReplacementGuard,
) {
    // A fresh private sibling directory owns even a partial stage left by a failed child.
    const staging = mkdtempSync(join(dirname(path), ".nadi-stage-"));
    const temporary = join(staging, "next");
    const clean = () => rmSync(staging, { recursive: true, force: true });
    const preserveMode = process.platform !== "win32";

    try {
        writeStage(temporary, next, guard?.selinux);
    } catch (error) {
        clean();

        throw error;
    }

    const check = () => guard?.check?.(temporary);

    return {
        check,
        clean,
        replace() {
            check();

            if (preserveMode) {
                chmodSync(temporary, before.mode);
            }

            const current = readAgentFileForEdit(path);

            if (
                !current.bytes.equals(before.bytes) ||
                (preserveMode && current.mode !== before.mode)
            ) {
                throw new Error("The agent file changed. Reload before editing.");
            }

            renameSync(temporary, path);
        },
    };
}
