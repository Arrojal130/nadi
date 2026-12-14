import { excerpt, invalidHandle, MAX_MESSAGE, type HistoryBudget } from "../bounds.ts";
import { openJsonl, type EntryWalk } from "./jsonl-files.ts";
import { JsonlStream, type Line } from "./jsonl-stream.ts";
import { projectName, readChunk } from "../recall.ts";
import type {
    MatchRequest,
    Message,
    ReadPage,
    ReadRequest,
    RecallTurn,
    SearchRequest,
} from "../types.ts";

export type TranscriptMessage = { role: Message["role"]; text: string; at?: number };
export type DecodeMessage = (
    line: string,
    includeToolOutput: boolean,
) => TranscriptMessage | undefined;
export type RecallRecord = RecallTurn | "unreadable" | undefined;
/** null skips the rest of an ineligible file; undefined skips only the current record. */
export type SearchDecoder = (line: Line) => TranscriptMessage | RecallRecord | null;
export type JsonlConnector = {
    fileKey(key: string, includeSubagents?: boolean): string | undefined;
    walk(root: string, args: SearchRequest): EntryWalk;
    message: DecodeMessage;
    recall(line: string, includeSubagents: boolean): RecallRecord;
    searchDecoder?(args: SearchRequest): SearchDecoder;
};

export function parseRecord<T>(line: string): T | undefined {
    try {
        const record = JSON.parse(line) as T;

        return record && typeof record === "object" ? record : undefined;
    } catch {
        return undefined;
    }
}

export type TextBlock = { type?: string; text?: unknown };
const TEXT = new Set(["text"]);

export function textParts(content: unknown, types = TEXT): string[] {
    if (typeof content === "string") {
        return [content];
    }

    if (!Array.isArray(content)) {
        return [];
    }

    return (content as (TextBlock | null)[]).flatMap((part) =>
        part?.type && types.has(part.type) && typeof part.text === "string" ? [part.text] : [],
    );
}

export function textOf(content: unknown, types = TEXT) {
    return textParts(content, types).join("\n");
}

export function recallTurn(
    role: unknown,
    parts: string[],
    timestamp: unknown,
    cwd?: unknown,
): RecallTurn | undefined {
    if (role === "user" || role === "assistant") {
        const at = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;

        return { role, parts, at: Number.isFinite(at) ? at : undefined, project: projectName(cwd) };
    }

    return undefined;
}

export function transcriptMessage(role: string, text: string, timestamp: unknown) {
    if (!text) {
        return undefined;
    }

    const at = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;

    return { role, text, at: Number.isFinite(at) ? at : undefined };
}

export function anchored(message: TranscriptMessage, offset: number): Message {
    return { ...message, anchor: String(offset), offset };
}

function keepTail(rows: Message[], row: Message, capacity: number) {
    rows.push(row);

    if (rows.length > capacity) {
        rows.shift();
    }
}

async function readRange(
    stream: JsonlStream,
    args: ReadRequest,
    decode: DecodeMessage,
): Promise<ReadPage> {
    const messages: Message[] = [];
    const before: Message[] = [];
    const around = args.mode === "around";
    let found = !around;

    stream.seek(around ? 0 : args.offset);

    for await (const { text, start } of stream) {
        const message = decode(text, args.includeToolOutput);

        if (!message) {
            continue;
        }

        const row = { ...anchored(message, start), text: excerpt(message.text, "", MAX_MESSAGE) };

        if (!found && row.anchor !== args.around) {
            keepTail(before, row, Math.floor(args.window / 2));
            continue;
        }

        if (!found) {
            messages.push(...before);
            found = true;
        }

        if (messages.length === args.window) {
            return { messages, truncated: true, nextOffset: start };
        }

        messages.push(row);
    }

    if (!found) {
        throw invalidHandle();
    }

    // A partial oversized line isn't a valid restart position for range mode.
    const nextOffset = stream.unfinished && !stream.dropping ? stream.resumeAt : undefined;

    return { messages, truncated: stream.unfinished || stream.omitted, nextOffset };
}

async function readBookends(
    stream: JsonlStream,
    args: ReadRequest,
    decode: DecodeMessage,
): Promise<ReadPage> {
    const first: Message[] = [];
    const last: Message[] = [];
    const head = Math.ceil(args.window / 2);
    let count = 0;

    for await (const { text, start } of stream) {
        const message = decode(text, args.includeToolOutput);

        if (!message) {
            continue;
        }

        count++;
        const row = { ...anchored(message, start), text: excerpt(message.text, "", MAX_MESSAGE) };

        if (first.length < head + 1) {
            first.push(row);
        }

        if (count > head) {
            keepTail(last, row, args.window - head);
        }
    }

    const clipped = count > args.window;
    const resumeAt = stream.unfinished && !stream.dropping ? stream.resumeAt : undefined;
    const nextOffset = clipped ? first[head]?.offset : resumeAt;

    return {
        messages: first.slice(0, head).concat(last),
        truncated: clipped || stream.unfinished || stream.omitted,
        nextOffset,
    };
}

async function adjacentReply(
    stream: JsonlStream,
    connector: JsonlConnector,
    includeSubagents: boolean,
) {
    for await (const { text } of stream) {
        const row = connector.recall(text, includeSubagents);

        if (stream.omitted || row === "unreadable") {
            return "unverified" as const;
        }

        if (row?.role === "user") {
            return undefined;
        }

        if (row?.parts.some(Boolean)) {
            return row;
        }
    }

    return stream.omitted || stream.unfinished ? ("unverified" as const) : undefined;
}

export async function readJsonlMatch(
    connector: JsonlConnector,
    root: string,
    request: MatchRequest,
    budget: HistoryBudget,
) {
    const { file, info } = await openJsonl(
        root,
        connector.fileKey(request.session, request.includeSubagents),
        budget,
    );

    try {
        const anchor = Number(request.point.anchor);
        const identity = request.point.file;

        if (
            identity?.[0] !== info.dev ||
            identity[1] !== info.ino ||
            !Number.isSafeInteger(anchor) ||
            anchor < 0 ||
            anchor >= info.size
        ) {
            throw invalidHandle();
        }

        const stream = new JsonlStream(file, info.size, budget);

        stream.seek(anchor);
        const line = await stream.readLine();
        const turn =
            line?.start === anchor
                ? connector.recall(line.text, request.includeSubagents)
                : undefined;

        if (!turn || turn === "unreadable") {
            throw invalidHandle();
        }

        const reply = request.direction
            ? undefined
            : await adjacentReply(stream, connector, request.includeSubagents);

        return readChunk(turn, request, reply);
    } finally {
        await file.close();
    }
}

export async function readJsonl(
    connector: JsonlConnector,
    root: string,
    args: ReadRequest,
    budget: HistoryBudget,
) {
    const {
        file,
        info: { size },
    } = await openJsonl(root, connector.fileKey(args.session), budget);

    try {
        if (args.mode === "range" && args.offset > 0 && args.offset < size) {
            const previous = Buffer.alloc(1);

            budget.bytes += (await file.read(previous, 0, 1, args.offset - 1)).bytesRead;

            if (previous[0] !== 10) {
                throw invalidHandle();
            }
        }

        const stream = new JsonlStream(file, size, budget);

        return args.mode === "head_tail"
            ? await readBookends(stream, args, connector.message)
            : await readRange(stream, args, connector.message);
    } finally {
        await file.close();
    }
}
