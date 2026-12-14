/** Built-in read-only filesystem search tools (`ls`, `find`, `grep`) running strictly over `ExecutionEnv`. */
import type { Context } from "@earendil-works/chord/context";
import { characterEnd, utf8ByteLength } from "@earendil-works/chord/output";
import {
    defineTool,
    type ToolExecutionApi,
    type ToolExecutionResult,
    type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
    FileError,
    getOrThrow,
    type BinaryReader,
    type ExecutionEnv,
    type FileInfo,
    type FileListEntry,
    type FileListing,
} from "@earendil-works/pi-durable/env";
import { bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import { Minimatch } from "minimatch";

const MAX_OUTPUT_BYTES = 50 * 1024;
const MAX_PATTERN_LENGTH = 512;
const MAX_GLOB_EXPANSIONS = 64;

const LS_DEFAULT_LIMIT = 500;
const LS_MAX_LIMIT = 2000;

const FIND_DEFAULT_LIMIT = 1000;
const FIND_MAX_LIMIT = 5000;

const GREP_DEFAULT_LIMIT = 100;
const GREP_MAX_LIMIT = 500;
const GREP_MAX_CONTEXT = 5;
const GREP_MAX_LINE_LENGTH = 500;
const GREP_MAX_REGEX_LINE_CHARS = 4000;
const GREP_MAX_FILE_BYTES = 2 * 1024 * 1024;
const GREP_MAX_TOTAL_SCANNED_BYTES = 32 * 1024 * 1024;
const GREP_MAX_SCANNED_FILES = 5000;
const GREP_SCAN_TIMEOUT_MS = 15_000;

const LIST_FILES_MAX_ENTRIES = 20_000;
const LIST_FILES_TIMEOUT_MS = 10_000;
const FALLBACK_MAX_DEPTH = 64;
const GITIGNORE_MAX_BYTES = 64 * 1024;
const GITIGNORE_MAX_ANCESTOR_DEPTH = 20;
const GITIGNORE_MAX_PATTERN_LENGTH = 4096;

const BINARY_PROBE_BYTES = 8 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

const DEFAULT_EXCLUDED_NAMES: ReadonlySet<string> = new Set([".git", "node_modules"]);
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

function toolText(text: string): ToolExecutionResult {
    return { output: [{ type: "text", text }] };
}

function toolError(message: string): ToolExecutionResult {
    return { output: [{ type: "text", text: message }], isError: true };
}

function requireEnv(api: ToolExecutionApi): ExecutionEnv {
    if (api.env === undefined) {
        throw new Error("No execution environment is configured");
    }

    return api.env;
}

function checkAborted(context: Context): void {
    if (context.abortSignal?.aborted) {
        throw new Error("Operation aborted");
    }
}

function normalizeToolPath(input: string | undefined): string {
    const raw = (input ?? ".").trim();

    if (raw === "") {
        return ".";
    }

    const normalized = raw.replace(UNICODE_SPACES, " ");

    return normalized.startsWith("@") ? normalized.slice(1) || "." : normalized;
}

async function resolveSearchPath(
    env: ExecutionEnv,
    input: string | undefined,
    context: Context,
): Promise<string> {
    return getOrThrow(await env.absolutePath(normalizeToolPath(input), context));
}

function clampLimit(
    value: number | undefined,
    defaultValue: number,
    maxValue: number,
    minValue = 1,
): number {
    if (value === undefined || !Number.isFinite(value)) {
        return defaultValue;
    }

    return Math.min(maxValue, Math.max(minValue, Math.floor(value)));
}

function formatSize(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes}B`;
    }

    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)}KB`;
    }

    return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function truncateLinesByBytes(
    lines: readonly string[],
    maxBytes = MAX_OUTPUT_BYTES,
): { content: string; truncated: boolean } {
    if (lines.length === 0) {
        return { content: "", truncated: false };
    }

    const kept: string[] = [];
    let usedBytes = 0;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const lineBytes = utf8ByteLength(line) + (i > 0 ? 1 : 0);

        if (usedBytes + lineBytes > maxBytes) {
            if (i === 0) {
                const encoded = new TextEncoder().encode(line);
                const end = characterEnd(encoded, maxBytes);

                return {
                    content: new TextDecoder().decode(encoded.subarray(0, end)),
                    truncated: true,
                };
            }

            return { content: kept.join("\n"), truncated: true };
        }

        kept.push(line);
        usedBytes += lineBytes;
    }

    return { content: kept.join("\n"), truncated: false };
}

function truncateDisplayLine(
    line: string,
    maxLength = GREP_MAX_LINE_LENGTH,
): {
    text: string;
    wasTruncated: boolean;
} {
    if (line.length <= maxLength) {
        return { text: line, wasTruncated: false };
    }

    let end = maxLength;
    const lastCode = line.charCodeAt(end - 1);

    // Avoid splitting a UTF-16 surrogate pair.
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        end -= 1;
    }

    return { text: `${line.slice(0, end)}... [truncated]`, wasTruncated: true };
}

type GlobMatcher = (relPath: string) => boolean;

function compileGlobMatcher(
    rawPattern: string,
    options: { smartCase: boolean; allowNegation?: boolean },
): { ok: true; match: GlobMatcher } | { ok: false; error: string } {
    const trimmed = rawPattern.trim();

    if (trimmed === "") {
        return { ok: false, error: "Glob pattern must not be empty." };
    }

    if (trimmed.length > MAX_PATTERN_LENGTH) {
        return {
            ok: false,
            error: `Glob pattern exceeds maximum length of ${MAX_PATTERN_LENGTH} characters.`,
        };
    }

    let negate = false;
    let body = trimmed;

    if (options.allowNegation === true && body.startsWith("!")) {
        negate = true;
        body = body.slice(1).trim();

        if (body === "") {
            return { ok: false, error: "Negated glob pattern must not be empty." };
        }
    }

    body = body.replace(/^(?:\.\/)+/, "");

    if (body === "") {
        return { ok: false, error: "Glob pattern must not be empty." };
    }

    const hasSlash = body.includes("/");
    const effective = hasSlash ? body.replace(/\/\*\*$/, "/**/*") : body;
    const nocase = options.smartCase && effective === effective.toLowerCase();

    let matcher: Minimatch;

    try {
        matcher = new Minimatch(effective, {
            dot: true,
            noext: true,
            nocomment: true,
            nonegate: true,
            platform: "linux",
            nocase,
        });
    } catch (error) {
        return {
            ok: false,
            error: `Invalid glob pattern: ${error instanceof Error ? error.message : String(error)}`,
        };
    }

    if (matcher.set.length > MAX_GLOB_EXPANSIONS) {
        return {
            ok: false,
            error: `Glob pattern expands to too many branches (max ${MAX_GLOB_EXPANSIONS}).`,
        };
    }

    const match: GlobMatcher = (relPath) => {
        const candidate = hasSlash ? relPath : relPath.slice(relPath.lastIndexOf("/") + 1);
        const matched = matcher.match(candidate);

        return negate ? !matched : matched;
    };

    return { ok: true, match };
}

