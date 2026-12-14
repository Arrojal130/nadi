import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type {
    ConversationId,
    Cursor,
    EntryId,
    EntryRecord,
    Page,
    Tx,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../../app.ts";
import { readStreamTiming, type TimingFields } from "../../../runtime/timing.ts";
import { cleanDialogueText } from "../../../sessions/lifecycle/titles.ts";
import { generatedImageData } from "../../../sessions/records/entry-format.ts";
import { ArtifactsDoc, type ArtifactMeta } from "../../../storage/docs.ts";

export type GroupArtifact = { roomId: number; id: string; version: number; title: string };
export type GroupActivityTool = {
    name: string;
    label?: string;
    summary?: string;
    durationMs?: number;
    ok: boolean;
    /** A Codemode row's own tool calls, in order: never top-level rows. */
    calls?: GroupActivityTool[];
    /** A Codemode row's script, scanned whole before it is kept; absent when redacted or out of the turn's budget. */
    code?: string;
    /** The script was cut to the turn's code budget, or left out once the budget was spent. */
    codeClipped?: true;
    /** The script looked sensitive, so none of it was kept. */
    codeRedacted?: true;
};
export type GroupActivity = {
    toolCalls: number;
    durationMs?: number;
    tools: GroupActivityTool[];
    artifacts?: GroupArtifact[];
    images?: { roomId: number; entryId: number; file: string }[];
};

const MAX_ROWS = 12;
/** Nested Codemode calls kept across one turn, over all its rows. */
const MAX_NESTED = 24;
/** Codemode script bytes kept across one turn, over all its rows. */
const MAX_CODE_BYTES = 4000;
const PAGE_SIZE = 32;
const MAX_SUMMARY = 80;
const MAX_PREVIEW = 160;

const SENSITIVE_TOOL =
    /(?:^|[_.:/-])(?:secret|secrets|credential|credentials|vault|token|tokens|password|passwd|auth|oauth|apikey|api_key|keychain|codemode)(?:$|[_.:/-])/i;
const SENSITIVE_PATH =
    /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|auth\.json|credentials\.[^\\/]+|secrets?\.[^\\/]+|vault\.[^\\/]+|id_(?:rsa|ed25519|ecdsa|dsa)|[^\\/]+\.(?:pem|key|p12|pfx))$/i;
