/** Owner-only, offline migration of one existing agent file at a time: CFG-1 layout, or NS `--override`. */
import { existsSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
    AgentFileMigrationError,
    AgentFilePermissionError,
    agentFileRevision,
    checkAgentFilePermissions,
    compareAndReplaceAgentFile,
    previewAgentFileMigration,
    previewNamespaceOverride,
    type FilePatch,
    readAgentFileForEdit,
} from "../../src/server/nadi/agent-files/agent-file-edit.ts";

import { filePolicySettings } from "../../src/server/nadi/tools/tool-policy.ts";

type Slot = { path: string; dir: string };
type Override = { expectedOverride: string; policy: FilePatch };
type Preview = {
    path: string;
    before: string;
    after: string;
    mode: number;
    required: string[];
    override?: Override;
};
type Snapshot = ReturnType<typeof readAgentFileForEdit>;
const DIGEST = /^[a-f0-9]{64}$/;
const overrideFields = [
    "tools",
    "toolGroups",
    "excludeTools",
    "system",
    "mcp",
    "codemodeTools",
    "skills",
    "excludeSkills",
    "preloadSkills",
] as const;
const overrideReaders = ["pi:read"];

function refuse(message: string): never {
    throw new AgentFileMigrationError(message);
}

function privateSlot(path: string, dir: string): Slot {
    if (!isAbsolute(path) || !path.endsWith(".md") || !isAbsolute(dir)) {
        refuse("Use an absolute agent Markdown path and an absolute private scratch directory.");
    }

    const stat = statSync(dir);
    const fromAgentDir = relative(dirname(path), dir);
    const outside = fromAgentDir === ".." || fromAgentDir.startsWith(`..${sep}`);

    if (!outside || realpathSync(dir) !== dir || !stat.isDirectory()) {
        refuse("Use a real scratch directory outside the agent-file directory.");
    }

    if (stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
        refuse("The scratch directory must be owned by you and set to mode 0700.");
    }

    return { path, dir };
}

function put(path: string, data: Buffer | string) {
    writeFileSync(path, data, { flag: "wx", mode: 0o600, flush: true });
}

function record(path: string): Record<string, unknown> {
    const parsed: unknown = JSON.parse(readAgentFileForEdit(path).source);

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        refuse("Expected a JSON record in the private scratch directory.");
    }

    return parsed as Record<string, unknown>;
}

function checks(value: unknown): string[] {
    if (
        !Array.isArray(value) ||
        !value.every((name) => typeof name === "string" && /^[\w.-]{1,48}:(read|edit)$/.test(name))
    ) {
        refuse("Reader/editor checks must be named like pi:read or pi:edit.");
    }

    return [...new Set<string>(value)].sort();
}

function overrideRecord(value: unknown): Override {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        refuse("Expected the bot's migration policy export.");
    }

    const { expectedOverride, policy } = value as Record<string, unknown>;

    if (typeof expectedOverride !== "string" || !DIGEST.test(expectedOverride)) {
        refuse("Invalid Nadi policy revision in migration export.");
    }

    if (
        policy === null ||
        typeof policy !== "object" ||
        Array.isArray(policy) ||
        Object.keys(policy).length !== overrideFields.length ||
        !overrideFields.every((key) => Object.hasOwn(policy, key))
    ) {
        refuse("Expected all policy fields from Nadi's migration export.");
    }

    return { expectedOverride, policy: policy as FilePatch };
}

// An override migration never runs the CFG-1 layout step: it writes inside nadi: only.
function candidateFor(source: string, override?: Override) {
    if (override === undefined) {
        return previewAgentFileMigration(source);
    }

    const { next, policy } = previewNamespaceOverride(source, override.policy);
    // An exported absence is stored as nadi.X: null, which reads as absent.
    const effectiveBefore = Object.fromEntries(
        Object.entries(override.policy).filter(([, value]) => value !== null),
    );
    const effectiveAfter = filePolicySettings(policy.toolSelection);

    if (!isDeepStrictEqual(effectiveBefore, effectiveAfter)) {
        refuse("Candidate does not preserve the effective Nadi policy.");
    }

    return { next, fields: overrideFields, effectiveBefore, effectiveAfter };
}

