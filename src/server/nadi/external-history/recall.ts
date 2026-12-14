import { createHash } from "node:crypto";
import { cutWhole } from "../../sessions/records/cut.ts";
import { HttpError } from "../../runtime/errors.ts";
import { invalidHandle, MAX_MESSAGE } from "./bounds.ts";
import type {
    Focus,
    HistorySource,
    MatchPage,
    MatchRequest,
    RecallPoint,
    RecallTurn,
    Resolution,
} from "./types.ts";

const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;

export function words(query: string) {
    return query.match(WORD) ?? [];
}

function fold(word: string) {
    return word.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

function partFocus(part: string, remaining: Set<string>, wanted: Set<string>, offset: number) {
    let first: Focus | undefined;

    for (const token of part.matchAll(WORD)) {
        const key = fold(token[0]);

        if (wanted.has(key)) {
            remaining.delete(key);
            const start = offset + token.index;

            first ??= { start, end: start + token[0].length, literal: false };
        }

        if (!remaining.size) {
            break;
        }
    }

    return first;
}

function literalAt(part: string, query: string) {
    let index = part.indexOf(query);

    while (index >= 0) {
        const before = part.slice(Math.max(0, index - 2), index);
        const after = part.slice(index + query.length, index + query.length + 2);
        const leftWord = WORD_CHAR.test([...before].at(-1) ?? "");
        const rightWord = WORD_CHAR.test([...after][0] ?? "");

        if (!leftWord && !rightWord) {
            break;
        }

        index = part.indexOf(query, index + 1);
    }

    return index;
}

export function recallMatcher(query: string) {
    const wanted = new Set(words(query).map(fold));

    return ({ parts }: RecallTurn): Focus | undefined => {
        const remaining = new Set(wanted);
        let first: Focus | undefined;
        let offset = 0;

        for (const part of parts) {
            if (remaining.size) {
                const one = partFocus(part, remaining, wanted, offset);

                first ??= one;
            }

            if (!remaining.size && query) {
                const index = literalAt(part, query);

                if (index >= 0) {
                    const start = offset + index;

                    return { start, end: start + query.length, literal: true };
                }
            }

            offset += part.length + 1;
        }

        return remaining.size === 0 ? first : undefined;
    };
}

export function projectName(cwd: unknown) {
    if (typeof cwd === "string") {
        const last = cwd
            .replace(/[/\\]+$/, "")
            .split(/[/\\]/)
            .at(-1);

        return last ? cutWhole(last.replace(/[\p{Cc}\p{Cf}]/gu, ""), 64) || undefined : undefined;
    }

    return undefined;
}

function digest({ role, parts, at }: RecallTurn) {
    return createHash("sha256")
        .update(JSON.stringify([role, parts, at]))
        .digest("base64url");
}

export function recallPoint(turn: RecallTurn, anchor: string, focus: Focus): RecallPoint {
    return { anchor, focus, digest: digest(turn), project: turn.project };
}

function safeStart(text: string, start: number) {
    return /[\uDC00-\uDFFF]/.test(text.charAt(start)) ? start + 1 : start;
}

export function recallExcerpt({ parts }: RecallTurn, focus: Focus) {
    const text = parts.join("\n");
    const start = safeStart(text, Math.max(0, focus.start - 90));

    return cutWhole(text.slice(start), 360);
}

function breaks(parts: string[], start: number, end: number) {
    let offset = 0;
    const result: number[] = [];

    for (const part of parts.slice(0, -1)) {
        offset += part.length;

        if (offset >= start && offset < end) {
            result.push(offset);
        }

        offset++;
    }

    return result;
}

export function fencedRecall(value: unknown) {
    // JSON decoding recovers literal '<'; no embedded record can close the outer fence.
    return `<external_history>\n${JSON.stringify(value).replaceAll("<", "\\u003c")}\n</external_history>`;
}

export const recallBytes = (value: unknown) => Buffer.byteLength(fencedRecall(value));

export function matchMetadata(source: HistorySource, resolution: Resolution) {
    return {
        source: source.id,
        coverage: source.harness === "gemini-jsonl" ? "partial" : undefined,
        harness: source.harness,
        ...resolution,
    };
}

export function matchPageBudget(
    request: MatchRequest,
    source: HistorySource,
    resolution: Resolution,
) {
    // A nonempty page and its metadata share the outer object and fence; only the joining comma is new.
    const overhead = recallBytes(matchMetadata(source, resolution)) - recallBytes({}) + 1;

    return { ...request, limit: request.limit - overhead };
}

function chunkBounds(text: string, request: MatchRequest, take: number) {
    const direction = request.direction;
    const focus = request.point.focus;

    if (direction && "before" in direction) {
        const end = direction.before;

        return [safeStart(text, Math.max(0, end - take)), end] as const;
    }

    const padding = Math.min(Math.floor(take / 5), Math.max(0, take - (focus.end - focus.start)));
    const start = direction ? direction.from : Math.max(0, focus.start - padding);
    const safe = safeStart(text, start);

    return [safe, safe + cutWhole(text.slice(safe), take).length] as const;
}

function chunkPage(turn: RecallTurn, text: string, request: MatchRequest, take: number): MatchPage {
    const [start, end] = chunkBounds(text, request, take);
    const focus = request.point.focus;

    if (
        start >= end ||
        end > text.length ||
        (!request.direction && (start > focus.start || end < focus.end))
    ) {
        throw new HttpError(
            413,
            "The external history match does not fit within the requested bounds.",
        );
    }

    return {
        role: "user",
        at: turn.at,
        project: turn.project ?? request.point.project,
        focus,
        chunk: {
            text: text.slice(start, end),
            start,
            end,
            length: text.length,
            breaks: breaks(turn.parts, start, end),
        },
        previousChunkEnd: start > 0 ? start : undefined,
        nextChunkStart: end < text.length ? end : undefined,
    };
}

function checkPoint(turn: RecallTurn, request: MatchRequest, text: string) {
    const direction = request.direction;
    const at = direction && ("before" in direction ? direction.before : direction.from);

    if (
        turn.role !== "user" ||
        digest(turn) !== request.point.digest ||
        (at !== undefined && (at > text.length || safeStart(text, at) !== at))
    ) {
        throw invalidHandle();
    }
}

export function readChunk(
    turn: RecallTurn,
    request: MatchRequest,
    context?: RecallTurn | "unverified",
) {
    const text = turn.parts.join("\n");
    const minimum = request.direction ? 2 : request.point.focus.end - request.point.focus.start;

    checkPoint(turn, request, text);

    for (
        let take = MAX_MESSAGE;
        take >= minimum;
        take = take === minimum ? 0 : Math.max(minimum, Math.floor(take * 0.75))
    ) {
        const page = chunkPage(turn, text, request, take);

        if (!request.direction) {
            addReply(page, context, request.limit);
        }

        if (recallBytes(page) <= request.limit) {
            return page;
        }
    }

    throw new HttpError(413, "The external history match does not fit within maxBytes.");
}

function addReply(page: MatchPage, context: RecallTurn | "unverified" | undefined, limit: number) {
    if (context === undefined || context === "unverified") {
        page.replyStatus = context === undefined ? "none" : "unverified";

        return;
    }

    const text = context.parts.join("\n");
    const clip = cutWhole(text, MAX_MESSAGE);

    page.replyStatus = "found";
    page.reply = {
        text: clip,
        at: context.at,
        clipped: clip.length < text.length,
        breaks: breaks(context.parts, 0, clip.length),
    };

    if (recallBytes(page) > limit) {
        delete page.reply;
        page.replyStatus = "unverified";
    }
}