const SENSITIVE_TEXT = [
    /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/,
    /\b(?:process\.env|os\.environ)\b/i,
    /(?:^|[;&|]\s*)(?:env|printenv|set|export)\b/i,
    /\b[A-Z][A-Z0-9_]{1,}=(?:"[^"]*"|'[^']*'|\S+)/,
    // A quoted header key too: `{"Cookie": "sid=…"}`, `'Authorization': …`.
    /\b(?:authorization|proxy-authorization|x-api-key|x-auth-token|cookie|set-cookie)["']?\s*:/i,
    /(?:^|\s)(?:-H|--header|-u|--user|--token|--api-key|--apikey|--password|--passwd|--secret)\b/i,
    /\b(?:Bearer|Basic|Token)\s+\S+/i,
    /\b(?:sk-|pk_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xox[baprs]-|AIza[0-9A-Za-z_-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.)/,
    /-----BEGIN [^-]*PRIVATE KEY-----/i,
    /[a-z][a-z\d+.-]{0,63}:\/\/[^\s/:@?#<>"']*:[^\s/?#<>"']*@/i,
    /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret|token|authorization)\s*[:=]/i,
];
const CONTROL_CHARS = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
/** Control characters but tabs and line breaks, which a script keeps. */
const CODE_CONTROL_CHARS =
    /[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
/**
 * A sensitive file named anywhere in running text or code (a quoted path, a path segment, an argument), unlike
 * `SENSITIVE_PATH`, which reads one whole path. `secrets.get(` and `vault.read(` count too: when unsure, redact.
 */
const INLINE_SENSITIVE_PATH =
    /(?:^|[\s"'`=(,:[{\\/])(?:\.env(?:\.[\w.-]+)?|auth\.json|credentials\.[\w.-]+|secrets?\.[\w.-]+|vault\.[\w.-]+|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?)(?=$|[\s"'`),;:\]}(\\/])/i;
/** A key file inside quotes or a path: `"server.key"`, `certs/site.pem`. Not `row.key` or `Object.keys(`. */
const INLINE_KEY_FILE = /["'`\\/][^\s"'`\\/]*\.(?:pem|key|p12|pfx)(?=$|["'`\s),;:\]}])/i;
/** A sensitive tool a script calls: `tools.request_secret(`, `tools.vault_read(`. */
const SCRIPT_TOOL = /\btools\.([A-Za-z_$][\w$]*)/g;

const PATH_KEYS = ["path", "file", "filePath", "file_path", "dir", "directory", "folder", "cwd"];
const QUERY_KEYS = ["query", "pattern", "search", "q"];
const URL_KEYS = ["url", "href"];
const COMMAND_KEYS = ["command", "cmd"];
const LABEL_KEYS = ["title", "id", "name", "action", "topic", "symbol"];

type ToolRow = GroupActivityTool;

const collapse = (raw: string) => raw.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();

/** Whether text holds a credential, a secret's name or an environment read (`SENSITIVE_TEXT`), once collapsed. */
export function hasSensitiveText(text: string): boolean {
    const collapsed = collapse(text);

    // `cleanDialogueText` redacts what these miss, such as `db_password=` or `my_token =`.
    return (
        SENSITIVE_TEXT.some((pattern) => pattern.test(collapsed)) ||
        cleanDialogueText(collapsed, collapsed.length) !== collapsed
    );
}

function namesSensitivePath(text: string): boolean {
    return INLINE_SENSITIVE_PATH.test(text) || INLINE_KEY_FILE.test(text);
}

/**
 * Whether a Codemode script may not be kept: read whole, before any clipping, for `SENSITIVE_TEXT` (credentialed URLs
 * included), sensitive files named in its strings or paths, and calls to sensitive tools. Each line is read alone too,
 * so a pattern meant for a line's start still holds.
 */
export function hasSensitiveCode(code: string): boolean {
    const collapsed = collapse(code);

    if (collapsed === "") {
        return false;
    }

    if (hasSensitiveText(collapsed) || namesSensitivePath(collapsed)) {
        return true;
    }

    for (const line of code.split(/\r?\n/)) {
        const trimmed = collapse(line);

        if (trimmed !== "" && SENSITIVE_TEXT.some((pattern) => pattern.test(trimmed))) {
            return true;
        }
    }

    for (const [, name] of collapsed.matchAll(SCRIPT_TOOL)) {
        if (SENSITIVE_TOOL.test(name!)) {
            return true;
        }
    }

    return false;
}

/**
 * A brief's first words for the owner's receipt (at most 160 characters, whitespace collapsed), or undefined when it is
 * empty or might hold something sensitive. Never an answer: callers pass only what was asked.
 */
export function safeBriefPreview(text: string | undefined): string | undefined {
    if (typeof text !== "string") {
        return undefined;
    }

    const collapsed = collapse(text);

    if (collapsed === "" || hasSensitiveText(collapsed) || namesSensitivePath(collapsed)) {
        return undefined;
    }

    if (collapsed.length <= MAX_PREVIEW) {
        return collapsed;
    }

    const cut = collapsed.slice(0, MAX_PREVIEW - 1);
    const end = /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;

    return `${end.trimEnd()}…`;
}

/** The start of `text` that fits in `bytes` of UTF-8, never inside a character. */
function clipBytes(text: string, bytes: number): string {
    let used = 0;
    let end = 0;

    for (const char of text) {
        const size = Buffer.byteLength(char);

        if (used + size > bytes) {
            break;
        }

        used += size;
        end += char.length;
    }

    return text.slice(0, end);
}

function record(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function validTimestamp(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function assistantTimestamp(message: AssistantMessage | undefined): number | undefined {
    return (
        validTimestamp(readStreamTiming(message as TimingFields | undefined)?.endedAt) ??
        validTimestamp(message?.timestamp)
    );
}

function firstString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
    for (const key of keys) {
        const value = obj[key];

        if (typeof value === "string" && value.trim() !== "") {
            return value;
        }
    }

    return undefined;
}

function sanitizeUrl(raw: string): string | undefined {
    const trimmed = raw.trim();

    try {
        const parsed = new URL(trimmed);

        if (parsed.username !== "" || parsed.password !== "") {
            return undefined;
        }

        const path = parsed.pathname === "/" ? "" : parsed.pathname;

        return `${parsed.origin}${path}`;
    } catch {
        return trimmed;
    }
}

function sanitizeSummaryText(raw: string): string | undefined {
    const collapsed = raw.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();

    if (collapsed === "") {
        return undefined;
    }

    if (SENSITIVE_TEXT.some((pattern) => pattern.test(collapsed))) {
        return undefined;
    }

    if (cleanDialogueText(collapsed, collapsed.length) !== collapsed) {
        return undefined;
    }

    if (collapsed.length <= MAX_SUMMARY) {
        return collapsed;
    }

    return `${collapsed.slice(0, MAX_SUMMARY - 1).trimEnd()}…`;
}

/** Concise, safe display summary (<= 80 chars) for a tool call; omits sensitive tools and credential-like args. */
export function safeToolSummary(toolName: string, args: unknown): string | undefined {
    const name = toolName.trim();

    if (name === "" || SENSITIVE_TOOL.test(name)) {
        return undefined;
    }

    const obj = record(args);

    if (obj === undefined) {
        return undefined;
    }

    if (Array.isArray(obj.secrets) && obj.secrets.length > 0) {
        return undefined;
    }

    const path = firstString(obj, PATH_KEYS);

    if (path !== undefined) {
        if (SENSITIVE_PATH.test(path.trim())) {
            return undefined;
        }

        return sanitizeSummaryText(path);
    }

    const query = firstString(obj, QUERY_KEYS);

    if (query !== undefined) {
        return sanitizeSummaryText(query);
    }

    const url = firstString(obj, URL_KEYS);

    if (url !== undefined) {
        const cleanUrl = sanitizeUrl(url);

        return cleanUrl === undefined ? undefined : sanitizeSummaryText(cleanUrl);
    }

    const command = firstString(obj, COMMAND_KEYS);

    if (command !== undefined) {
        return sanitizeSummaryText(command);
    }

    const label = firstString(obj, LABEL_KEYS);

    if (label !== undefined) {
        return sanitizeSummaryText(label);
    }

    return undefined;
}

class TurnActivity {
    readonly #calls = new Map<string, ToolRow>();
    readonly #callAt = new Map<string, number>();
    readonly #artifacts = new Map<string, GroupArtifact>();
    readonly #images: NonNullable<GroupActivity["images"]> = [];
    #firstAt: number | undefined;
    #lastAt: number | undefined;
    /** Every Codemode call inside this turn's rows, shown or not: `toolCalls` counts them. */
    #nestedCalls = 0;
    #nestedKept = 0;
    #codeBytes = 0;

    call(id: string, name: string, args?: unknown, at?: number): void {
        if (!this.#calls.has(id)) {
            const summary = safeToolSummary(name, args);
            const shown = this.#calls.size < MAX_ROWS;

            this.#calls.set(id, {
                name: cleanDialogueText(name, 80),
                ...(summary === undefined ? {} : { summary }),
                ok: false,
                ...(shown && name === "codemode" ? this.#code(record(args)?.code) : {}),
            });
        }

        if (at !== undefined) {
            if (!this.#callAt.has(id)) {
                this.#callAt.set(id, at);
            }

            if (this.#firstAt === undefined || at < this.#firstAt) {
                this.#firstAt = at;
            }
        }
    }

    /** A shown Codemode row's script: whole when safe and within the turn's budget, else cut, or none at all. */
    #code(raw: unknown): Pick<ToolRow, "code" | "codeClipped" | "codeRedacted"> {
        if (typeof raw !== "string") {
            return {};
        }

        const code = raw.replace(/\r\n?/g, "\n").replace(CODE_CONTROL_CHARS, " ").trim();

        if (code === "") {
            return {};
        }

        // The whole script is read before any of it is cut: a secret past the cut still redacts it.
        if (hasSensitiveCode(raw) || hasSensitiveCode(code)) {
            return { codeRedacted: true };
        }

        const left = MAX_CODE_BYTES - this.#codeBytes;
        const size = Buffer.byteLength(code);

        if (size <= left) {
            this.#codeBytes += size;

            return { code };
        }

        const kept = clipBytes(code, left).trimEnd();

        if (kept === "") {
            return { codeClipped: true };
        }

        this.#codeBytes += Buffer.byteLength(kept);

        return { code: kept, codeClipped: true };
    }

    result(message: ToolResultMessage, room: ConversationId, index: Record<string, ArtifactMeta>) {
        const call = this.#calls.get(message.toolCallId);

        if (call === undefined) {
            return;
        }

        call.ok = !message.isError;
        const resultAt = validTimestamp(message.timestamp);

        if (resultAt !== undefined) {
            if (this.#lastAt === undefined || resultAt > this.#lastAt) {
                this.#lastAt = resultAt;
            }

            const startedAt = this.#callAt.get(message.toolCallId);

            if (startedAt !== undefined) {
                call.durationMs = Math.max(0, Math.round(resultAt - startedAt));
            }
        }

        if (message.toolName === "artifact" && call.ok) {
            this.#artifact(message.details, room, message.toolCallId, index);
        }

        const nested = record(message.details)?.calls;

        if (message.toolName === "codemode" && Array.isArray(nested)) {
            const shown = [...this.#calls.keys()].indexOf(message.toolCallId) < MAX_ROWS;

            for (const raw of nested) {
                this.#nested(raw, room, message.toolCallId, shown ? call : undefined, index);
            }
        }
    }

    /** One call a Codemode script made: kept under its row while the turn's budget lasts, always counted. */
    #nested(
        raw: unknown,
        room: ConversationId,
        parentId: string,
        parent: ToolRow | undefined,
        index: Record<string, ArtifactMeta>,
    ) {
        const row = record(raw);

        if (row === undefined || typeof row.id !== "number" || typeof row.name !== "string") {
            return;
        }

        const id = `${parentId}/c${row.id}`;
        const ok = row.status === "ok";

        this.#nestedCalls++;

        if (parent !== undefined && this.#nestedKept < MAX_NESTED) {
            const summary = safeToolSummary(
                row.name,
                typeof row.path === "string" ? { path: row.path } : undefined,
            );
            const durationMs =
                typeof row.durationMs === "number" &&
                Number.isFinite(row.durationMs) &&
                row.durationMs >= 0
                    ? Math.round(row.durationMs)
                    : undefined;

            this.#nestedKept++;
            parent.calls = [
                ...(parent.calls ?? []),
                {
                    name: cleanDialogueText(row.name, 80),
                    ...(summary === undefined ? {} : { summary }),
                    ...(durationMs === undefined ? {} : { durationMs }),
                    ok,
                },
            ];
        }

        // Publication stays exact past the row caps: the native receipt and the index must agree.
        if (row.name === "artifact" && ok) {
            this.#artifact(row.artifact, room, id, index);
        }
    }

    #artifact(
        raw: unknown,
        room: ConversationId,
        callId: string,
        index: Record<string, ArtifactMeta>,
    ) {
        const details = record(raw);

        if (details === undefined || this.#artifacts.size >= MAX_ROWS) {
            return;
        }

        const { id, version, title } = details;

        if (typeof id !== "string" || typeof version !== "number" || typeof title !== "string") {
            return;
        }

        // The native tool's receipt and the publication index must agree. Never read or fall back to latest.
        if (
            Object.hasOwn(index, id) &&
            index[id]!.versions.some((pub) => pub.version === version && pub.callId === callId)
        ) {
            this.#artifacts.set(`${id}@${version}`, {
                roomId: Number(room),
                id,
                version,
                title: cleanDialogueText(title, 120),
            });
        }
    }

    #totalDuration(): number | undefined {
        if (this.#firstAt !== undefined && this.#lastAt !== undefined) {
            return Math.max(0, Math.round(this.#lastAt - this.#firstAt));
        }

        let sum = 0;
        let any = false;

        // A Codemode row's own time covers its nested calls.
        for (const row of this.#calls.values()) {
            if (row.durationMs !== undefined) {
                sum += row.durationMs;
                any = true;
            }
        }

        return any ? sum : undefined;
    }

    image(entry: EntryRecord): void {
        const data = generatedImageData(entry);

        if (data && this.#images.length < MAX_ROWS) {
            this.#images.push({
                roomId: Number(entry.conversationId),
                entryId: Number(entry.id),
                file: data.file,
            });
        }
    }

    summary(): GroupActivity | undefined {
        if (this.#calls.size === 0) {
            return undefined;
        }

        const durationMs = this.#totalDuration();

        return {
            toolCalls: this.#calls.size + this.#nestedCalls,
            ...(durationMs === undefined ? {} : { durationMs }),
            tools: [...this.#calls.values()].slice(0, MAX_ROWS),
            ...(this.#images.length ? { images: this.#images } : {}),
            ...(this.#artifacts.size === 0 ? {} : { artifacts: [...this.#artifacts.values()] }),
        };
    }
}

/** Read just the settled turn, in bounded pages, and retain only display metadata. */
export async function groupActivity(
    app: NadiApp,
    room: ConversationId,
    input: EntryId,
    answer: EntryId,
    context: Context,
): Promise<GroupActivity | undefined> {
    const conversation = await app.conversation(room);
    const index = (await app.harness.snapshot(ArtifactsDoc, room, context))?.items ?? {};

    return turnActivity(room, input, answer, index, (query, cursor) =>
        conversation.entries(query, PAGE_SIZE, cursor, context),
    );
}

/** `groupActivity` inside a commit: a late reply is read and posted in the same transaction. */
export async function groupActivityIn(
    tx: Tx,
    room: ConversationId,
    input: EntryId,
    answer: EntryId,
): Promise<GroupActivity | undefined> {
    const index = (await tx.doc(ArtifactsDoc, room)).items ?? {};

    return turnActivity(room, input, answer, index, (query, cursor) =>
        tx.scanEntries({ conversationId: room, ...query }, PAGE_SIZE, cursor),
    );
}

type TurnQuery = { minEntryId: EntryId; maxEntryId: EntryId; order: "ascending" };

async function turnActivity(
    room: ConversationId,
    input: EntryId,
    answer: EntryId,
    index: Record<string, ArtifactMeta>,
    page: (query: TurnQuery, cursor: Cursor | undefined) => Promise<Page<EntryRecord, Cursor>>,
): Promise<GroupActivity | undefined> {
    const activity = new TurnActivity();
    const query: TurnQuery = {
        minEntryId: (input + 1) as EntryId,
        maxEntryId: answer,
        order: "ascending",
    };
    let cursor: Cursor | undefined;

    do {
        const { items, next } = await page(query, cursor);

        for (const entry of items) {
            if (entry.conversationId !== room) {
                continue;
            }

            activity.image(entry);

            if (entry.kind === "pi.assistant") {
                const message = entry.model?.[0] as AssistantMessage | undefined;
                const callAt = assistantTimestamp(message);

                for (const block of message?.content ?? []) {
                    if (block.type === "toolCall") {
                        activity.call(block.id, block.name, block.arguments, callAt);
                    }
                }
            } else if (entry.kind === "pi.tool-result" && entry.model?.[0] !== undefined) {
                activity.result(entry.model[0] as ToolResultMessage, room, index);
            }
        }

        cursor = next;
    } while (cursor !== undefined);

    return activity.summary();
}