function previewInputs(slot: Slot, before: Snapshot, requested: string[]) {
    const [option, exportPath, ...extra] = requested;

    if (option === "--override") {
        if (exportPath === undefined) {
            refuse("Supply the bot's migration policy JSON export after --override.");
        }

        const exported = record(exportPath);

        if (exported.path !== slot.path || exported.revision !== before.revision) {
            refuse("The policy export is not for this file and revision.");
        }

        return {
            override: overrideRecord(exported),
            required: checks([...overrideReaders, ...extra]),
        };
    }

    if (requested.length === 0) {
        refuse("List the required reader/editor checks, or explicitly say nadi-only.");
    }

    return { required: option === "nadi-only" && requested.length === 1 ? [] : checks(requested) };
}

function preview(slot: Slot, requested: string[]) {
    const { path, dir } = slot;
    const before = readAgentFileForEdit(path);
    const { required, override } = previewInputs(slot, before, requested);
    const { next, fields, ...effective } = candidateFor(before.source, override);

    if (fields.length === 0) {
        return { state: "no-change" };
    }

    const meta: Preview = {
        path,
        before: before.revision,
        after: agentFileRevision(next),
        mode: before.mode,
        required,
        override,
    };

    put(join(dir, "candidate.txt"), next);
    put(join(dir, "preview.json"), JSON.stringify(meta, null, 2) + "\n");

    return { state: "preview", fields, ...meta, ...effective };
}

function previewReceipt({ path, dir }: Slot): Preview {
    const saved = record(join(dir, "preview.json"));
    const { before, after, mode, required } = saved;

    if (
        saved.path !== path ||
        typeof before !== "string" ||
        !DIGEST.test(before) ||
        typeof after !== "string" ||
        !DIGEST.test(after)
    ) {
        refuse("Preview does not bind this path and both revisions.");
    }

    if (
        typeof mode !== "number" ||
        !Number.isInteger(mode) ||
        mode < 0 ||
        mode > 0o777 ||
        (before === after && saved.override === undefined)
    ) {
        refuse("Invalid preview mode or unchanged revisions.");
    }

    const names = checks(required);
    const override = saved.override === undefined ? undefined : overrideRecord(saved.override);

    if (override !== undefined && !overrideReaders.every((reader) => names.includes(reader))) {
        refuse("Override migration requires the Pi reader check (pi:read).");
    }

    return { path, before, after, mode, required: names, override };
}

function confirm(slot: Slot, expected: Preview) {
    const path = join(slot.dir, "readback.json");

    if (!existsSync(path)) {
        refuse("Missing owner reader/editor readback. The agent file was not changed.");
    }

    const readback = record(path);

    if (
        readback.path !== expected.path ||
        readback.before !== expected.before ||
        readback.after !== expected.after
    ) {
        refuse("Readback is not for this path and both preview revisions.");
    }

    if (expected.override !== undefined) {
        return confirmReaders(readback.readers, expected.required);
    }

    if (!isDeepStrictEqual(checks(readback.passed), expected.required)) {
        refuse("Not all required reader/editor checks passed.");
    }
}

function confirmReaders(value: unknown, required: string[]) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        refuse("Record the Pi reader check result in readback.json readers.");
    }

    const readers = value as Record<string, { passed?: unknown; reason?: unknown } | undefined>;

    for (const reader of required) {
        if (readers[reader]?.passed !== true) {
            // Reasons stay private in the scratch readback, not in terminal or tool logs.
            refuse(`${reader} did not pass; see readback.json. The agent file was not changed.`);
        }
    }
}