type UnsafeRegexReason =
    "nested_quantifier" | "quantified_alternation" | "multiple_unbounded_wildcards";

/**
 * Detect regex shapes prone to catastrophic backtracking:
 * - repetition quantifiers nested inside quantified groups (`(a+)+`, `((a+)b){2,}`)
 * - alternations inside quantified groups (`(a|a)*$`, `(a|ab)+`)
 * - multiple unbounded dot wildcards (`.*foo.*bar`, `.*.*`, `.+.+`)
 */
function detectUnsafeRegex(pattern: string): UnsafeRegexReason | undefined {
    const stack: { hasRepetition: boolean; hasAlternation: boolean }[] = [];
    let inCharClass = false;
    let unboundedDotCount = 0;

    const readBraceQuantifier = (
        start: number,
    ): { end: number; repeats: boolean; unbounded: boolean } | undefined => {
        if (pattern[start] !== "{") {
            return undefined;
        }

        const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(start));

        if (match === null) {
            return undefined;
        }

        const min = Number(match[1]);
        const maxStr = match[2];
        const unbounded = maxStr === "";
        const repeats = maxStr === undefined ? min > 1 : unbounded || Number(maxStr) > 1;

        return { end: start + match[0].length - 1, repeats, unbounded };
    };

    const markStackRepetition = () => {
        for (const frame of stack) {
            frame.hasRepetition = true;
        }
    };

    const markStackAlternation = () => {
        for (const frame of stack) {
            frame.hasAlternation = true;
        }
    };

    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i]!;

        if (ch === "\\") {
            i += 1;
            continue;
        }

        if (inCharClass) {
            if (ch === "]") {
                inCharClass = false;
            }

            continue;
        }

        if (ch === "[") {
            inCharClass = true;
            continue;
        }

        if (ch === "(") {
            stack.push({ hasRepetition: false, hasAlternation: false });
            continue;
        }

        if (ch === "|") {
            markStackAlternation();
            continue;
        }

        if (ch === ")") {
            const frame = stack.pop();

            if (frame === undefined) {
                continue;
            }

            const next = pattern[i + 1];
            let groupRepeats = false;

            if (next === "+" || next === "*") {
                groupRepeats = true;
                i += 1;

                if (pattern[i + 1] === "?") {
                    i += 1;
                }
            } else if (next === "{") {
                const brace = readBraceQuantifier(i + 1);

                if (brace !== undefined) {
                    groupRepeats = brace.repeats;
                    i = brace.end;

                    if (pattern[i + 1] === "?") {
                        i += 1;
                    }
                }
            } else if (next === "?") {
                i += 1;
            }

            if (groupRepeats) {
                if (frame.hasRepetition) {
                    return "nested_quantifier";
                }

                if (frame.hasAlternation) {
                    return "quantified_alternation";
                }

                markStackRepetition();
            }

            continue;
        }

        if (ch === ".") {
            const next = pattern[i + 1];

            if (next === "*" || next === "+") {
                unboundedDotCount += 1;

                if (unboundedDotCount >= 2) {
                    return "multiple_unbounded_wildcards";
                }

                markStackRepetition();
                i += 1;

                if (pattern[i + 1] === "?") {
                    i += 1;
                }

                continue;
            }

            if (next === "{") {
                const brace = readBraceQuantifier(i + 1);

                if (brace !== undefined) {
                    if (brace.unbounded) {
                        unboundedDotCount += 1;

                        if (unboundedDotCount >= 2) {
                            return "multiple_unbounded_wildcards";
                        }
                    }

                    if (brace.repeats) {
                        markStackRepetition();
                    }

                    i = brace.end;

                    if (pattern[i + 1] === "?") {
                        i += 1;
                    }

                    continue;
                }
            }
        }

        if (ch === "+" || ch === "*") {
            markStackRepetition();
            continue;
        }

        if (ch === "{") {
            const brace = readBraceQuantifier(i);

            if (brace !== undefined) {
                if (brace.repeats) {
                    markStackRepetition();
                }

                i = brace.end;
            }
        }
    }

    return undefined;
}

type LineMatcher = (line: string) => boolean;

function compileSearchPattern(
    pattern: string,
    options: { ignoreCase: boolean; literal: boolean },
): { ok: true; match: LineMatcher } | { ok: false; error: string } {
    if (pattern.length === 0) {
        return { ok: false, error: "Search pattern must not be empty." };
    }

    if (pattern.length > MAX_PATTERN_LENGTH) {
        return {
            ok: false,
            error: `Search pattern exceeds maximum length of ${MAX_PATTERN_LENGTH} characters.`,
        };
    }

    if (options.literal) {
        if (options.ignoreCase) {
            const needle = pattern.toLowerCase();

            return { ok: true, match: (line) => line.toLowerCase().includes(needle) };
        }

        return { ok: true, match: (line) => line.includes(pattern) };
    }

    const unsafeReason = detectUnsafeRegex(pattern);

    if (unsafeReason === "nested_quantifier") {
        return {
            ok: false,
            error: "Regex pattern contains nested quantifiers that could cause catastrophic backtracking; simplify the pattern or set literal: true.",
        };
    }

    if (unsafeReason === "quantified_alternation") {
        return {
            ok: false,
            error: "Regex pattern contains alternation inside a quantified group that could cause catastrophic backtracking; simplify the pattern or set literal: true.",
        };
    }

    if (unsafeReason === "multiple_unbounded_wildcards") {
        return {
            ok: false,
            error: "Regex pattern contains multiple unbounded wildcards (.* or .+) that could cause catastrophic backtracking; simplify the pattern or set literal: true.",
        };
    }

    try {
        const regex = new RegExp(pattern, options.ignoreCase ? "i" : "");

        return { ok: true, match: (line) => regex.test(line) };
    } catch (error) {
        return {
            ok: false,
            error: `Invalid regex pattern: ${error instanceof Error ? error.message : String(error)}`,
        };
    }
}

