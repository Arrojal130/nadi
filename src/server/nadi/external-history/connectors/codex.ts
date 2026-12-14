import { join } from "node:path";
import {
    directoryEntries,
    EntryWalk,
    jsonlCandidate,
    newestMtime,
    safeKey,
    type Candidate,
} from "../jsonl/jsonl-files.ts";
import {
    parseRecord,
    recallTurn,
    textParts,
    textOf,
    transcriptMessage,
    type JsonlConnector,
    type SearchDecoder,
} from "../jsonl/jsonl-reader.ts";
import type { SearchRequest } from "../types.ts";

const DATES = [/^\d{4}$/, /^(0[1-9]|1[0-2])$/, /^(0[1-9]|[12]\d|3[01])$/];
const DAY_MS = 86_400_000;
const MESSAGE_TEXT = new Set(["input_text", "output_text", "text"]);
const TOOL_OUTPUT = new Set(["function_call_output", "custom_tool_call_output"]);
const SHELL_BLOCK = /^\s*<user_shell_command>[\s\S]*<\/user_shell_command>\s*$/;
const SHELL_SPAN = /<user_shell_command>[\s\S]*?<\/user_shell_command>/g;

function isSubagentSource(source: unknown) {
    if (source === "subagent") {
        return true;
    }

    return (
        source !== null &&
        typeof source === "object" &&
        !Array.isArray(source) &&
        Object.hasOwn(source, "subagent")
    );
}

function userMessage(content: unknown, timestamp: unknown, includeToolOutput: boolean) {
    const parts = textParts(content, MESSAGE_TEXT);
    const plain: string[] = [];
    const shell: string[] = [];

    for (const part of parts) {
        if (SHELL_BLOCK.test(part)) {
            shell.push(part);
            continue;
        }

        const stripped = part.replace(SHELL_SPAN, (match) => {
            shell.push(match);

            return "";
        });

        if (stripped.trim()) {
            plain.push(stripped);
        }
    }

    if (!includeToolOutput) {
        return transcriptMessage("user", plain.join("\n"), timestamp);
    }

    if (plain.length === 0 && shell.length > 0) {
        return transcriptMessage("toolResult", shell.join("\n"), timestamp);
    }

    return transcriptMessage("user", [...plain, ...shell].join("\n"), timestamp);
}

type CodexRecord = {
    type?: string;
    timestamp?: unknown;
    payload?: {
        type?: string;
        role?: string;
        content?: unknown;
        output?: unknown;
        cwd?: unknown;
        source?: unknown;
        is_subagent?: boolean;
    };
};

function codexFile(key: string) {
    const parts = key.split("/");

    return parts.length === 4 &&
        safeKey(key, parts) &&
        key.endsWith(".jsonl") &&
        DATES.every((pattern, index) => pattern.test(parts[index]!))
        ? key
        : undefined;
}

function latestDate(parts: string[]) {
    const [year, month, day] = parts;

    if (day) {
        return Date.parse(`${year}-${month}-${day}T23:59:59.999Z`);
    }

    if (month) {
        const date = new Date(`${year}-${month}-01T00:00:00.000Z`);

        return date.setUTCMonth(date.getUTCMonth() + 1) - 1;
    }

    return Date.parse(`${year}-12-31T23:59:59.999Z`);
}

async function* datedFiles(
    root: string,
    parts: string[],
    since: number,
): AsyncGenerator<string | null | undefined, void> {
    const names: string[] = [];
    const pattern = DATES[parts.length];

    for await (const item of directoryEntries(join(root, ...parts))) {
        if (!pattern) {
            yield item.isFile() ? codexFile([...parts, item.name].join("/")) : undefined;
            continue;
        }

        yield undefined;

        if (
            item.isDirectory() &&
            pattern.test(item.name) &&
            (since <= 0 || latestDate([...parts, item.name]) >= since - DAY_MS)
        ) {
            names.push(item.name);
        }
    }

    for (const name of names.sort().reverse()) {
        yield null; // Cooperate with the deadline even across already-enumerated empty directories.
        yield* datedFiles(root, [...parts, name], since);
    }
}

function newestDate(a: Candidate, b: Candidate) {
    return b.key.slice(0, 10).localeCompare(a.key.slice(0, 10)) || newestMtime(a, b);
}

function codexMessage(record: CodexRecord | undefined, includeToolOutput: boolean) {
    const payload = record?.payload;

    if (record?.type !== "response_item" || !payload?.type) {
        return undefined;
    }

    if (payload.type === "message" && payload.role === "user") {
        return userMessage(payload.content, record.timestamp, includeToolOutput);
    }

    if (payload.type === "message" && payload.role === "assistant") {
        return transcriptMessage(
            "assistant",
            textOf(payload.content, MESSAGE_TEXT),
            record.timestamp,
        );
    }

    if (includeToolOutput && TOOL_OUTPUT.has(payload.type)) {
        return transcriptMessage(
            "toolResult",
            textOf(payload.output, MESSAGE_TEXT),
            record.timestamp,
        );
    }

    return undefined;
}

function codexRecall(record: CodexRecord | undefined, cwd?: string) {
    if (!record || (record.type === "response_item" && !record.payload?.type)) {
        return "unreadable" as const;
    }

    const payload = record.payload;

    if (record.type !== "response_item" || payload?.type !== "message") {
        return undefined;
    }

    if (typeof payload.role !== "string") {
        return "unreadable" as const;
    }

    const parts = textParts(payload.content, MESSAGE_TEXT);
    const plain =
        payload.role === "user"
            ? parts.flatMap((part) => part.split(SHELL_SPAN).filter(Boolean))
            : parts;

    return recallTurn(payload.role, plain, record.timestamp, cwd);
}

function codexDirectory(
    record: CodexRecord | undefined,
    cwd: string | undefined,
    includeSubagents: boolean,
) {
    if (!record?.payload) {
        return cwd;
    }

    const { type, payload } = record;
    const isSession = type === "session_meta";

    if (
        isSession &&
        !includeSubagents &&
        (isSubagentSource(payload.source) || payload.is_subagent === true)
    ) {
        return null;
    }

    if (
        (isSession || (type === "turn_context" && cwd === undefined)) &&
        typeof payload.cwd === "string"
    ) {
        return payload.cwd;
    }

    return cwd;
}

function codexSearchDecoder(args: SearchRequest): SearchDecoder {
    let cwd: string | undefined;

    return ({ text }) => {
        const record = parseRecord<CodexRecord>(text);
        const directory = codexDirectory(record, cwd, args.includeSubagents);

        if (!record && args.userTurnsOnly) {
            return "unreadable";
        }

        if (directory === null) {
            return null;
        }

        cwd = directory;

        if (args.project && !cwd?.toLowerCase().includes(args.project)) {
            return undefined;
        }

        return args.userTurnsOnly
            ? codexRecall(record, cwd)
            : codexMessage(record, args.includeToolOutput);
    };
}

export const codex: JsonlConnector = {
    fileKey: codexFile,
    walk: (root, args) =>
        new EntryWalk(
            datedFiles(root, [], args.since),
            (key, since) => jsonlCandidate(root, key, since),
            newestDate,
        ),
    message: (line, includeToolOutput) =>
        codexMessage(parseRecord<CodexRecord>(line), includeToolOutput),
    recall: (line) => codexRecall(parseRecord<CodexRecord>(line)),
    searchDecoder: codexSearchDecoder,
};
