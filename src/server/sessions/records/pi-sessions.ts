/**
 * Pi's sessions from the terminal, to continue in Nadi. Pi keeps each in a JSONL file in its sessions folder
 * (`~/.pi/agent/sessions/`, a folder per project; or the one folder `PI_CODING_AGENT_SESSION_DIR` or `sessionDir` in
 * Pi's settings names), and finds them all with `SessionManager.listAll`, as `pi -r` lists every folder's. Their files
 * are only read, never written: Pi's own loader mends a file whose last line is cut off, and a `pi` still running may be
 * writing that line.
 *
 * A session continues here as a copy of where Pi left it, its current branch. People get every message of it to read,
 * and Pi gets the context Pi itself builds from the file (`buildSessionProjection`): a compaction becomes Pi Durable's,
 * keeping the same messages, and a context edit edits the same message. Pi's system prompt, its extensions' state, and
 * its model changes stay behind; Nadi's prompt and tools apply. Nothing Pi did runs again: a tool call that never
 * finished gets a result saying so (Pi's says "No result provided"). Where Pi would send a tool result whose call is
 * not there (a stray one, or one whose call a context edit took out), Pi Durable leaves it out, as providers refuse it.
 */
import { type FileHandle, open } from "node:fs/promises";
import type { Message } from "@earendil-works/pi-ai";
import {
    buildSessionProjection,
    convertToLlm,
    CURRENT_SESSION_VERSION,
    type FileEntry,
    migrateSessionEntries,
    parseSessionEntries,
    type SessionEntry,
    type SessionHeader,
    sessionEntryToContextMessages,
    type SessionInfo,
    SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
    AssistantEntry,
    CompactionEntry,
    type ContextEdit,
    type ConversationId,
    type EntryId,
    ToolResultEntry,
    type Tx,
    UserEntry,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import type { User } from "../../runtime/config.ts";
import { FROM_PI_ENTRY, type FromPiData } from "./entry-format.ts";
import { HttpError } from "../../runtime/errors.ts";

/** Pi's variable for its sessions folder (`ENV_SESSION_DIR` in its config, which the package does not export). */
const SESSION_DIR_VARIABLE = "PI_CODING_AGENT_SESSION_DIR";
/** How long a list of Pi's sessions answers "is this one of them?" for a preview or a continue after it. */
const FOUND_FOR_MS = 5_000;
/** How many sessions a list holds, newest first: a search looks through them all first. */
const MAX_LISTED = 300;
/** How many of its last messages a session's preview shows. */
const PREVIEW_MESSAGES = 6;
const PREVIEW_TEXT = 600;
const READ_CHUNK = 64 * 1024;
const TAIL_CHUNK = 1024 * 1024;
const LF = 10;
const TITLE_LENGTH = 80;
/** What a tool call that never finished in Pi gets as its result. */
const NOT_RUN = "Not run: the Pi session ended before this call finished.";

/** A message of the copy, in order: what it is, and the entry of Pi's it comes from (none for a result made here). */
export type PiEntry =
    | { kind: "user" | "assistant" | "toolResult"; from?: string; message: Message }
    /** `head`: the first entry of Pi's the compaction keeps, or null when it keeps none. */
    | { kind: "compaction"; from: string; head: string | null; message: Message };

/** A Pi session as it continues here. */
export type PiSession = {
    id: string;
    cwd: string;
    title: string;
    /** Message entries in the file, as `pi -r` counts them: more later means Pi went on in the terminal. */
    count: number;
    model: { provider: string; modelId: string } | null;
    thinkingLevel: string;
    entries: PiEntry[];
    /** Pi's context edits on the current branch: the entry of Pi's they change, and its messages for Pi (none: left out). */
    edits: { target: string; messages: Message[] }[];
};

/** One of Pi's sessions as listed: what Pi says of it, and what a search looks through (lower case). */
type Listed = { info: SessionInfo; words: string };

/** A session file Nadi cannot continue, and why, in words for people. */
export class PiSessionError extends Error {}

/**
 * The entries from the first to `leafId`, along `parentId`. A file whose entries lead back to one already passed is
 * damaged: Pi's own walk along them, which comes next, would never end.
 */
function branchTo(entries: readonly SessionEntry[], leafId: string): SessionEntry[] {
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const path: SessionEntry[] = [];
    const seen = new Set<string>();

    for (
        let entry = byId.get(leafId);
        entry !== undefined;
        entry = entry.parentId === null ? undefined : byId.get(entry.parentId)
    ) {
        if (seen.has(entry.id)) {
            throw new PiSessionError(
                "This Pi session file is damaged: its entries lead in a circle.",
            );
        }

        seen.add(entry.id);
        path.push(entry);
    }

    return path.reverse();
}

/** The first of `sorted` (ascending) at or after `from`, or undefined. */
function firstFrom(sorted: readonly number[], from: number): number | undefined {
    let low = 0;
    let high = sorted.length;

    while (low < high) {
        const middle = (low + high) >> 1;

        if (sorted[middle]! < from) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }

    return sorted[low];
}

/** What an entry of Pi's gives the model, as Pi sends it; Pi's system messages stay behind for Nadi's own. */
function forModel(messages: Parameters<typeof convertToLlm>[0]): Message[] {
    return convertToLlm(messages).filter((message) => message.role !== "system");
}

/** The text of a message's text parts; none for a message without content, which old or edited files can have. */
function textOf(message: Message): string {
    if (typeof message.content === "string") {
        return message.content;
    }

    if (!Array.isArray(message.content)) {
        return "";
    }

    return message.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")
        .trim();
}

/** Parse one complete line, leaving out a partial write or other malformed line as Pi does. */
function parseLine(line: Buffer): FileEntry | undefined {
    try {
        return JSON.parse(line.toString("utf8").trim()) ?? undefined;
    } catch {
        return undefined;
    }
}

/** Read LF-delimited entries, decoding a line only once all its UTF-8 bytes are together. */
async function* entriesFromStart(file: FileHandle, end: number): AsyncGenerator<FileEntry> {
    let rest: Buffer[] = [];

    for (let position = 0; position < end;) {
        const part = Buffer.allocUnsafe(Math.min(READ_CHUNK, end - position));
        const { bytesRead } = await file.read(part, 0, part.length, position);

        if (bytesRead === 0) {
            break;
        }

        const chunk = part.subarray(0, bytesRead);
        let start = 0;

        for (let at = chunk.indexOf(LF); at !== -1; at = chunk.indexOf(LF, start)) {
            const slice = chunk.subarray(start, at);
            const entry = parseLine(rest.length === 0 ? slice : Buffer.concat([...rest, slice]));

            if (entry !== undefined) {
                yield entry;
            }

            rest = [];
            start = at + 1;
        }

        if (start < chunk.length) {
            rest.push(chunk.subarray(start));
        }

        position += bytesRead;
    }

    const entry = rest.length > 0 ? parseLine(Buffer.concat(rest)) : undefined;

    if (entry !== undefined) {
        yield entry;
    }
}

/** Read a session's entries without retaining the whole file as text. */
async function readSessionEntries(file: FileHandle, end: number): Promise<FileEntry[]> {
    const entries: FileEntry[] = [];

    for await (const entry of entriesFromStart(file, end)) {
        entries.push(entry);
    }

    return entries;
}

/** Read LF-delimited lines from the end, last first. */
async function* linesFromEnd(file: FileHandle, position: number): AsyncGenerator<Buffer> {
    // Fragments from later chunks, newest chunk first.
    let rest: Buffer[] = [];

    while (position > 0) {
        const size = Math.min(TAIL_CHUNK, position);
        const part = Buffer.allocUnsafe(size);

        position -= size;

        // The file became shorter while we read it: don't parse bytes the read didn't fill.
        if ((await file.read(part, 0, size, position)).bytesRead < size) {
            throw new PiSessionError("Pi rewrote this session while it was being read. Try again.");
        }

        let end = size;

        for (let at = part.lastIndexOf(LF, end - 1); at !== -1;) {
            const slice = part.subarray(at + 1, end);

            yield rest.length === 0 ? slice : Buffer.concat([slice, ...rest.reverse()]);
            rest = [];
            end = at;
            at = end === 0 ? -1 : part.lastIndexOf(LF, end - 1);
        }

        if (end > 0) {
            rest.push(part.subarray(0, end));
        }
    }

    if (rest.length > 0) {
        yield Buffer.concat(rest.reverse());
    }
}

async function firstEntry(file: FileHandle, end: number): Promise<FileEntry | undefined> {
    for await (const entry of entriesFromStart(file, end)) {
        return entry;
    }

    return undefined;
}

function checkHeader(header: FileEntry | undefined): asserts header is SessionHeader {
    if (header?.type !== "session" || typeof header.id !== "string") {
        throw new PiSessionError("This is not a Pi session file.");
    }

    if ((header.version ?? 1) > CURRENT_SESSION_VERSION) {
        throw new PiSessionError("A newer Pi wrote this session. Update Nadi to continue it.");
    }
}

function sessionTitle(name: string | undefined, first: string): string {
    return name?.trim() || first.split("\n", 1)[0]!.slice(0, TITLE_LENGTH).trim() || "Pi session";
}

type PreviewText = { role: "user" | "assistant"; text: string };
type PiPreview = Pick<PiSession, "id" | "cwd" | "title" | "count" | "model"> & {
    last: PreviewText[];
};

function previewText(message: Message): PreviewText[] {
    if (message.role !== "user" && message.role !== "assistant") {
        return [];
    }

    const text = textOf(message);

    return text === "" ? [] : [{ role: message.role, text: text.slice(0, PREVIEW_TEXT) }];
}

function conversationEntry(entry: SessionEntry): boolean {
    return (
        entry.type === "message" ||
        entry.type === "custom_message" ||
        entry.type === "branch_summary"
    );
}

function modelOf(entry: SessionEntry): PiSession["model"] {
    if (entry.type === "model_change") {
        return { provider: entry.provider, modelId: entry.modelId };
    }

    if (entry.type === "message" && entry.message.role === "assistant") {
        return { provider: entry.message.provider, modelId: entry.message.model };
    }

    return null;
}

function takePreview(last: PreviewText[], entry: SessionEntry): void {
    const remaining = PREVIEW_MESSAGES - last.length;

    if (remaining === 0 || !conversationEntry(entry)) {
        return;
    }

    const texts = forModel(sessionEntryToContextMessages(entry)).flatMap(previewText);

    last.unshift(...texts.slice(-remaining));
}

/**
 * Follow the active branch backwards, keeping only the latest texts and model. Keep scanning for the live message
 * count and title, not the discovery cache's: Pi can append after the list was opened. Parents precede children in Pi's
 * append log. Old formats go through Pi's migration instead of interpreting their entries as if they were current.
 */
async function readPiTail(file: FileHandle, end: number): Promise<PiPreview> {
    const header = await firstEntry(file, end);

    checkHeader(header);

    if ((header.version ?? 1) < CURRENT_SESSION_VERSION) {
        const { id, cwd, title, count, model, entries } = readPiSession(
            await readSessionEntries(file, end),
        );
        const last = entries
            .flatMap((entry) => (entry.kind === "compaction" ? [] : previewText(entry.message)))
            .slice(-PREVIEW_MESSAGES);

        return { id, cwd, title, count, model, last };
    }

    const last: PreviewText[] = [];
    let want: string | null | undefined;
    let name: string | undefined;
    let first = "";
    let count = 0;
    let model: PiSession["model"] = null;

    for await (const line of linesFromEnd(file, end)) {
        const entry = parseLine(line);

        if (entry === undefined || entry.type === "session") {
            continue;
        }

        if (entry.type === "message") {
            count++;
        } else if (entry.type === "session_info") {
            name ??= entry.name ?? "";
        }

        if (want !== undefined && entry.id !== want) {
            continue;
        }

        want = entry.parentId;
        model ??= modelOf(entry);

        if (entry.type === "message" && entry.message.role === "user") {
            first = textOf(entry.message);
        }

        takePreview(last, entry);
    }

    return { id: header.id, cwd: header.cwd, title: sessionTitle(name, first), count, model, last };
}

/** A Pi session's file, read: the conversation on its current branch, and what Pi's context of it is. */
export function readPiSession(input: string | FileEntry[]): PiSession {
    const file = typeof input === "string" ? parseSessionEntries(input) : input;
    const header = file[0];

    checkHeader(header);

    // In memory only: older files get the current format, as Pi gives them when it opens one.
    migrateSessionEntries(file);
    const all = file.slice(1) as SessionEntry[];
    const leaf = all.at(-1);
    const path = leaf === undefined ? [] : branchTo(all, leaf.id);
    const projection = buildSessionProjection(all, leaf?.id);
    const entries: PiEntry[] = [];
    // Where each entry is on the branch, and where those that became messages here are (in order): a compaction finds
    // the first it keeps without a scan, so a file with many compactions reads in time that grows with its length.
    const at = new Map(path.map((entry, index) => [entry.id, index]));
    const copied: number[] = [];
    // Tool calls of the last assistant message without a result yet.
    const open = new Map<string, { name: string; timestamp: number }>();

    const closeOpen = () => {
        for (const [toolCallId, call] of open) {
            entries.push({
                kind: "toolResult",
                message: {
                    role: "toolResult",
                    toolCallId,
                    toolName: call.name,
                    content: [{ type: "text", text: NOT_RUN }],
                    isError: true,
                    timestamp: call.timestamp,
                },
            });
        }

        open.clear();
    };

    for (const [index, entry] of path.entries()) {
        if (entry.type === "compaction") {
            const summary = forModel(sessionEntryToContextMessages(entry))[0];
            const start = at.get(entry.firstKeptEntryId) ?? -1;
            // The first of the kept entries that is a message here, as Pi keeps them up to the compaction.
            const first = start === -1 || start > index ? undefined : firstFrom(copied, start);
            const kept = first === undefined || first >= index ? undefined : path[first];

            if (summary !== undefined) {
                entries.push({
                    kind: "compaction",
                    from: entry.id,
                    head: kept?.id ?? null,
                    message: summary,
                });
            }

            continue;
        }

        if (!conversationEntry(entry)) {
            continue;
        }

        for (const message of forModel(sessionEntryToContextMessages(entry))) {
            if (copied.at(-1) !== index) {
                copied.push(index);
            }

            if (message.role === "toolResult") {
                open.delete(message.toolCallId);
                entries.push({ kind: "toolResult", from: entry.id, message });
                continue;
            }

            closeOpen();

            if (message.role === "assistant") {
                for (const part of message.content) {
                    if (part.type === "toolCall") {
                        open.set(part.id, { name: part.name, timestamp: message.timestamp });
                    }
                }

                entries.push({ kind: "assistant", from: entry.id, message });
            } else if (message.role === "user") {
                entries.push({ kind: "user", from: entry.id, message });
            }
        }
    }

    closeOpen();

    // Where Pi's context of an entry differs from the entry, a context edit changed it: the copy edits it the same way.
    const edits = projection.entries.flatMap(({ sourceEntry, messages }) => {
        if (sourceEntry.type === "compaction") {
            return [];
        }

        const own = forModel(sessionEntryToContextMessages(sourceEntry));
        const seen = forModel(messages);

        return own.length === 0 || JSON.stringify(own) === JSON.stringify(seen)
            ? []
            : [{ target: sourceEntry.id, messages: seen }];
    });
    // As `pi -r` names it: its latest name, or what it was first asked.
    const named = all.findLast((entry) => entry.type === "session_info");
    const firstAsked = path.find(
        (entry) => entry.type === "message" && entry.message.role === "user",
    );
    const firstText = firstAsked?.type === "message" ? textOf(firstAsked.message as Message) : "";
    const title = sessionTitle(named?.type === "session_info" ? named.name : undefined, firstText);

    return {
        id: header.id,
        cwd: header.cwd,
        title,
        count: all.filter((entry) => entry.type === "message").length,
        model: projection.model,
        thinkingLevel: projection.thinkingLevel,
        entries,
        edits,
    };
}

/** Write a Pi session's copy into a new conversation, from its `init`: its messages, then where it came from. */
export async function writePiSession(
    tx: Tx,
    id: ConversationId,
    session: PiSession,
    data: FromPiData,
): Promise<void> {
    const made = new Map<string, EntryId>();

    for (const entry of session.entries) {
        const written =
            entry.kind === "compaction"
                ? await tx.appendEntry(CompactionEntry, id, {
                      model: [entry.message],
                      // A kept entry is written before its compaction, as Pi keeps them.
                      head: entry.head === null ? "self" : made.get(entry.head)!,
                      data: { reason: "threshold" },
                  })
                : entry.kind === "toolResult"
                  ? await tx.appendEntry(ToolResultEntry, id, {
                        model: [entry.message],
                        data: { diagnostics: [] },
                    })
                  : await tx.appendEntry(entry.kind === "user" ? UserEntry : AssistantEntry, id, {
                        model: [entry.message],
                    });

        if (entry.from !== undefined && !made.has(entry.from)) {
            made.set(entry.from, written.id);
        }
    }

    const edits: ContextEdit[] = session.edits.flatMap(({ target, messages }) => {
        const entry = made.get(target);

        if (entry === undefined) {
            return [];
        }

        return [
            messages.length === 0
                ? { target: entry, action: "omit" as const }
                : { target: entry, action: "replace" as const, messages },
        ];
    });

    // Last, after every entry it edits; it adds nothing for Pi itself.
    await tx.appendEntry(id, {
        kind: FROM_PI_ENTRY,
        data,
        ...(edits.length === 0 ? {} : { edits }),
    });
}

/** A Pi session as the list shows it. */
export type PiSessionSummary = {
    path: string;
    title: string;
    cwd: string;
    modified: number;
    messages: number;
    /** The newest session here that continues it, and whether Pi went on in the terminal since. */
    nadi?: { id: number; behind: boolean };
};

/** Finding Pi's sessions, and reading one, for the owner. */
export class PiSessions {
    readonly #app: NadiApp;

    constructor(app: NadiApp) {
        this.#app = app;
    }

    /**
     * The last list, for a few seconds: reading every session's file again for each look, or each letter of a search,
     * is slow with many. It holds the words of every session, so it is let go when its time is up.
     */
    #found: { at: number; list: Promise<Listed[]> } | undefined;

    /**
     * Pi's sessions, newest first, as `pi -r` lists them all, each with what a search looks through, in lower case:
     * made once per list, not for every letter typed. `fresh` reads them again.
     */
    #find(fresh = true): Promise<Listed[]> {
        if (!fresh && this.#found !== undefined && Date.now() - this.#found.at < FOUND_FOR_MS) {
            return this.#found.list;
        }

        let configured: string | undefined;

        try {
            configured = this.#app.settings.getSessionDir();
        } catch {
            // Unreadable settings: Pi's own folder.
        }

        const folder = process.env[SESSION_DIR_VARIABLE] || configured;
        const list = (folder ? SessionManager.listAll(folder) : SessionManager.listAll()).then(
            (infos) =>
                infos.map((info) => {
                    const words = [
                        info.name ?? "",
                        info.cwd,
                        info.firstMessage,
                        info.allMessagesText,
                    ]
                        .join("\n")
                        .toLowerCase();

                    // Kept once, as the search's words: a session's whole text is the bulk of the list.
                    info.allMessagesText = "";

                    return { info, words };
                }),
        );
        const found = { at: Date.now(), list };

        this.#found = found;
        setTimeout(() => {
            if (this.#found === found) {
                this.#found = undefined;
            }
        }, FOUND_FOR_MS).unref();
        // A list that failed is not kept.
        list.catch(() => {
            if (this.#found === found) {
                this.#found = undefined;
            }
        });

        return list;
    }

    /** The newest session here that continues each of Pi's, by its id. */
    #continued(): Map<string, { id: number; count: number }> {
        const found = new Map<string, { id: number; count: number }>();

        // Newest first: the first one seen of each is the one to open.
        for (const session of this.#app.sessions()) {
            const from = this.#app.sessionMeta(session.id as unknown as ConversationId)?.fromPi;

            if (from !== undefined && !found.has(from.session)) {
                found.set(from.session, { id: session.id, count: from.count });
            }
        }

        return found;
    }

    #requireOwner(user: User): void {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can continue Pi's sessions here.");
        }
    }

    /** Pi's sessions on this machine, newest first; with `query`, those whose title, folder, or words have it. */
    async list(user: User, query = ""): Promise<{ sessions: PiSessionSummary[] }> {
        this.#requireOwner(user);
        const continued = this.#continued();
        const needle = query.trim().toLowerCase();
        // Opening the list reads it again; a search narrows the one just read.
        const found = (await this.#find(needle === ""))
            .filter((each) => needle === "" || each.words.includes(needle))
            .map((each) => each.info);

        return {
            sessions: found.slice(0, MAX_LISTED).map((info) => {
                const continuedSession = continued.get(info.id);
                const first = info.firstMessage.split("\n")[0]!.slice(0, TITLE_LENGTH).trim();

                return {
                    path: info.path,
                    title: info.name ?? (first || "Pi session"),
                    cwd: info.cwd,
                    modified: info.modified.getTime(),
                    messages: info.messageCount,
                    ...(continuedSession === undefined
                        ? {}
                        : {
                              nadi: {
                                  id: continuedSession.id,
                                  behind: info.messageCount > continuedSession.count,
                              },
                          }),
                };
            }),
        };
    }

    /** Open only a file Pi lists, using the list for access, not for current preview metadata. */
    async #reading<T>(
        user: User,
        path: string,
        read: (file: FileHandle, end: number) => Promise<T>,
    ): Promise<T> {
        this.#requireOwner(user);

        const listed = async (fresh: boolean) =>
            (await this.#find(fresh)).some((each) => each.info.path === path);

        // The list the sheet just showed, or, for a session new since, the list as it is now.
        if (!(await listed(false)) && !(await listed(true))) {
            throw new HttpError(404, "Pi has no such session. It may have been deleted.");
        }

        try {
            const file = await open(path, "r");

            try {
                return await read(file, (await file.stat()).size);
            } finally {
                await file.close();
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
                throw new HttpError(404, "Pi has no such session. It may have been deleted.");
            }

            if (error instanceof PiSessionError) {
                throw new HttpError(400, error.message);
            }

            throw error;
        }
    }

    /** One of Pi's sessions, read for continuation. It retains parsed entries, not a second copy as text. */
    async read(user: User, path: string): Promise<PiSession> {
        return this.#reading(user, path, async (file, end) =>
            readPiSession(await readSessionEntries(file, end)),
        );
    }

    /** One of Pi's sessions, to decide whether to continue it: where it worked, and its last messages. */
    async preview(user: User, path: string) {
        const session = await this.#reading(user, path, readPiTail);
        const continuedSession = this.#continued().get(session.id);
        let cwdExists = true;

        try {
            this.#app.workspace.checkDirectory(session.cwd);
        } catch {
            cwdExists = false;
        }

        const { model, last } = session;
        const modelHere =
            model !== null &&
            this.#app.models
                .getAvailableSnapshot()
                .some((each) => each.provider === model.provider && each.id === model.modelId);

        return {
            path,
            title: session.title,
            cwd: session.cwd,
            cwdExists,
            messages: session.count,
            model: model === null ? null : `${model.provider}/${model.modelId}`,
            modelHere,
            last,
            ...(continuedSession === undefined
                ? {}
                : {
                      nadi: {
                          id: continuedSession.id,
                          behind: session.count > continuedSession.count,
                      },
                  }),
        };
    }
}
