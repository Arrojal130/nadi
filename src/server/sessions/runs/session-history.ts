/**
 * Session history: read-only cross-chat reads for a bot's own chat in a turn the owner wrote there (`NadiApp.historyCaller`).
 * Who owns a chat comes from what is stored (its bot, fresh anchor, owner-fork marker, room, or the chat it came from),
 * never from live bot state; a record whose owner cannot be told is read by nobody.
 */
import type { Context } from "@earendil-works/chord/context";
import type {
    Conversation,
    ConversationId,
    EntryId,
    EntryRecord,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { BotWorkspaceDoc, chatIsArchived, type SessionMeta } from "../../storage/docs.ts";
import { homePath } from "../../runtime/paths.ts";
import { isBotHomeSession } from "../../nadi/bots/bot-home.ts";
import * as chat from "../../nadi/context/chat-search.ts";
import { clip } from "./fence.ts";
import { openCursor, sealCursor } from "./session-recall.ts";

export type HistoryKind = "chat" | "fresh" | "fork" | "group" | "pi";
export type HistoryArgs = {
    mode: "list" | "page" | "head_tail";
    session?: number;
    from?: "start" | "end";
    cursor?: string;
    limit?: number;
    profile?: string;
    type?: HistoryKind;
    folder?: string;
    organization?: string;
    state?: "working" | "needs approval" | "idle";
    marker?: string;
    size?: "S" | "M" | "L" | "none";
    archived?: "exclude" | "include" | "only";
    since?: number;
    until?: number;
    query?: string;
};
export type Reader = { chat: ConversationId; bot: string; main: boolean; pi: boolean };
type Row = { id: number; meta: SessionMeta; owner: string | null; kind: HistoryKind };

export const RESET_MARK = "[history starts at the last reset; earlier messages are not read]";
const SIZE = { "🟢": "S", "🟠": "M", "🔴": "L" } as const;
const SCAN = { pages: 64, size: 16 };
const denied = () => new Error("No such readable session.");

const UNMARKED = Symbol("unmarked");

/** What a chat's own record says about its bot; `UNMARKED`: ask the chat it came from. */
function markedOwner(app: NadiApp, id: number, meta: SessionMeta) {
    const anchor = meta.profileSession?.anchor;

    if (meta.bot !== undefined) {
        return meta.bot.id;
    }

    if (meta.groupRoom !== undefined) {
        const published = app.openVisibility(id as unknown as ConversationId).groupRoom === true;

        return published ? meta.groupRoom.botId : undefined;
    }

    if (anchor !== undefined) {
        return app.sessionCatalogue()[String(anchor)]?.bot?.id;
    }

    return meta.forkedFrom?.ownerBot?.botId ?? UNMARKED;
}

/** The bot that owns `id` by what is stored; null: an ordinary Pi session; undefined: cannot be told (read by nobody). */
export function historyOwner(app: NadiApp, id: number, depth = 0): string | null | undefined {
    const meta = app.sessionCatalogue()[String(id)];

    if (meta === undefined) {
        // A tombstone keeps a retired anchor's bot; anything else about a deleted source is unknown.
        const gone = app.deletedSession(id as unknown as ConversationId);

        return gone?.bot?.id ?? gone?.botId;
    }

    const marked = markedOwner(app, id, meta);
    const source = meta.botStartedFrom ?? meta.linkedFrom?.id ?? meta.forkedFrom?.id;

    if (marked !== UNMARKED) {
        return marked;
    }

    if (source === undefined) {
        return null;
    }

    return source < id && depth < 64 ? historyOwner(app, source, depth + 1) : undefined;
}

function kindOf(meta: SessionMeta): HistoryKind {
    if (meta.bot !== undefined) {
        return "chat";
    }

    if (meta.profileSession !== undefined) {
        return "fresh";
    }

    if (meta.groupRoom !== undefined) {
        return "group";
    }

    return meta.forkedFrom === undefined ? "pi" : "fork";
}

/** Every chat `reader` may read, newest first: the one list every history mode reads through. */
export function historyCatalogue(
    app: NadiApp,
    reader: Reader,
    owner: Parameters<NadiApp["canOpen"]>[0],
) {
    const rows: Row[] = [];

    for (const [key, meta] of Object.entries(app.sessionCatalogue())) {
        const id = Number(key);
        const conversation = id as unknown as ConversationId;

        if (
            conversation === reader.chat ||
            app.rootOf(conversation) !== conversation ||
            meta.scratch !== undefined ||
            meta.program !== undefined ||
            (meta.routineRun !== undefined && meta.routineRun.admitted !== true) ||
            app.isEvalConversation(conversation) ||
            !app.canOpen(owner, conversation)
        ) {
            continue;
        }

        const by = historyOwner(app, id);
        const mine = reader.main || by === reader.bot || (by === null && reader.pi);

        if (by !== undefined && mine) {
            rows.push({ id, meta, owner: by, kind: kindOf(meta) });
        }
    }

    return rows.sort((a, b) => b.meta.updatedAt - a.meta.updatedAt || b.id - a.id);
}

export function readable(rows: Row[], session: number | undefined) {
    const row = rows.find(({ id }) => id === session);

    if (row === undefined) {
        throw denied();
    }

    return row;
}

const words = (text: string | undefined) => (text ?? "").toLowerCase().split(/\s+/).filter(Boolean);

/** Each row's sidebar folder name, read from its bot chat's folders only when the sidebar lists it there. */
async function organizations(app: NadiApp, rows: Row[], context: Context) {
    const anchors = new Map<string, ConversationId>();
    const names = new Map<number, string>();

    for (const [key, meta] of Object.entries(app.sessionCatalogue())) {
        if (meta.bot !== undefined) {
            anchors.set(meta.bot.id, Number(key) as unknown as ConversationId);
        }
    }

    for (const { id, owner } of rows) {
        const anchor = owner === null ? undefined : anchors.get(owner);

        if (
            anchor !== undefined &&
            isBotHomeSession(app, anchor, id as unknown as ConversationId)
        ) {
            const doc = await app.harness.snapshot(BotWorkspaceDoc, anchor, context);
            const folder = doc?.sessionFolder[String(id)];
            const name = doc?.folders.find((each) => each.id === folder)?.name;

            if (name !== undefined) {
                names.set(id, name);
            }
        }
    }

    return names;
}

type Bots = Map<string, { name: string; retired: boolean }>;
type View = ReturnType<typeof viewOf>;

/** One list row as the reader sees it. */
function viewOf(app: NadiApp, row: Row, bots: Bots, waiting: Set<number>) {
    const { id, meta } = row;
    const conversation = id as unknown as ConversationId;
    const bot = row.owner === null ? undefined : bots.get(row.owner);
    const busy = app.isBusy(conversation) ? "working" : "idle";

    return {
        id,
        title: meta.title ?? "New session",
        type: row.kind,
        bot: bot?.name,
        folder: homePath(app.cwdOf(conversation)),
        state: waiting.has(id) ? "needs approval" : busy,
        archived: chatIsArchived(meta) || bot?.retired === true,
        marker: meta.naming?.status ?? "none",
        size: meta.naming?.effort === undefined ? "none" : SIZE[meta.naming.effort],
        updatedAt: meta.updatedAt,
    };
}

/** Filters on whose and what kind of chat it is. */
function matchesWhose(
    view: View,
    owner: string | null,
    args: HistoryArgs,
    org: string | undefined,
) {
    const profile = args.profile?.toLowerCase();
    const organization = args.organization?.toLowerCase();

    return (
        (profile === undefined || [owner, view.bot?.toLowerCase()].includes(profile)) &&
        (args.type === undefined || view.type === args.type) &&
        (args.folder === undefined || view.folder.includes(args.folder)) &&
        (organization === undefined || org?.toLowerCase() === organization)
    );
}

/** Filters on its state, marker, size, archive, dates and words. */
function matchesState(view: View, args: HistoryArgs) {
    const text = `${view.title} ${view.folder}`.toLowerCase();

    return (
        (args.state === undefined || view.state === args.state) &&
        (args.marker === undefined || view.marker === args.marker) &&
        (args.size === undefined || view.size === args.size) &&
        (args.archived === "include" || view.archived === (args.archived === "only")) &&
        view.updatedAt >= (args.since ?? 0) &&
        view.updatedAt <= (args.until ?? Infinity) &&
        words(args.query).every((word) => text.includes(word))
    );
}

/** `list`: filtered rows, keyset-paged by (updatedAt, id) under a cursor bound to the caller and the filters. */
export async function listHistory(
    app: NadiApp,
    reader: Reader,
    rows: Row[],
    args: HistoryArgs,
    context: Context,
) {
    const { cursor, limit = 20, ...filters } = args;
    const binding = [reader.chat, "list", filters];
    const after =
        cursor === undefined ? undefined : (openCursor(binding, cursor) as [number, number]);
    const waiting = new Set(
        app.approvals.all().map((request) => Number(app.rootOf(request.conversationId))),
    );
    const orgs =
        args.organization === undefined ? undefined : await organizations(app, rows, context);
    const bots: Bots = new Map(
        Object.values(app.sessionCatalogue()).flatMap((meta) =>
            meta.bot === undefined
                ? []
                : [[meta.bot.id, { name: meta.bot.name, retired: meta.archived === true }]],
        ),
    );
    const shown = rows.flatMap((row) => {
        const view = viewOf(app, row, bots, waiting);
        const keep =
            matchesWhose(view, row.owner, args, orgs?.get(row.id)) && matchesState(view, args);

        return keep ? [view] : [];
    });
    const start =
        after === undefined
            ? 0
            : shown.findIndex(
                  ({ updatedAt, id }) =>
                      updatedAt < after[0] || (updatedAt === after[0] && id < after[1]),
              );
    const rest = start < 0 ? [] : shown.slice(start);
    const page = rest.slice(0, Math.max(1, Math.min(limit, 50)));
    const last = page.at(-1);
    const more = rest.length > page.length && last !== undefined;

    return {
        sessions: page,
        ...(more
            ? {
                  more: rest.length - page.length,
                  nextCursor: sealCursor(binding, [last.updatedAt, last.id]),
              }
            : {}),
    };
}

/** The newest reset's entry id (0: the chat's start) and the tip; reset undefined when the bounded scan did not reach it. */
async function located(conversation: Conversation, context: Context) {
    let tip: number | undefined;
    let before: number | undefined;

    for (let pages = 0; pages < SCAN.pages; pages++) {
        const query = before === undefined ? {} : { maxEntryId: (before - 1) as EntryId };
        const page = await conversation.entries(query, SCAN.size, undefined, context);
        const reset = page.items.find((record) => record.kind === "pi.reset");

        tip ??= Number(page.items[0]?.id ?? 0);

        if (reset !== undefined) {
            return { tip, reset: Number(reset.id) };
        }

        if (page.next === undefined || page.items.length === 0) {
            return { tip, reset: 0 };
        }

        before = Number(page.items.at(-1)!.id);
    }

    return { tip: tip ?? 0, reset: undefined };
}

function message(record: EntryRecord, max: number) {
    if (record.kind !== "pi.user" && record.kind !== "pi.assistant") {
        return undefined;
    }

    const item = chat.visibleText(record);

    if (item === undefined) {
        return undefined;
    }

    const text = clip(item.text, max);

    return {
        entryId: item.meta.entryId,
        role: item.meta.kind,
        at: item.meta.at,
        text,
        ...(text === item.text.trim() ? {} : { clipped: true }),
    };
}

type Message = NonNullable<ReturnType<typeof message>>;

/** Up to `limit` messages after the newest reset, from `start` (oldest first) or `end` (newest first). */
type Walk = {
    from: "start" | "end";
    /** The newest reset's entry id: nothing at or before it is read. */
    bound: number;
    /** The last entry a previous page emitted. */
    last: number | undefined;
    limit: number;
    /** Characters per message. */
    max: number;
};

async function walk(
    conversation: Conversation,
    { from, bound, last, limit, max }: Walk,
    context: Context,
) {
    const found: Message[] = [];
    const order = from === "start" ? "ascending" : "descending";
    let edge = last;
    let done = false;

    for (let pages = 0; pages < SCAN.pages && found.length < limit && !done; pages++) {
        const query =
            from === "start"
                ? { order, minEntryId: ((edge ?? bound) + 1) as EntryId }
                : {
                      order,
                      minEntryId: (bound + 1) as EntryId,
                      ...(edge === undefined ? {} : { maxEntryId: (edge - 1) as EntryId }),
                  };
        const page = await conversation.entries(query as never, SCAN.size, undefined, context);

        for (const record of page.items) {
            edge = Number(record.id);
            const item = message(record, max);

            if (item !== undefined) {
                found.push(item);
            }

            if (found.length === limit) {
                break;
            }
        }

        done = page.next === undefined || page.items.length === 0;
    }

    return { found, edge, done: done && (found.length < limit || edge === undefined) };
}

/** `page`: a chat after its newest reset, read on from either end under a cursor bound to caller, chat and end. */
export async function pageHistory(
    conversation: Conversation,
    reader: Reader,
    args: HistoryArgs & { session: number },
    max: number,
    context: Context,
) {
    const from = args.from ?? "start";
    const { tip, reset } = await located(conversation, context);

    if (reset === undefined && from === "start") {
        return {
            session: args.session,
            note: "[start not located within scan limit]",
            messages: [],
        };
    }

    const binding = [reader.chat, "page", args.session, from, from === "start" ? reset : tip];
    const last =
        args.cursor === undefined ? undefined : (openCursor(binding, args.cursor) as number);
    const limit = Math.max(1, Math.min(args.limit ?? 20, 50));
    const { found, edge, done } = await walk(
        conversation,
        { from, bound: reset ?? 0, last, limit, max },
        context,
    );

    return {
        session: args.session,
        ...(reset ? { note: RESET_MARK } : {}),
        messages: found,
        ...(done || edge === undefined ? {} : { nextCursor: sealCursor(binding, edge) }),
    };
}

/** `head_tail`: the first and last five messages after the newest reset, and how many lie between when known. */
export async function headTail(
    conversation: Conversation,
    session: number,
    max: number,
    context: Context,
) {
    const { reset } = await located(conversation, context);
    const range = {
        from: "end" as const,
        bound: reset ?? 0,
        last: undefined,
        limit: SCAN.pages * SCAN.size,
        max,
    };
    const tail = await walk(conversation, range, context);
    const all = tail.found;

    if (reset === undefined || !tail.done) {
        return {
            session,
            note: "[start not located within scan limit]",
            tail: all.slice(0, 5),
            between: "unknown",
        };
    }

    const head = all.slice(-5).reverse();
    const last = all.slice(0, Math.max(0, Math.min(5, all.length - head.length)));

    return {
        session,
        ...(reset ? { note: RESET_MARK } : {}),
        head,
        ...(all.length > 10 ? { between: all.length - 10 } : {}),
        tail: last,
    };
}