interface GitignoreRule {
    negate: boolean;
    dirOnly: boolean;
    anchored: boolean;
    matcher: Minimatch;
}

type GitignoreRuleSet =
    | { kind: "ancestor"; prefixToRoot: string; rules: readonly GitignoreRule[] }
    | { kind: "subtree"; dirPrefix: string; rules: readonly GitignoreRule[] };

interface FallbackListing extends FileListing {
    depthTruncated?: boolean;
}

function hasOddTrailingBackslashes(text: string): boolean {
    let count = 0;

    for (let i = text.length - 1; i >= 0 && text[i] === "\\"; i--) {
        count += 1;
    }

    return count % 2 === 1;
}

function stripTrailingUnescapedSpaces(line: string): string {
    let end = line.length;

    while (end > 0 && line[end - 1] === " ") {
        if (hasOddTrailingBackslashes(line.slice(0, end - 1))) {
            break;
        }

        end -= 1;
    }

    return line.slice(0, end);
}

function parseGitignoreRules(content: string): GitignoreRule[] {
    const rules: GitignoreRule[] = [];

    for (const rawLine of content.split("\n")) {
        let line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

        if (line === "" || line.startsWith("#")) {
            continue;
        }

        line = stripTrailingUnescapedSpaces(line);

        if (line === "" || line.length > GITIGNORE_MAX_PATTERN_LENGTH) {
            continue;
        }

        let negate = false;

        if (line.startsWith("!")) {
            negate = true;
            line = line.slice(1);

            if (line === "") {
                continue;
            }
        }

        let dirOnly = false;

        if (line.endsWith("/") && !hasOddTrailingBackslashes(line.slice(0, -1))) {
            dirOnly = true;
            line = line.replace(/\/+$/, "");

            if (line === "") {
                continue;
            }
        }

        const hasLeadingSlash = line.startsWith("/");

        if (hasLeadingSlash) {
            line = line.replace(/^\/+/, "");

            if (line === "") {
                continue;
            }
        }

        const anchored = hasLeadingSlash || line.includes("/");

        try {
            const matcher = new Minimatch(line, {
                dot: true,
                noext: true,
                nobrace: true,
                nocomment: true,
                nonegate: true,
                platform: "linux",
            });

            rules.push({ negate, dirOnly, anchored, matcher });
        } catch {
            // Skip malformed .gitignore lines instead of failing the search.
        }
    }

    return rules;
}

function applyGitignoreRules(
    rules: readonly GitignoreRule[],
    relToBase: string,
    isDir: boolean,
    ignored: boolean,
): boolean {
    const lastSlash = relToBase.lastIndexOf("/");
    const basename = lastSlash === -1 ? relToBase : relToBase.slice(lastSlash + 1);

    for (const rule of rules) {
        if (rule.dirOnly && !isDir) {
            continue;
        }

        if (rule.negate && !ignored) {
            continue;
        }

        if (!rule.negate && ignored) {
            continue;
        }

        const target = rule.anchored ? relToBase : basename;

        if (rule.matcher.match(target)) {
            ignored = !rule.negate;
        }
    }

    return ignored;
}

function evaluateRuleSets(
    entries: readonly { relPath: string; rules: readonly GitignoreRule[] }[],
    isDir: boolean,
): boolean {
    let ignored = false;

    for (const entry of entries) {
        ignored = applyGitignoreRules(entry.rules, entry.relPath, isDir, ignored);
    }

    return ignored;
}

function isIgnoredByGitignore(
    ruleSets: readonly GitignoreRuleSet[],
    relPath: string,
    isDir: boolean,
): boolean {
    if (ruleSets.length === 0) {
        return false;
    }

    let ignored = false;

    for (const ruleSet of ruleSets) {
        const relToBase =
            ruleSet.kind === "ancestor"
                ? ruleSet.prefixToRoot === ""
                    ? relPath
                    : `${ruleSet.prefixToRoot}/${relPath}`
                : ruleSet.dirPrefix === ""
                  ? relPath
                  : relPath.slice(ruleSet.dirPrefix.length + 1);

        ignored = applyGitignoreRules(ruleSet.rules, relToBase, isDir, ignored);
    }

    return ignored;
}

async function readOpenReaderText(
    reader: BinaryReader,
    bytesToRead: number,
    context: Context,
): Promise<
    | { status: "ok"; text: string; bytesRead: number }
    | { status: "binary"; bytesRead: number }
    | { status: "error"; error: FileError }
> {
    const probeLength = Math.min(BINARY_PROBE_BYTES, bytesToRead);
    const firstRes = await reader.read(0, probeLength, context);

    if (!firstRes.ok) {
        if (firstRes.error.code === "aborted") {
            throw new Error("Operation aborted");
        }

        return { status: "error", error: firstRes.error };
    }

    const firstChunk = firstRes.value;

    if (firstChunk.includes(0)) {
        return { status: "binary", bytesRead: firstChunk.length };
    }

    let buffer: Uint8Array;
    let offset = firstChunk.length;

    if (offset >= bytesToRead || firstChunk.length < probeLength) {
        buffer = firstChunk;
    } else {
        const chunks: Uint8Array[] = [firstChunk];

        while (offset < bytesToRead) {
            checkAborted(context);
            const toRead = Math.min(READ_CHUNK_BYTES, bytesToRead - offset);
            const nextRes = await reader.read(offset, toRead, context);

            if (!nextRes.ok) {
                if (nextRes.error.code === "aborted") {
                    throw new Error("Operation aborted");
                }

                return { status: "error", error: nextRes.error };
            }

            if (nextRes.value.length === 0) {
                break;
            }

            chunks.push(nextRes.value);
            offset += nextRes.value.length;
        }

        const combined = new Uint8Array(offset);
        let writeAt = 0;

        for (const chunk of chunks) {
            combined.set(chunk, writeAt);
            writeAt += chunk.length;
        }

        buffer = combined;
    }

    let text = new TextDecoder("utf-8", { fatal: false }).decode(buffer);

    if (text.startsWith("\uFEFF")) {
        text = text.slice(1);
    }

    return { status: "ok", text, bytesRead: buffer.length };
}

