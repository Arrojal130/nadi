import {
    directoryEntries,
    EntryWalk,
    jsonlCandidate,
    safeKey,
    safeName,
} from "../jsonl/jsonl-files.ts";
import {
    parseRecord,
    recallTurn,
    transcriptMessage,
    type JsonlConnector,
} from "../jsonl/jsonl-reader.ts";

type GeminiRecord = { type?: string; content?: unknown; created_at?: unknown };

function transcriptKey(key: string) {
    return safeKey(key, [key]) ? `${key}/.system_generated/logs/transcript.jsonl` : undefined;
}

async function* transcripts(root: string, project: string) {
    if (project) {
        return; // Gemini transcripts do not provide cwd.
    }

    for await (const item of directoryEntries(root)) {
        yield item.isDirectory() && safeName(item.name) ? item.name : undefined;
    }
}

function geminiMessage(line: string, includeToolOutput: boolean) {
    const record = parseRecord<GeminiRecord>(line);

    if (!record || typeof record.content !== "string") {
        return undefined;
    }

    switch (record.type) {
        case "USER_INPUT":
            return transcriptMessage("user", record.content, record.created_at);
        case "PLANNER_RESPONSE":
            return transcriptMessage("assistant", record.content, record.created_at);
        case "GENERIC":
            return includeToolOutput
                ? transcriptMessage("toolResult", record.content, record.created_at)
                : undefined;
        default:
            return undefined;
    }
}

function geminiRecall(line: string) {
    const record = parseRecord<GeminiRecord>(line);

    if (!record) {
        return "unreadable" as const;
    }

    const role =
        record.type === "USER_INPUT"
            ? "user"
            : record.type === "PLANNER_RESPONSE"
              ? "assistant"
              : undefined;
    const parts = typeof record.content === "string" ? [record.content] : [];

    return recallTurn(role, parts, record.created_at);
}

export const gemini: JsonlConnector = {
    fileKey: transcriptKey,
    walk: (root, args) =>
        new EntryWalk(transcripts(root, args.project), (key, since) => {
            const file = transcriptKey(key);

            return file ? jsonlCandidate(root, file, since, key) : Promise.resolve(undefined);
        }),
    message: geminiMessage,
    recall: geminiRecall,
    searchDecoder:
        (args) =>
        ({ text }) => {
            if (args.project) {
                return null;
            }

            return args.userTurnsOnly
                ? geminiRecall(text)
                : geminiMessage(text, args.includeToolOutput);
        },
};
