import {
    parseRecord,
    recallTurn,
    textParts,
    textOf,
    transcriptMessage,
    type JsonlConnector,
    type SearchDecoder,
} from "../jsonl/jsonl-reader.ts";
import { piFile, piWalk } from "../jsonl/pi-files.ts";
import type { SearchRequest } from "../types.ts";

// Some Pi versions explicitly mark children; ordinary forks just have parentSession, and aren't necessarily subagents.
type Header = { type?: string; cwd?: string; subagent?: boolean; source?: string };
type Entry = { type?: string; timestamp?: unknown; message?: { role?: string; content?: unknown } };

function piMessage(line: string, includeToolOutput: boolean) {
    const record = parseRecord<Entry>(line);
    const role = record?.message?.role;

    if (
        record?.type !== "message" ||
        (role !== "user" && role !== "assistant" && (!includeToolOutput || role !== "toolResult"))
    ) {
        return undefined;
    }

    return transcriptMessage(role, textOf(record.message?.content), record.timestamp);
}

function piRecall(line: string, _includeSubagents: boolean, cwd?: string) {
    const record = parseRecord<Entry>(line);

    if (!record) {
        return "unreadable" as const;
    }

    if (record.type !== "message") {
        return undefined;
    }

    return typeof record.message?.role === "string"
        ? recallTurn(record.message.role, textParts(record.message.content), record.timestamp, cwd)
        : ("unreadable" as const);
}

function eligible(header: Header | undefined, args: SearchRequest) {
    return (
        header?.type === "session" &&
        typeof header.cwd === "string" &&
        header.cwd.toLowerCase().includes(args.project) &&
        (args.includeSubagents || (header.subagent !== true && header.source !== "subagent"))
    );
}

function piSearchDecoder(args: SearchRequest): SearchDecoder {
    let eligibleSession = false;
    let cwd: string | undefined;

    return ({ text, start }) => {
        if (start === 0) {
            const header = parseRecord<Header>(text);

            eligibleSession = eligible(header, args);
            cwd = header?.cwd;

            return eligibleSession ? undefined : null;
        }

        if (!eligibleSession) {
            return null;
        }

        return args.userTurnsOnly
            ? piRecall(text, args.includeSubagents, cwd)
            : piMessage(text, args.includeToolOutput);
    };
}

export const pi: JsonlConnector = {
    fileKey: piFile,
    walk: (root, args) => piWalk(root, args.project),
    message: piMessage,
    recall: piRecall,
    searchDecoder: piSearchDecoder,
};