async function readIgnoreFile(
    env: ExecutionEnv,
    filePath: string,
    context: Context,
): Promise<GitignoreRule[] | undefined> {
    checkAborted(context);
    const opened = await env.openBinaryReader(filePath, { noFollow: true }, context);

    if (!opened.ok) {
        if (opened.error.code === "aborted") {
            throw new Error("Operation aborted");
        }

        return undefined;
    }

    const reader = opened.value;

    try {
        const info = await reader.info(context);

        if (!info.ok) {
            if (info.error.code === "aborted") {
                throw new Error("Operation aborted");
            }

            return undefined;
        }

        const size = info.value.size;

        if (size === 0) {
            return undefined;
        }

        const truncatedAtCap = size > GITIGNORE_MAX_BYTES;
        const readRes = await readOpenReaderText(
            reader,
            Math.min(size, GITIGNORE_MAX_BYTES),
            context,
        );

        if (readRes.status !== "ok") {
            return undefined;
        }

        let content = readRes.text;

        if (truncatedAtCap) {
            const lastNewline = content.lastIndexOf("\n");

            content = lastNewline === -1 ? "" : content.slice(0, lastNewline);
        }

        const rules = parseGitignoreRules(content);

        return rules.length > 0 ? rules : undefined;
    } finally {
        await reader.close(context);
    }
}

async function loadAncestorIgnoreState(
    env: ExecutionEnv,
    rootPath: string,
    context: Context,
): Promise<{ ruleSets: GitignoreRuleSet[]; rootIgnored: boolean }> {
    const loadExclude = async (repoDir: string, prefixToRoot: string) => {
        const excludePath = getOrThrow(
            await env.joinPath([repoDir, ".git", "info", "exclude"], context),
        );
        const rules = await readIgnoreFile(env, excludePath, context);

        return rules === undefined
            ? undefined
            : ({ kind: "ancestor", prefixToRoot, rules } satisfies GitignoreRuleSet);
    };

    const rootGitPath = getOrThrow(await env.joinPath([rootPath, ".git"], context));
    const rootGitInfo = await env.fileInfo(rootGitPath, context);

    if (!rootGitInfo.ok && rootGitInfo.error.code === "aborted") {
        throw new Error("Operation aborted");
    }

    if (rootGitInfo.ok) {
        if (rootGitInfo.value.kind === "directory") {
            const exclude = await loadExclude(rootPath, "");

            return { ruleSets: exclude === undefined ? [] : [exclude], rootIgnored: false };
        }

        return { ruleSets: [], rootIgnored: false };
    }

    const stepsBottomUp: {
        segment: string;
        prefixToRoot: string;
        rules: readonly GitignoreRule[] | undefined;
    }[] = [];
    let repoExclude: GitignoreRuleSet | undefined;
    let cur = rootPath;
    let prefixToRoot = "";

    for (let level = 0; level < GITIGNORE_MAX_ANCESTOR_DEPTH; level++) {
        checkAborted(context);
        const parentRes = await env.joinPath([cur, ".."], context);

        if (!parentRes.ok) {
            if (parentRes.error.code === "aborted") {
                throw new Error("Operation aborted");
            }

            break;
        }

        const parent = parentRes.value;

        if (parent === cur || !cur.startsWith(parent)) {
            break;
        }

        const sepLen = parent.endsWith("/") || parent.endsWith("\\") ? 0 : 1;
        const segment = cur.slice(parent.length + sepLen);

        if (segment === "" || segment.includes("/") || segment.includes("\\")) {
            break;
        }

        prefixToRoot = prefixToRoot === "" ? segment : `${segment}/${prefixToRoot}`;
        cur = parent;

        const ignorePath = getOrThrow(await env.joinPath([cur, ".gitignore"], context));
        const rules = await readIgnoreFile(env, ignorePath, context);

        stepsBottomUp.push({ segment, prefixToRoot, rules });

        const gitPath = getOrThrow(await env.joinPath([cur, ".git"], context));
        const gitInfo = await env.fileInfo(gitPath, context);

        if (!gitInfo.ok && gitInfo.error.code === "aborted") {
            throw new Error("Operation aborted");
        }

        if (gitInfo.ok) {
            if (gitInfo.value.kind === "directory") {
                repoExclude = await loadExclude(cur, prefixToRoot);
            }

            break;
        }
    }

    const stepsTopDown = stepsBottomUp.reverse();
    const segments = stepsTopDown.map((step) => step.segment);

    for (let idx = 0; idx < stepsTopDown.length; idx++) {
        const evalEntries: { relPath: string; rules: readonly GitignoreRule[] }[] = [];

        if (repoExclude !== undefined) {
            evalEntries.push({
                relPath: segments.slice(0, idx + 1).join("/"),
                rules: repoExclude.rules,
            });
        }

        for (let j = 0; j <= idx; j++) {
            const step = stepsTopDown[j]!;

            if (step.rules !== undefined) {
                evalEntries.push({
                    relPath: segments.slice(j, idx + 1).join("/"),
                    rules: step.rules,
                });
            }
        }

        if (evalEntries.length > 0 && evaluateRuleSets(evalEntries, true)) {
            return { ruleSets: [], rootIgnored: true };
        }
    }

    const ruleSets: GitignoreRuleSet[] = [];

    if (repoExclude !== undefined) {
        ruleSets.push(repoExclude);
    }

    for (const step of stepsTopDown) {
        if (step.rules !== undefined) {
            ruleSets.push({
                kind: "ancestor",
                prefixToRoot: step.prefixToRoot,
                rules: step.rules,
            });
        }
    }

    return { ruleSets, rootIgnored: false };
}

