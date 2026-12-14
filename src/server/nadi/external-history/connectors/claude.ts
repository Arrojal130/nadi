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
    textParts,
    textOf,
    transcriptMessage,
    type JsonlConnector,
    type SearchDecoder,
    type TextBlock,
} from "../jsonl/jsonl-reader.ts";
import { join } from "node:path";
import type { SearchRequest } from "../types.ts";

type ClaudeBlock = TextBlock & { content?: unknown };
type ClaudeRecord = {
    type?: string;
    timestamp?: unknown;
    cwd?: unknown;
    isSidechain?: boolean;
    message?: { role?: string; content?: unknown };
};

function claudeFile(key: string, includeSubagents = true) {
    const parts = key.split("/");
    const hasSessionLayout =
        parts.length === 2 || (includeSubagents && parts.length === 4 && parts[2] === "subagents");

    return hasSessionLayout && safeKey(key, parts) && key.endsWith(".jsonl") ? key : undefined;
}

async function* subagentFiles(root: string, session: string) {
    const dir = `${session}/subagents`;

    for await (const item of directoryEntries(join(root, dir))) {
        yield item.isFile() ? claudeFile(`${dir}/${item.name}`) : undefined;
    }
}

async function* projectFiles(root: string, project: string, includeSubagents: boolean) {
    for await (const item of directoryEntries(join(root, project))) {
        const key = `${project}/${item.name}`;

        yield item.isFile() ? claudeFile(key) : undefined;

        if (includeSubagents && item.isDirectory() && safeName(item.name)) {
            yield* subagentFiles(root, key);
        }
    }
}

async function* claudeFiles(root: string, args: SearchRequest) {
    const encodedProject = args.project.replace(/[/\\]/g, "-");

    for await (const item of directoryEntries(root)) {
        yield undefined;

        if (
            item.isDirectory() &&
            safeName(item.name) &&
            item.name.toLowerCase().includes(encodedProject)
        ) {
            yield* projectFiles(root, item.name, args.includeSubagents);
        }
    }
}

function userMessage(record: ClaudeRecord, content: unknown, includeToolOutput: boolean) {
    if (!includeToolOutput || !Array.isArray(content)) {
        return transcriptMessage("user", textOf(content), record.timestamp);
    }

    let hasUserText = false;
    const parts: string[] = [];

    for (const part of content as (ClaudeBlock | null)[]) {
        if (part?.type === "text" && typeof part.text === "string" && part.text) {
            parts.push(part.text);
            hasUserText = true;
        } else if (part?.type === "tool_result") {
            const toolText = textOf(part.content);

            if (toolText) {
                parts.push(toolText);
            }
        }
    }

    return transcriptMessage(
        hasUserText ? "user" : "toolResult",
        parts.join("\n"),
        record.timestamp,
    );
}

function claudeMessage(record: ClaudeRecord | undefined, includeToolOutput: boolean) {
    if (record?.type === "user" && record.message?.role === "user") {
        return userMessage(record, record.message.content, includeToolOutput);
    }

    if (record?.type === "assistant" && record.message?.role === "assistant") {
        return transcriptMessage("assistant", textOf(record.message.content), record.timestamp);
    }

    return undefined;
}

function claudeRecall(record: ClaudeRecord | undefined, includeSubagents: boolean) {
    if (!record) {
        return "unreadable" as const;
    }

    if (!includeSubagents && record.isSidechain === true) {
        return undefined;
    }

    if (record.type !== "user" && record.type !== "assistant") {
        return undefined;
    }

    if (record.type !== record.message?.role) {
        return "unreadable" as const;
    }

    const content = record.message.content;

    // Claude transports tool results in a user-role wrapper. An image-only user turn still stops reply lookup.
    if (
        record.type === "user" &&
        Array.isArray(content) &&
        content.length > 0 &&
        content.every((part: ClaudeBlock | null) => part?.type === "tool_result")
    ) {
        return undefined;
    }

    return recallTurn(record.type, textParts(content), record.timestamp, record.cwd);
}

function claudeSearchDecoder(args: SearchRequest): SearchDecoder {
    return ({ text }) => {
        const record = parseRecord<ClaudeRecord>(text);

        if (!record && args.userTurnsOnly) {
            return "unreadable";
        }

        if (!args.includeSubagents && record?.isSidechain === true) {
            return undefined;
        }

        if (
            args.project &&
            !(typeof record?.cwd === "string" && record.cwd.toLowerCase().includes(args.project))
        ) {
            return undefined;
        }

        return args.userTurnsOnly
            ? claudeRecall(record, args.includeSubagents)
            : claudeMessage(record, args.includeToolOutput);
    };
}

export const claude: JsonlConnector = {
    fileKey: claudeFile,
    walk: (root, args) =>
        new EntryWalk(claudeFiles(root, args), (key, since) => jsonlCandidate(root, key, since)),
    message: (line, includeToolOutput) =>
        claudeMessage(parseRecord<ClaudeRecord>(line), includeToolOutput),
    recall: (line, includeSubagents) =>
        claudeRecall(parseRecord<ClaudeRecord>(line), includeSubagents),
    searchDecoder: claudeSearchDecoder,
};