function readBackup({ dir }: Slot, expected: Preview): Snapshot {
    const saved = readAgentFileForEdit(join(dir, "before.bin"));

    if (saved.revision !== expected.before || (saved.mode & 0o077) !== 0) {
        refuse("The private beforeimage does not match the preview.");
    }

    return saved;
}

function keepBackup(slot: Slot, expected: Preview, current: Snapshot) {
    const path = join(slot.dir, "before.bin");

    if (!existsSync(path)) {
        put(path, current.bytes);
    }

    if (!readBackup(slot, expected).bytes.equals(current.bytes)) {
        refuse("The beforeimage could not be verified. The agent file was not changed.");
    }
}

function state(current: Snapshot, expected: Preview) {
    if (current.mode === expected.mode) {
        if (current.revision === expected.before) {
            return "before";
        }

        if (current.revision === expected.after) {
            return "after";
        }
    }

    return "unknown";
}

function status(slot: Slot, expected: Preview) {
    try {
        return { state: state(readAgentFileForEdit(slot.path), expected) };
    } catch {
        return { state: "unknown" };
    }
}

function applied(state: "applied" | "already-applied", expected: Preview) {
    const { after: revision, override } = expected;
    const reset =
        override === undefined
            ? undefined
            : {
                  followFile: true,
                  revision,
                  expectedOverride: override.expectedOverride,
              };

    return { state, revision, reset };
}

function apply(slot: Slot, expected: Preview) {
    const current = readAgentFileForEdit(slot.path);
    const position = state(current, expected);

    if (position === "after") {
        readBackup(slot, expected);

        if (expected.override !== undefined) {
            confirm(slot, expected);
        }

        return applied("already-applied", expected);
    }

    if (position !== "before") {
        refuse("Agent file changed since preview. Inspect it; do not overwrite intervening edits.");
    }

    confirm(slot, expected);
    const { next } = candidateFor(current.source, expected.override);
    const candidate = readAgentFileForEdit(join(slot.dir, "candidate.txt"));

    if (agentFileRevision(next) !== expected.after || candidate.source !== next) {
        refuse("The reviewed candidate no longer matches. Create a fresh preview.");
    }

    const guard = checkAgentFilePermissions(slot.path);

    keepBackup(slot, expected, current);
    compareAndReplaceAgentFile(slot.path, current, next, guard);

    return applied("applied", expected);
}

function restore(slot: Slot, expected: Preview) {
    const current = readAgentFileForEdit(slot.path);
    const position = state(current, expected);

    if (position === "before") {
        return { state: "already-before" };
    }

    if (position !== "after") {
        refuse("Current bytes or mode do not match the applied preview; reconcile edits manually.");
    }

    const guard = checkAgentFilePermissions(slot.path);

    compareAndReplaceAgentFile(slot.path, current, readBackup(slot, expected).source, guard);

    return { state: "restored", revision: expected.before };
}

function run([action, path, dir, ...required]: string[]) {
    if (path === undefined || dir === undefined) {
        refuse(
            "Usage: migrate-agent-file.ts <preview|apply|status|restore> <agent.md> <private-dir> [checks...]",
        );
    }

    if (process.platform !== "linux" && (action === "apply" || action === "restore")) {
        refuse("Applying or restoring a migration requires Linux permission checks.");
    }

    const slot = privateSlot(path, dir);

    if (action === "preview") {
        return preview(slot, required);
    }

    const meta = previewReceipt(slot);

    switch (action) {
        case "apply":
            return apply(slot, meta);
        case "status":
            return status(slot, meta);
        case "restore":
            return restore(slot, meta);
        default:
            refuse("Choose preview, apply, status or restore.");
    }
}

try {
    console.log(JSON.stringify(run(process.argv.slice(2))));
} catch (error) {
    // The YAML parser and filesystem may include private source material in their own error strings.
    console.error(
        error instanceof AgentFileMigrationError || error instanceof AgentFilePermissionError
            ? error.message
            : "Migration stopped. Check the file, preview and private scratch directory; use status if an apply was interrupted.",
    );
    process.exitCode = 1;
}
