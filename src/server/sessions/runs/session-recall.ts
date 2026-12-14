/** Read-only originals. A cursor resumes a bounded walk; it never grants access to a session. */
import { createHmac, randomBytes } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type {
    Conversation,
    ConversationId,
    EntryId,
    EntryRecord,
} from "@earendil-works/pi-durable";
import * as chat from "../../nadi/context/chat-search.ts";

export type RecallRequest = {
    mode: "search" | "read";
    session?: number;
    query?: string;
    cursor?: string;
    entryId?: number;
    offset?: number;
    limit?: number;
    budget: number;
    context: Context;
};

type Source = {
    botId: ConversationId;
    ids: number[];
    open: (id: number) => Promise<Conversation>;
    frame: (data: unknown) => string;
};

export const unavailable = () => new Error("No such readable message.");
const expired = () => new Error("Invalid or expired cursor. Start the search again.");

async function exact(source: Source, args: RecallRequest) {
    const { session, entryId } = args;

    if (session === undefined || entryId === undefined || !source.ids.includes(session)) {
        throw unavailable();
    }

    const conversation = await source.open(session);

    for await (const item of chat.recent(conversation, { entryId }, args.context)) {
        if (item.meta.kind !== "toolResult") {
            return chat.readPage(conversation.id, item, args, args.budget, source.frame);
        }
    }

    throw unavailable();
}

// A client-supplied entry bound could skip a reset. Authenticate only positions we reached
// from the tip; expire them on restart or any change to the partly scanned transcript.
const key = randomBytes(32);

type Position = { session: number; tip?: number; before?: number };

function encode(position: Position | undefined, bot: ConversationId, query: string) {
    if (!position) {
        return null;
    }

    const { session, tip = 0, before = 0 } = position;
    const body = [session, tip, before].join(".");
    const tag = createHmac("sha256", key)
        .update(JSON.stringify([bot, query, body]))
        .digest("base64url");

    return body + "." + tag;
}

function resume(source: Source, cursor: string | undefined, query: string) {
    if (cursor === undefined) {
        const session = source.ids[0];

        return session === undefined ? undefined : { session };
    }

    const [session = 0, tip = 0, before = 0] = cursor.split(".", 3).map(Number);
    const position = { session, tip, before };

    if (encode(position, source.botId, query) !== cursor || !source.ids.includes(session)) {
        throw expired();
    }

    return position;
}

/** A history position, sealed to what it was made for (`binding`: caller, mode, chat or filters); restart expires it. */
export function sealCursor(binding: unknown, position: unknown): string {
    const body = Buffer.from(JSON.stringify(position)).toString("base64url");
    const tag = createHmac("sha256", key)
        .update(JSON.stringify(["history", binding, body]))
        .digest("base64url");

    return `${body}.${tag}`;
}

export function openCursor(binding: unknown, cursor: string): unknown {
    const [body = ""] = cursor.split(".", 1);
    let position: unknown;

    try {
        position = JSON.parse(Buffer.from(body, "base64url").toString());
    } catch {
        throw expired();
    }

    if (sealCursor(binding, position) !== cursor) {
        throw expired();
    }

    return position;
}

async function batch(conversation: Conversation, position: Position, context: Context) {
    const { tip, before } = position;

    if (before) {
        const newest = await conversation.entries({}, 1, undefined, context);

        if (Number(newest.items[0]?.id) !== tip) {
            throw expired();
        }
    }

    const query = before ? { maxEntryId: (before - 1) as EntryId } : {};

    return conversation.entries(query, 16, undefined, context);
}

function hit(record: EntryRecord, sessionId: number, words: string[]) {
    if (record.kind !== "pi.user" && record.kind !== "pi.assistant") {
        return undefined;
    }

    const item = chat.visibleText(record);

    if (item && chat.matches(item.text, words)) {
        return { sessionId, ...item.meta, snippet: chat.around(item.text, words) };
    }

    return undefined;
}

type Hit = NonNullable<ReturnType<typeof hit>>;

// Count physical pages, not matches: even empty sessions and bookkeeping cost a page.
async function* scan(source: Source, args: RecallRequest, words: string[]) {
    let position: Position | undefined = resume(source, args.cursor, args.query ?? "");
    let index = position ? source.ids.indexOf(position.session) : 0;

    for (let pages = 0; pages < 8 && position; pages++) {
        const session: number = position.session;
        const conversation = await source.open(session);
        const page = await batch(conversation, position, args.context);
        const tip: number = position.tip || Number(page.items[0]?.id);
        const next = source.ids[index + 1];
        const reset = page.items.findIndex((record) => record.kind === "pi.reset");
        const records = reset < 0 ? page.items : page.items.slice(0, reset);
        const finished = reset >= 0 || page.next === undefined;
        const following = next === undefined ? undefined : { session: next };

        if (!records.length) {
            position = following;
            yield { position };
        }

        for (const record of records) {
            position =
                finished && record === records.at(-1)
                    ? following
                    : { session, tip, before: Number(record.id) };
            yield { position, match: hit(record, session, words) };
        }

        if (finished) {
            index++;
        }
    }
}

export async function recallSessions(source: Source, args: RecallRequest) {
    if (args.mode === "read") {
        return exact(source, args);
    }

    const query = args.query ?? "";
    const words = chat.searchWords(query);
    const hits: Hit[] = [];
    const after: (Position | undefined)[] = [];
    let next: Position | undefined;

    for await (const step of scan(source, args, words)) {
        next = step.position;

        if (step.match) {
            hits.push(step.match);
            after.push(next);

            if (hits.length === Math.min(args.limit ?? 10, 30)) {
                break;
            }
        }
    }

    for (;;) {
        const result = source.frame({ hits, nextCursor: encode(next, source.botId, query) });

        if (Buffer.byteLength(result) <= args.budget) {
            return result;
        }

        if (hits.length <= 1) {
            throw new Error("Not enough room for a session page.");
        }

        hits.pop();
        next = after[hits.length - 1];
    }
}