function sortByNameByteOrder(entries: readonly FileInfo[]): FileInfo[] {
    return [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

async function listEntriesWithFallback(
    env: ExecutionEnv,
    rootPath: string,
    context: Context,
): Promise<FallbackListing> {
    checkAborted(context);

    if (env.listFiles !== undefined) {
        const listed = await env.listFiles(
            rootPath,
            {
                hidden: true,
                gitignore: true,
                exclude: ["node_modules"],
                maxEntries: LIST_FILES_MAX_ENTRIES,
                timeoutMs: LIST_FILES_TIMEOUT_MS,
            },
            context,
        );

        if (listed.ok) {
            return listed.value;
        }

        if (listed.error.code !== "not_supported") {
            throw listed.error;
        }
    }

    // Fallback: bounded iterative DFS over `env.listDir`, respecting .gitignore and never following symlinks.
    const rootList = await env.listDir(rootPath, context);

    if (!rootList.ok) {
        throw rootList.error;
    }

    const ancestorState = await loadAncestorIgnoreState(env, rootPath, context);

    if (ancestorState.rootIgnored) {
        return { entries: [], truncated: false };
    }

    const entries: FileListEntry[] = [];
    const deadline = Date.now() + LIST_FILES_TIMEOUT_MS;
    let truncated = false;
    let depthTruncated = false;

    type Frame = {
        dirPath: string;
        relPrefix: string;
        depth: number;
        ruleSets: readonly GitignoreRuleSet[];
        preloaded?: FileInfo[];
    };
    const stack: Frame[] = [
        {
            dirPath: rootPath,
            relPrefix: "",
            depth: 0,
            ruleSets: ancestorState.ruleSets,
            preloaded: rootList.value,
        },
    ];

    while (stack.length > 0) {
        checkAborted(context);

        if (Date.now() > deadline) {
            truncated = true;
            break;
        }

        const frame = stack.pop()!;
        let children: FileInfo[];

        if (frame.preloaded !== undefined) {
            children = frame.preloaded;
        } else {
            const listed = await env.listDir(frame.dirPath, context);

            if (!listed.ok) {
                if (listed.error.code === "aborted") {
                    throw listed.error;
                }

                // Skip unreadable subdirectories, matching `listFiles`.
                continue;
            }

            children = listed.value;
        }

        let frameRules = frame.ruleSets;
        const hasGitignore = children.some(
            (child) => child.name === ".gitignore" && child.kind === "file",
        );

        if (hasGitignore) {
            const gitignorePath = getOrThrow(
                await env.joinPath([frame.dirPath, ".gitignore"], context),
            );
            const localRules = await readIgnoreFile(env, gitignorePath, context);

            if (localRules !== undefined) {
                frameRules = [
                    ...frameRules,
                    { kind: "subtree", dirPrefix: frame.relPrefix, rules: localRules },
                ];
            }
        }

        const sorted = sortByNameByteOrder(children);
        const childDirs: Frame[] = [];

        for (const child of sorted) {
            if (DEFAULT_EXCLUDED_NAMES.has(child.name)) {
                continue;
            }

            const relPath =
                frame.relPrefix === "" ? child.name : `${frame.relPrefix}/${child.name}`;
            const isDir = child.kind === "directory";

            if (isIgnoredByGitignore(frameRules, relPath, isDir)) {
                continue;
            }

            if (entries.length >= LIST_FILES_MAX_ENTRIES) {
                truncated = true;
                break;
            }

            entries.push({ path: relPath, kind: child.kind });

            if (isDir) {
                if (frame.depth + 1 < FALLBACK_MAX_DEPTH) {
                    childDirs.push({
                        dirPath: child.path,
                        relPrefix: relPath,
                        depth: frame.depth + 1,
                        ruleSets: frameRules,
                    });
                } else {
                    depthTruncated = true;
                }
            }
        }

        if (truncated) {
            break;
        }

        for (let i = childDirs.length - 1; i >= 0; i--) {
            stack.push(childDirs[i]!);
        }
    }

    return depthTruncated ? { entries, truncated, depthTruncated } : { entries, truncated };
}

function formatFileError(error: unknown, fallbackPath: string): string {
    if (error instanceof FileError) {
        if (error.code === "not_found") {
            return `Path not found: ${fallbackPath}`;
        }

        if (error.code === "not_directory") {
            return `Not a directory: ${fallbackPath}`;
        }

        if (error.code === "permission_denied") {
            return `Permission denied: ${fallbackPath}`;
        }

        return error.message;
    }

    return error instanceof Error ? error.message : String(error);
}

const lsSchema = obj(
    {
        path: opt(str({ description: "Directory to list (default: current directory)" })),
        limit: opt(
            num({
                description: `Maximum number of entries to return (default: ${LS_DEFAULT_LIMIT})`,
            }),
        ),
    },
    { open: true },
);

function markReadOnly<T extends ToolRegistration>(tool: T): T {
    return Object.assign(tool, { annotations: { readOnlyHint: true } });
}

export function createLsTool(): ToolRegistration {
    return markReadOnly(
        defineTool({
            name: "ls",
            description: `List directory contents sorted alphabetically, with '/' for directories and '@' for symlinks (without following them). Includes dotfiles. Truncated to ${LS_DEFAULT_LIMIT} entries or ${MAX_OUTPUT_BYTES / 1024}KB.`,
            parameters: lsSchema,
            replay: "safe",
            async execute(args, api, context) {
                checkAborted(context);
                const env = requireEnv(api);
                const dirPath = await resolveSearchPath(env, args.path, context);
                const effectiveLimit = clampLimit(args.limit, LS_DEFAULT_LIMIT, LS_MAX_LIMIT);
                const info = await env.fileInfo(dirPath, context);

                if (!info.ok) {
                    if (info.error.code === "aborted") {
                        throw new Error("Operation aborted");
                    }

                    return toolError(formatFileError(info.error, dirPath));
                }

                if (info.value.kind === "file") {
                    return toolError(`Not a directory: ${dirPath}`);
                }

                const listed = await env.listDir(dirPath, context);

                if (!listed.ok) {
                    if (listed.error.code === "aborted") {
                        throw new Error("Operation aborted");
                    }

                    return toolError(formatFileError(listed.error, dirPath));
                }

                const sorted = [...listed.value].sort(
                    (a, b) =>
                        a.name.toLowerCase().localeCompare(b.name.toLowerCase()) ||
                        a.name.localeCompare(b.name),
                );

                if (sorted.length === 0) {
                    return toolText("(empty directory)");
                }

                const entryLimitReached = sorted.length > effectiveLimit;
                const formatted = sorted.slice(0, effectiveLimit).map((entry) => {
                    if (entry.kind === "directory") {
                        return `${entry.name}/`;
                    }

                    if (entry.kind === "symlink") {
                        return `${entry.name}@`;
                    }

                    return entry.name;
                });

                const truncation = truncateLinesByBytes(formatted, MAX_OUTPUT_BYTES);
                const notices: string[] = [];

                if (entryLimitReached) {
                    const next = Math.min(LS_MAX_LIMIT, effectiveLimit * 2);

                    notices.push(
                        next > effectiveLimit
                            ? `${effectiveLimit} entries limit reached. Use limit=${next} for more`
                            : `${effectiveLimit} entries limit reached (maximum ${LS_MAX_LIMIT})`,
                    );
                }

                if (truncation.truncated) {
                    notices.push(`${formatSize(MAX_OUTPUT_BYTES)} limit reached`);
                }

                const output =
                    notices.length > 0
                        ? `${truncation.content}\n\n[${notices.join(". ")}]`
                        : truncation.content;

                return toolText(output);
            },
        }),
    );
}

const findSchema = obj(
    {
        pattern: str({
            description:
                "Glob pattern relative to path, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', matches names at any depth",
        }),
        path: opt(str({ description: "Directory to search in (default: current directory)" })),
        limit: opt(
            num({ description: `Maximum number of results (default: ${FIND_DEFAULT_LIMIT})` }),
        ),
    },
    { open: true },
);

export function createFindTool(): ToolRegistration {
    return markReadOnly(
        defineTool({
            name: "find",
            description: `Find files and folders by glob pattern relative to path. Respects .gitignore and skips .git and node_modules without following symlinks. Truncated to ${FIND_DEFAULT_LIMIT} results or ${MAX_OUTPUT_BYTES / 1024}KB.`,
            parameters: findSchema,
            replay: "safe",
            async execute(args, api, context) {
                checkAborted(context);
                const compiled = compileGlobMatcher(args.pattern, { smartCase: true });

                if (!compiled.ok) {
                    return toolError(compiled.error);
                }

                const env = requireEnv(api);
                const searchPath = await resolveSearchPath(env, args.path, context);
                const effectiveLimit = clampLimit(args.limit, FIND_DEFAULT_LIMIT, FIND_MAX_LIMIT);
                const info = await env.fileInfo(searchPath, context);

                if (!info.ok) {
                    if (info.error.code === "aborted") {
                        throw new Error("Operation aborted");
                    }

                    return toolError(formatFileError(info.error, searchPath));
                }

                if (info.value.kind === "file") {
                    return toolError(`Not a directory: ${searchPath}`);
                }

                let listing: FallbackListing;

                try {
                    listing = await listEntriesWithFallback(env, searchPath, context);
                } catch (error) {
                    if (error instanceof FileError && error.code === "aborted") {
                        throw new Error("Operation aborted");
                    }

                    if (error instanceof Error && error.message === "Operation aborted") {
                        throw error;
                    }

                    return toolError(formatFileError(error, searchPath));
                }

                const matches: string[] = [];
                let resultLimitReached = false;

                for (const entry of listing.entries) {
                    if (!compiled.match(entry.path)) {
                        continue;
                    }

                    if (matches.length >= effectiveLimit) {
                        resultLimitReached = true;
                        break;
                    }

                    matches.push(entry.kind === "directory" ? `${entry.path}/` : entry.path);
                }

                if (matches.length === 0) {
                    const emptyNotices: string[] = [];

                    if (listing.truncated) {
                        emptyNotices.push(
                            `Search scan stopped after ${LIST_FILES_MAX_ENTRIES} entries; narrow path`,
                        );
                    }

                    if (listing.depthTruncated) {
                        emptyNotices.push(
                            `Skipped directories deeper than ${FALLBACK_MAX_DEPTH} levels`,
                        );
                    }

                    const suffix =
                        emptyNotices.length > 0 ? `\n\n[${emptyNotices.join(". ")}]` : "";

                    return toolText(`No files found matching pattern${suffix}`);
                }

                const truncation = truncateLinesByBytes(matches, MAX_OUTPUT_BYTES);
                const notices: string[] = [];

                if (resultLimitReached) {
                    const next = Math.min(FIND_MAX_LIMIT, effectiveLimit * 2);

                    notices.push(
                        next > effectiveLimit
                            ? `${effectiveLimit} results limit reached. Use limit=${next} for more, or refine pattern`
                            : `${effectiveLimit} results limit reached (maximum ${FIND_MAX_LIMIT})`,
                    );
                }

                if (truncation.truncated) {
                    notices.push(`${formatSize(MAX_OUTPUT_BYTES)} limit reached`);
                }

                if (listing.truncated) {
                    notices.push(
                        `Directory scan stopped at ${LIST_FILES_MAX_ENTRIES} entries; narrow path`,
                    );
                }

                if (listing.depthTruncated) {
                    notices.push(`Skipped directories deeper than ${FALLBACK_MAX_DEPTH} levels`);
                }

                const output =
                    notices.length > 0
                        ? `${truncation.content}\n\n[${notices.join(". ")}]`
                        : truncation.content;

                return toolText(output);
            },
        }),
    );
}

const grepSchema = obj(
    {
        pattern: str({ description: "Search pattern (regex or literal string)" }),
        path: opt(str({ description: "Directory or file to search (default: current directory)" })),
        glob: opt(
            str({
                description:
                    "Filter files by glob pattern relative to path, e.g. 'src/**/*.ts', '*.ts', or '!*.test.ts'",
            }),
        ),
        ignoreCase: opt(bool({ description: "Case-insensitive search (default: false)" })),
        literal: opt(
            bool({
                description: "Treat pattern as literal string instead of regex (default: false)",
            }),
        ),
        context: opt(
            num({
                description: `Context lines before and after each match (default: 0, max: ${GREP_MAX_CONTEXT})`,
            }),
        ),
        limit: opt(
            num({
                description: `Maximum number of matches to return (default: ${GREP_DEFAULT_LIMIT}, max: ${GREP_MAX_LIMIT})`,
            }),
        ),
    },
    { open: true },
);

interface GrepCandidate {
    fullPath: string;
    displayPath: string;
}

async function readTextFileBounded(
    env: ExecutionEnv,
    fullPath: string,
    remainingBytes: number,
    context: Context,
): Promise<
    | { status: "ok"; text: string; bytesRead: number }
    | { status: "binary"; bytesRead: number }
    | { status: "too_large" }
    | { status: "budget_exceeded" }
    | { status: "error"; error: FileError }
> {
    checkAborted(context);
    const opened = await env.openBinaryReader(fullPath, { noFollow: true }, context);

    if (!opened.ok) {
        if (opened.error.code === "aborted") {
            throw new Error("Operation aborted");
        }

        return { status: "error", error: opened.error };
    }

    const reader = opened.value;

    try {
        const info = await reader.info(context);

        if (!info.ok) {
            if (info.error.code === "aborted") {
                throw new Error("Operation aborted");
            }

            return { status: "error", error: info.error };
        }

        const size = info.value.size;

        if (size === 0) {
            return { status: "ok", text: "", bytesRead: 0 };
        }

        if (size > GREP_MAX_FILE_BYTES) {
            return { status: "too_large" };
        }

        if (size > remainingBytes) {
            return { status: "budget_exceeded" };
        }

        return await readOpenReaderText(reader, size, context);
    } finally {
        await reader.close(context);
    }
}

export function createGrepTool(): ToolRegistration {
    return markReadOnly(
        defineTool({
            name: "grep",
            description: `Search file contents for a regex or literal pattern. Returns matching lines with file paths and line numbers. Respects .gitignore, skips binary files and symlinks. Truncated to ${GREP_DEFAULT_LIMIT} matches or ${MAX_OUTPUT_BYTES / 1024}KB; long lines truncated to ${GREP_MAX_LINE_LENGTH} chars.`,
            parameters: grepSchema,
            replay: "unsafe",
            async execute(args, api, context) {
                checkAborted(context);
                const isLiteral = args.literal === true;
                const compiledPattern = compileSearchPattern(args.pattern, {
                    ignoreCase: args.ignoreCase === true,
                    literal: isLiteral,
                });

                if (!compiledPattern.ok) {
                    return toolError(compiledPattern.error);
                }

                let globMatcher: GlobMatcher | undefined;

                if (args.glob !== undefined && args.glob.trim() !== "") {
                    const compiledGlob = compileGlobMatcher(args.glob, {
                        smartCase: false,
                        allowNegation: true,
                    });

                    if (!compiledGlob.ok) {
                        return toolError(compiledGlob.error);
                    }

                    globMatcher = compiledGlob.match;
                }

                const env = requireEnv(api);
                const targetPath = await resolveSearchPath(env, args.path, context);
                const effectiveLimit = clampLimit(args.limit, GREP_DEFAULT_LIMIT, GREP_MAX_LIMIT);
                const contextLines = clampLimit(args.context, 0, GREP_MAX_CONTEXT, 0);
                const info = await env.fileInfo(targetPath, context);

                if (!info.ok) {
                    if (info.error.code === "aborted") {
                        throw new Error("Operation aborted");
                    }

                    return toolError(formatFileError(info.error, targetPath));
                }

                const candidates: GrepCandidate[] = [];
                let singleFile = false;
                let listingTruncated = false;
                let listingDepthTruncated = false;

                if (info.value.kind === "file") {
                    singleFile = true;

                    if (globMatcher === undefined || globMatcher(info.value.name)) {
                        candidates.push({ fullPath: targetPath, displayPath: info.value.name });
                    }
                } else {
                    let listing: FallbackListing;

                    try {
                        listing = await listEntriesWithFallback(env, targetPath, context);
                    } catch (error) {
                        if (error instanceof FileError && error.code === "aborted") {
                            throw new Error("Operation aborted");
                        }

                        if (error instanceof Error && error.message === "Operation aborted") {
                            throw error;
                        }

                        if (
                            info.value.kind === "symlink" &&
                            error instanceof FileError &&
                            error.code === "not_directory"
                        ) {
                            return toolError(`Refusing to follow symbolic link: ${targetPath}`);
                        }

                        return toolError(formatFileError(error, targetPath));
                    }

                    listingTruncated = listing.truncated;
                    listingDepthTruncated = listing.depthTruncated === true;

                    for (const entry of listing.entries) {
                        if (entry.kind !== "file") {
                            continue;
                        }

                        if (globMatcher !== undefined && !globMatcher(entry.path)) {
                            continue;
                        }

                        const fullPath = getOrThrow(
                            await env.joinPath([targetPath, ...entry.path.split("/")], context),
                        );

                        candidates.push({ fullPath, displayPath: entry.path });
                    }
                }

                const outputLines: string[] = [];
                let outputBytes = 0;
                let matchCount = 0;
                let matchLimitReached = false;
                let linesTruncated = false;
                let skippedLongLines = 0;
                let scannedFiles = 0;
                let scannedBytes = 0;
                let skippedLargeFiles = 0;
                let scanLimitReached = false;
                const scanDeadline = Date.now() + GREP_SCAN_TIMEOUT_MS;

                for (const candidate of candidates) {
                    checkAborted(context);

                    if (
                        matchLimitReached ||
                        scanLimitReached ||
                        outputBytes - 1 > MAX_OUTPUT_BYTES
                    ) {
                        break;
                    }

                    if (
                        scannedFiles >= GREP_MAX_SCANNED_FILES ||
                        scannedBytes >= GREP_MAX_TOTAL_SCANNED_BYTES ||
                        Date.now() > scanDeadline
                    ) {
                        scanLimitReached = true;
                        break;
                    }

                    scannedFiles += 1;
                    const readResult = await readTextFileBounded(
                        env,
                        candidate.fullPath,
                        GREP_MAX_TOTAL_SCANNED_BYTES - scannedBytes,
                        context,
                    );

                    if (readResult.status === "error") {
                        if (singleFile) {
                            return toolError(
                                `Cannot read ${candidate.displayPath}: ${readResult.error.message}`,
                            );
                        }

                        continue;
                    }

                    if (readResult.status === "too_large") {
                        skippedLargeFiles += 1;
                        continue;
                    }

                    if (readResult.status === "budget_exceeded") {
                        scanLimitReached = true;
                        break;
                    }

                    scannedBytes += readResult.bytesRead;

                    if (readResult.status === "binary" || readResult.text.length === 0) {
                        continue;
                    }

                    const lines = readResult.text.split("\n");

                    if (readResult.text.endsWith("\n")) {
                        lines.pop();
                    }

                    const acceptedMatches: number[] = [];

                    for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
                        checkAborted(context);

                        if (Date.now() > scanDeadline) {
                            scanLimitReached = true;
                            break;
                        }

                        const rawLine = lines[lineIdx]!;
                        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

                        if (!isLiteral && line.length > GREP_MAX_REGEX_LINE_CHARS) {
                            skippedLongLines += 1;
                            continue;
                        }

                        if (!compiledPattern.match(line)) {
                            continue;
                        }

                        if (matchCount >= effectiveLimit) {
                            matchLimitReached = true;
                            break;
                        }

                        matchCount += 1;
                        acceptedMatches.push(lineIdx);
                    }

                    if (acceptedMatches.length === 0) {
                        continue;
                    }

                    const acceptedSet = new Set(acceptedMatches);
                    const indicesToEmit = new Set<number>();

                    for (const matchIdx of acceptedMatches) {
                        const start = Math.max(0, matchIdx - contextLines);
                        const end = Math.min(lines.length - 1, matchIdx + contextLines);

                        for (let idx = start; idx <= end; idx++) {
                            indicesToEmit.add(idx);
                        }
                    }

                    const ordered = [...indicesToEmit].sort((a, b) => a - b);

                    for (const idx of ordered) {
                        const rawLine = lines[idx]!;
                        const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
                        const { text: displayLine, wasTruncated } = truncateDisplayLine(cleanLine);

                        if (wasTruncated) {
                            linesTruncated = true;
                        }

                        const isMatch = acceptedSet.has(idx);
                        const formatted = isMatch
                            ? `${candidate.displayPath}:${idx + 1}: ${displayLine}`
                            : `${candidate.displayPath}-${idx + 1}- ${displayLine}`;

                        outputLines.push(formatted);
                        outputBytes += utf8ByteLength(formatted) + 1;

                        if (outputBytes - 1 > MAX_OUTPUT_BYTES) {
                            break;
                        }
                    }
                }

                const notices: string[] = [];

                if (matchCount === 0) {
                    if (skippedLongLines > 0) {
                        notices.push(
                            `Skipped ${skippedLongLines} ${skippedLongLines === 1 ? "line" : "lines"} longer than ${GREP_MAX_REGEX_LINE_CHARS} chars in regex mode; retry with literal: true`,
                        );
                    }

                    if (skippedLargeFiles > 0) {
                        notices.push(
                            `Skipped ${skippedLargeFiles} ${skippedLargeFiles === 1 ? "file" : "files"} larger than ${formatSize(GREP_MAX_FILE_BYTES)}`,
                        );
                    }

                    if (scanLimitReached || listingTruncated) {
                        notices.push(
                            "Search stopped early after hitting scan bounds; narrow path or glob",
                        );
                    }

                    if (listingDepthTruncated) {
                        notices.push(
                            `Skipped directories deeper than ${FALLBACK_MAX_DEPTH} levels`,
                        );
                    }

                    const suffix = notices.length > 0 ? `\n\n[${notices.join(". ")}]` : "";

                    return toolText(`No matches found${suffix}`);
                }

                const truncation = truncateLinesByBytes(outputLines, MAX_OUTPUT_BYTES);

                if (matchLimitReached) {
                    const next = Math.min(GREP_MAX_LIMIT, effectiveLimit * 2);

                    notices.push(
                        next > effectiveLimit
                            ? `${effectiveLimit} matches limit reached. Use limit=${next} for more, or refine pattern`
                            : `${effectiveLimit} matches limit reached (maximum ${GREP_MAX_LIMIT})`,
                    );
                }

                if (truncation.truncated) {
                    notices.push(`${formatSize(MAX_OUTPUT_BYTES)} limit reached`);
                }

                if (linesTruncated) {
                    notices.push(
                        `Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`,
                    );
                }

                if (skippedLongLines > 0) {
                    notices.push(
                        `Skipped ${skippedLongLines} ${skippedLongLines === 1 ? "line" : "lines"} longer than ${GREP_MAX_REGEX_LINE_CHARS} chars in regex mode; retry with literal: true`,
                    );
                }

                if (skippedLargeFiles > 0) {
                    notices.push(
                        `Skipped ${skippedLargeFiles} ${skippedLargeFiles === 1 ? "file" : "files"} larger than ${formatSize(GREP_MAX_FILE_BYTES)}`,
                    );
                }

                if (scanLimitReached || listingTruncated) {
                    notices.push(
                        "Search stopped early after hitting scan bounds; narrow path or glob",
                    );
                }

                if (listingDepthTruncated) {
                    notices.push(`Skipped directories deeper than ${FALLBACK_MAX_DEPTH} levels`);
                }

                const output =
                    notices.length > 0
                        ? `${truncation.content}\n\n[${notices.join(". ")}]`
                        : truncation.content;

                return toolText(output);
            },
        }),
    );
}

export function createReadOnlySearchTools(): ToolRegistration[] {
    return [createFindTool(), createGrepTool(), createLsTool()];
}
