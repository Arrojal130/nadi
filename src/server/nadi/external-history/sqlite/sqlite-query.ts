import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { changedResolution, excerpt, invalidHandle, MAX_LINE, MAX_MESSAGE } from "../bounds.ts";
import {
    projectName,
    readChunk,
    recallExcerpt,
    recallMatcher,
    recallPoint,
    words,
} from "../recall.ts";
import type {
    Match,
    MatchRequest,
    Message,
    ReadPage,
    ReadRequest,
    RecallTurn,
    SearchPage,
    SearchRequest,
} from "../types.ts";

const SCAN = 300;
const MAX_SESSION = 256;
const SESSION_SOURCES = "('kanban','subagent','tool')";

type SearchPosition = { before?: string; skip: number };
type Layout = ReturnType<typeof sqliteLayout>;
type Row = { id: string; session: string; role: string; content: string; at: number; cron: number };

export function sqliteLayout(db: DatabaseSync, lcm: boolean) {
    // Known local schema contracts; never interpolate names supplied by callers or database rows.
    const id = lcm ? "m.store_id" : "m.id";
    const source = lcm ? "coalesce(m.source, '')" : "s.source";
    const from = lcm ? "messages m" : "messages m JOIN sessions s ON s.id = m.session_id";
    const columns = new Set(
        db
            .prepare("PRAGMA table_info(messages)")
            .all()
            .map(({ name }) => name),
    );
    const sessionColumns = new Set(
        db
            .prepare("PRAGMA table_info(sessions)")
            .all()
            .map(({ name }) => name),
    );
    const active = ["1"];

    if (!lcm && columns.has("active")) {
        active.push("m.active = 1");
    }

    if (!lcm && columns.has("_compressed_summary")) {
        active.push("m._compressed_summary = 0");
    }

    const where = active.join(" AND ");

    db.prepare(
        `SELECT ${id}, m.session_id, m.role, m.content, m.timestamp, ${source} FROM ${from} WHERE ${where} LIMIT 0`,
    ).all();
    db.prepare("SELECT rowid FROM messages_fts LIMIT 0").all();

    return {
        id,
        from,
        source,
        active: where,
        recallAt: recallTimestamp(lcm, columns.has("observed_at")),
        project: !lcm && sessionColumns.has("cwd"),
        lineage: !lcm && sessionColumns.has("parent_session_id"),
    };
}

function visible(layout: Layout, toolOutput: boolean) {
    const roles = toolOutput ? "('user','assistant','tool','toolResult')" : "('user','assistant')";

    return `eh_time() AND ${layout.active} AND m.role IN ${roles} AND m.content <> '' AND substr(CAST(m.content AS BLOB), 1, 1) <> X'00'`;
}

function select(layout: Layout, content: string) {
    return `CAST(${layout.id} AS TEXT) AS id, m.session_id AS session, m.role, ${content} AS content,
        m.timestamp AS at, ${layout.source} = 'cron' AS cron`;
}

function message(row: Row, max: number): Message {
    return {
        anchor: row.id,
        role: row.role,
        text: excerpt(row.content, "", max),
        at: row.at * 1000,
    };
}

const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;

function ftsWords(query: string) {
    return (query.match(WORD) ?? []).slice(0, 24);
}

function foldedWord(word: string) {
    return word.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

function textMatches(text: unknown, words: string[]) {
    if (typeof text !== "string") {
        return 0;
    }

    const remaining = new Set(words.map(foldedWord));

    for (const [token] of text.matchAll(WORD)) {
        remaining.delete(foldedWord(token));

        if (remaining.size === 0) {
            return 1;
        }
    }

    return 0;
}

function searchContent(
    db: DatabaseSync,
    words: string[],
    includeToolOutput: boolean,
    filters: string[],
) {
    if (words.length > 0 && includeToolOutput) {
        return "substr(snippet(messages_fts, 0, '', '', '…', 20), 1, 500)";
    }

    if (words.length > 0) {
        // Legacy FTS can concatenate tool arguments into its content column. Use it only for candidate discovery.
        db.function("eh_search_text", (text) => textMatches(text, words));
        filters.push("eh_search_text(m.content)");
    }

    return "substr(m.content, 1, 500)";
}

function searchRows(db: DatabaseSync, layout: Layout, args: SearchRequest, before?: string) {
    const { from, id, source } = layout;
    const words = ftsWords(args.query);
    const fts = words.map((token) => `"${token}"`).join(" AND ");
    const params: SQLInputValue[] = [];
    const filters = [
        visible(layout, args.includeToolOutput),
        "m.timestamp >= ?",
        "length(CAST(m.session_id AS BLOB)) <= ?",
    ];

    if (args.query && !fts) {
        return [];
    }

    if (fts) {
        filters.unshift("messages_fts MATCH ?");
        params.push(`content: (${fts})`);
    }

    params.push(args.since / 1000, MAX_SESSION);

    if (!args.includeSubagents) {
        filters.push(`${source} NOT IN ${SESSION_SOURCES}`);
    }

    if (args.project) {
        if (!layout.project) {
            // LCM's message archive has no verified cwd field. Do not guess from session IDs.
            return [];
        }

        filters.push("instr(lower(coalesce(s.cwd, '')), ?) > 0");
        params.push(args.project);
    }

    const match = fts ? `JOIN messages_fts ON messages_fts.rowid = ${id}` : "";
    const key = fts ? "messages_fts.rowid" : id;
    const content = searchContent(db, words, args.includeToolOutput, filters);

    if (before !== undefined) {
        filters.push(`${key} < CAST(? AS INTEGER)`);
        params.push(before);
    }

    // Fetch bounded rowid-ordered candidates before ranking. Sorting the entire FTS hit set defeats LIMIT.
    return db
        .prepare(
            `SELECT ${select(layout, content)} FROM ${from} ${match}
        WHERE ${filters.join(" AND ")} ORDER BY ${key} DESC LIMIT ?`,
        )
        .all(...params, SCAN + 1) as Row[];
}

function lineage(db: DatabaseSync, session: string, cache: Map<string, string>) {
    const visited = new Set<string>();
    const parent = db.prepare("SELECT parent_session_id FROM sessions WHERE id = ?");
    let root = session;

    while (!visited.has(root) && visited.size < 24) {
        const cached = cache.get(root);

        if (cached !== undefined) {
            root = cached;
            break;
        }

        visited.add(root);
        const next = parent.get(root)?.parent_session_id;

        if (typeof next !== "string" || next === "") {
            break;
        }

        root = next;
    }

    for (const id of visited) {
        cache.set(id, root);
    }

    return root;
}

function distinctRows(db: DatabaseSync, layout: Layout, rows: Row[]) {
    const cache = new Map<string, string>();
    const seen = new Set<string>();
    const ranked = rows.slice(0, SCAN).sort((a, b) => a.cron - b.cron || b.at - a.at);

    return ranked.filter((row) => {
        const root = layout.lineage ? lineage(db, row.session, cache) : row.session;

        if (seen.has(root)) {
            return false;
        }

        seen.add(root);

        return true;
    });
}

export function searchSqlite(
    db: DatabaseSync,
    layout: Layout,
    args: SearchRequest,
    position?: string,
): SearchPage {
    const { before, skip } = position
        ? (JSON.parse(position) as SearchPosition)
        : { before: undefined, skip: 0 };
    const rows = searchRows(db, layout, args, before);
    const distinct = distinctRows(db, layout, rows);
    const matches: Match[] = distinct
        .slice(skip, skip + args.limit)
        .map((row) => ({ ...message(row, 360), session: row.session }));
    let next: SearchPosition | undefined;

    if (skip + matches.length < distinct.length) {
        next = { before: before ?? nextBoundary(rows[0]), skip: skip + matches.length };
    } else if (rows.length > SCAN) {
        next = { before: rows[SCAN - 1]!.id, skip: 0 };
    }

    return { matches, truncated: next !== undefined, next: next && JSON.stringify(next) };
}

function nextBoundary(first: Row | undefined) {
    // Pin the top of this page on its first continuation; newer appends won't shift its result offsets.
    return first && first.id !== "9223372036854775807" ? String(BigInt(first.id) + 1n) : undefined;
}

type RecallRow = Omit<Row, "content"> & { bytes: number | null; cwd?: string };
type RecallPosition = { view: string; before?: string; omitted?: true };

const contentSize = "CASE WHEN typeof(m.content) = 'text' THEN length(CAST(m.content AS BLOB)) END";

function recallTimestamp(lcm: boolean, hasObservedAt: boolean) {
    if (lcm) {
        // LCM timestamp is its write time, not the date of the original turn.
        return hasObservedAt
            ? "CASE WHEN typeof(m.observed_at) IN ('integer', 'real') AND m.observed_at > 0 AND m.observed_at <= 8640000000000 THEN m.observed_at END"
            : "NULL";
    }

    return "CASE WHEN typeof(m.timestamp) IN ('integer', 'real') THEN m.timestamp END";
}

function recallSelect(layout: Layout) {
    const cwd = layout.project
        ? "CASE WHEN length(CAST(s.cwd AS BLOB)) <= 4096 THEN s.cwd END"
        : "NULL";

    return `CAST(${layout.id} AS TEXT) AS id, m.session_id AS session, m.role, ${layout.recallAt} AS at,
        ${layout.source} = 'cron' AS cron, ${contentSize} AS bytes, ${cwd} AS cwd`;
}

function recallCandidates(db: DatabaseSync, layout: Layout, args: SearchRequest, before?: string) {
    const { id, from, source } = layout;
    const query = words(args.query)
        .map((word) => `"${word}"`)
        .join(" AND ");
    const filters = [
        "eh_time()",
        layout.active,
        "m.role = 'user'",
        "length(CAST(m.session_id AS BLOB)) <= ?",
    ];
    const params: SQLInputValue[] = [MAX_SESSION];
    const fts = args.session === undefined;

    if (fts) {
        filters.push("messages_fts MATCH ?");
        params.push(`content: (${query})`);
    } else {
        filters.push("m.session_id = ?");
        params.push(args.session!);
    }

    if (args.since !== 0) {
        filters.push(`${layout.recallAt} BETWEEN ? AND 8640000000000`);
        params.push(args.since / 1000);
    }

    if (args.project) {
        if (!layout.project) {
            return [];
        }

        filters.push("instr(lower(coalesce(s.cwd, '')), ?) > 0");
        params.push(args.project);
    }

    if (!args.includeSubagents) {
        filters.push(`${source} NOT IN ${SESSION_SOURCES}`);
    }

    const key = fts ? "messages_fts.rowid" : id;
    const join = fts ? `JOIN messages_fts ON messages_fts.rowid = ${id}` : "";

    if (before !== undefined) {
        filters.push(`${key} < CAST(? AS INTEGER)`);
        params.push(before);
    }

    // No text column or JS verifier in this query, including for FTS. Fetch text only for admitted IDs.
    return db
        .prepare(
            `SELECT ${recallSelect(layout)} FROM ${from} ${join}
        WHERE ${filters.join(" AND ")} ORDER BY ${key} DESC LIMIT ?`,
        )
        .all(...params, SCAN + 1) as RecallRow[];
}

function recallText(db: DatabaseSync, layout: Layout) {
    const stmt = db.prepare(`SELECT m.content AS text FROM ${layout.from}
        WHERE m.session_id = ? AND ${layout.id} = CAST(? AS INTEGER)
        AND ${contentSize} BETWEEN 1 AND ? AND substr(CAST(m.content AS BLOB), 1, 1) <> X'00'`);

    return (row: RecallRow): RecallTurn | undefined => {
        const text = stmt.get(row.session, row.id, MAX_LINE)?.text;

        if (typeof text !== "string" || (row.role !== "user" && row.role !== "assistant")) {
            return undefined;
        }

        const at = typeof row.at === "number" ? row.at * 1000 : NaN;

        return {
            role: row.role,
            parts: [text],
            at: Math.abs(at) <= 8.64e15 ? at : undefined,
            project: projectName(row.cwd),
        };
    };
}

function recallRows(
    db: DatabaseSync,
    layout: Layout,
    args: SearchRequest,
    rows: RecallRow[],
    caps: { remaining: number },
    start?: string,
) {
    const match = recallMatcher(args.query);
    const load = recallText(db, layout);
    const seen = new Set<string>();
    const cache = new Map<string, string>();
    const matches: Match[] = [];
    let before = start;
    let omitted = false;
    let visited = 0;

    for (const row of rows.slice(0, SCAN)) {
        const bytes = row.bytes ?? 0;

        if (bytes <= MAX_LINE && bytes > caps.remaining) {
            break;
        }

        before = row.id;
        visited++;

        if (bytes > MAX_LINE) {
            omitted = true;
            continue;
        }

        caps.remaining -= bytes;
        const turn = load(row);
        const focus = turn && match(turn);

        if (!turn || !focus) {
            continue;
        }

        const key =
            args.session === undefined && layout.lineage
                ? lineage(db, row.session, cache)
                : row.session;

        if (args.session === undefined && seen.has(key)) {
            continue;
        }

        seen.add(key);
        matches.push({
            ...message({ ...row, content: "" }, 0),
            at: turn.at,
            text: recallExcerpt(turn, focus),
            session: row.session,
            point: recallPoint(turn, row.id, focus),
        });

        if (matches.length === args.limit) {
            break;
        }
    }

    return { matches, omitted, before, more: visited < rows.length };
}

export function searchSqliteRecall(
    db: DatabaseSync,
    layout: Layout,
    args: SearchRequest,
    view: string,
    caps: { remaining: number },
    position?: string,
): SearchPage {
    const start = position ? (JSON.parse(position) as RecallPosition) : undefined;

    if (start && start.view !== view) {
        throw changedResolution();
    }

    const rows = recallCandidates(db, layout, args, start?.before);
    const {
        matches,
        omitted: pageOmitted,
        before,
        more,
    } = recallRows(db, layout, args, rows, caps, start?.before);

    const omitted = pageOmitted || start?.omitted === true;
    const next = {
        view,
        before,
        omitted: args.session !== undefined && omitted ? true : undefined,
    } satisfies RecallPosition;

    return {
        matches,
        omitted,
        truncated: omitted || more,
        next: more ? JSON.stringify(next) : undefined,
    };
}

function sqliteRecallReply(db: DatabaseSync, layout: Layout, session: string, anchor: string) {
    const rows = db.prepare(`SELECT ${recallSelect(layout)} FROM ${layout.from}
        WHERE m.session_id = ? AND ${layout.id} > CAST(? AS INTEGER) AND eh_time() AND ${layout.active}
        AND (m.role = 'user' OR (m.role = 'assistant' AND ${contentSize} > 0))
        ORDER BY ${layout.id} ASC LIMIT 1`);
    const next = rows.get(session, anchor) as RecallRow | undefined;

    if (!next || next.role === "user") {
        return undefined;
    }

    return recallText(db, layout)(next) ?? ("unverified" as const);
}

export function readSqliteRecall(db: DatabaseSync, layout: Layout, request: MatchRequest) {
    const {
        session,
        point: { anchor },
    } = request;
    const row = db
        .prepare(
            `SELECT ${recallSelect(layout)} FROM ${layout.from}
        WHERE m.session_id = ? AND ${layout.id} = CAST(? AS INTEGER) AND eh_time() AND ${layout.active} AND m.role = 'user'`,
        )
        .get(session, anchor) as RecallRow | undefined;
    const turn = row && recallText(db, layout)(row);

    if (!turn) {
        throw invalidHandle();
    }

    const reply = request.direction ? undefined : sqliteRecallReply(db, layout, session, anchor);

    return readChunk(turn, request, reply);
}

function readSqliteSlice(
    db: DatabaseSync,
    layout: Layout,
    args: ReadRequest,
    offset: number,
    descending: boolean,
    take: number,
) {
    const content = `substr(m.content, 1, ${MAX_MESSAGE})`;

    return db
        .prepare(
            `SELECT ${select(layout, content)} FROM ${layout.from}
        WHERE m.session_id = ? AND ${visible(layout, args.includeToolOutput)}
        ORDER BY ${layout.id} ${descending ? "DESC" : "ASC"} LIMIT ? OFFSET ?`,
        )
        .all(args.session, take, offset) as Row[];
}

function count(db: DatabaseSync, layout: Layout, args: ReadRequest, anchor?: string) {
    const before = anchor === undefined ? "" : ` AND ${layout.id} < CAST(? AS INTEGER)`;
    const params = anchor === undefined ? [args.session] : [args.session, anchor];

    return Number(
        db
            .prepare(
                `SELECT count(*) AS n FROM ${layout.from} WHERE m.session_id = ?
        AND ${visible(layout, args.includeToolOutput)}${before}`,
            )
            .get(...params)?.n,
    );
}

function aroundOffset(db: DatabaseSync, layout: Layout, args: ReadRequest) {
    if (!args.around || !/^\d{1,19}$/.test(args.around)) {
        throw invalidHandle();
    }

    const found = db
        .prepare(
            `SELECT 1 FROM ${layout.from} WHERE m.session_id = ?
        AND ${layout.id} = CAST(? AS INTEGER) AND ${visible(layout, args.includeToolOutput)}`,
        )
        .get(args.session, args.around);

    if (!found) {
        throw invalidHandle();
    }

    return Math.max(0, count(db, layout, args, args.around) - Math.floor(args.window / 2));
}

function numbered(rows: Row[], offset: number) {
    return rows.map((row, index) => ({ ...message(row, MAX_MESSAGE), offset: offset + index }));
}

function bookends(db: DatabaseSync, layout: Layout, args: ReadRequest): ReadPage {
    const first = readSqliteSlice(db, layout, args, 0, false, args.window + 1);

    if (first.length <= args.window) {
        return { messages: numbered(first, 0), truncated: false };
    }

    const head = Math.ceil(args.window / 2);
    const tail = readSqliteSlice(db, layout, args, 0, true, args.window - head).reverse();
    const total = count(db, layout, args);

    return {
        messages: numbered(first.slice(0, head), 0).concat(numbered(tail, total - tail.length)),
        truncated: true,
        nextOffset: head,
    };
}

export function readSqlite(db: DatabaseSync, layout: Layout, args: ReadRequest): ReadPage {
    if (args.mode === "head_tail") {
        return bookends(db, layout, args);
    }

    const offset = args.mode === "around" ? aroundOffset(db, layout, args) : args.offset;
    const rows = readSqliteSlice(db, layout, args, offset, false, args.window + 1);
    const more = rows.length > args.window;

    return {
        messages: numbered(rows.slice(0, args.window), offset),
        truncated: more,
        nextOffset: more ? offset + args.window : undefined,
    };
}
