import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { Conversation, EntryRecord } from "@earendil-works/pi-durable";
import { recent, visibleText } from "./chat-search.ts";

export type SummaryInput = {
    readonly entries?: readonly EntryRecord[];
    readonly messages: readonly Message[];
    readonly instructions?: string;
};

type Item = NonNullable<ReturnType<typeof visibleText>>;
const HEADER = "Nadi sources v1:";
const SOURCE = /^Source #([1-9]\d*) (user|assistant|toolResult): (.{1,120})$/;
const MAX_SOURCES = 8;

function matches(item: Item, line: string) {
    const match = SOURCE.exec(line);
    const meta = item.meta;

    if (!match || Number(match[1]) !== meta.entryId || match[2] !== meta.kind) {
        return false;
    }

    if ("name" in meta) {
        return match[3] === `${meta.name} ${meta.isError ? "failed" : "returned"}`;
    }

    return item.text.includes(match[3]!);
}

// A previous head may carry verified lines, never proof in its own right. Re-read all
// requested originals in one walk of the caller's lineage, stopping at reset.
async function carried(head: string, conversation: Conversation, context: Context) {
    const lines = head.split(`\n\n${HEADER}\n`)[1]?.split("\n") ?? [];
    const checked = new Set<string>();
    const candidates = lines.slice(0, MAX_SOURCES).filter((line) => SOURCE.test(line));
    const ids = new Set(candidates.map((line) => Number(SOURCE.exec(line)![1])));

    if (!ids.size) {
        return checked;
    }

    for await (const item of recent(conversation, {}, context, ids)) {
        for (const line of candidates) {
            if (matches(item, line)) {
                checked.add(line);
            }
        }

        ids.delete(item.meta.entryId);

        if (!ids.size) {
            break;
        }
    }

    return checked;
}

export async function citationSource(
    input: SummaryInput,
    conversation: Conversation,
    context: Context,
    describe: (message: Message) => string,
) {
    // Durable orders results by call, not commit. Only unchanged contributions
    // share identity with the original; replacements and synthetic results don't.
    const records = new Map(input.entries?.map((record) => [record.model?.[0], record]));
    const available = new Map<number, { item: Item; part: string }>();
    let previous = new Set<string>();
    const parts = [];

    for (const message of input.messages) {
        const record = records.get(message);
        const item = record && visibleText(record);

        if (record?.kind === "pi.compaction") {
            const head = describe(message);

            previous = await carried(head, conversation, context);
            parts.push(head);
        } else if (item) {
            const content = item.from ? `[from: ${item.from}] ${item.text}` : item.text;
            const safe = message.role === "user" ? { ...message, content } : message;
            const part = `[#${item.meta.entryId}] ${describe(safe)}`;

            available.set(item.meta.entryId, { item, part });
            parts.push(part);
        } else if (record?.kind !== "pi.user") {
            parts.push(describe(message));
        }
    }

    const valid = (line: string, fitted: string) => {
        if (previous.has(line)) {
            return fitted.includes(line);
        }

        const match = SOURCE.exec(line);
        const source = match && available.get(Number(match[1]));

        if (!source || !matches(source.item, line) || !fitted.includes(source.part)) {
            return false;
        }

        return source.part.includes(match[3]!);
    };

    return {
        rules: "\n- For key decisions, corrections and significant tool steps, append up to 8 source lines after the notes. Copy the [#id] number and use exactly: Source #123 user: exact excerpt (or assistant for bot words), or Source #124 toolResult: read returned (tool name and returned or failed only). Excerpts are verbatim, one line, up to 120 characters. Keep relevant Source lines from earlier notes unchanged. Never invent ids or quote omitted text.",
        text: parts.filter(Boolean).join("\n\n"),
        finish(summary: string, fitted: string, limit: number) {
            const lines = summary.replaceAll(HEADER, "").split("\n");
            const notes = lines
                .filter((line) => !line.startsWith("Source #"))
                .join("\n")
                .trim();
            const sources = lines.filter(
                (line) => line.startsWith("Source #") && valid(line, fitted),
            );
            const unique = [...new Set(sources)].slice(0, MAX_SOURCES);

            while (unique.length) {
                const next = `${notes}\n\n${HEADER}\n${unique.join("\n")}`;

                if (next.length <= limit) {
                    return next;
                }

                unique.pop();
            }

            return notes || summary.replaceAll(HEADER, "");
        },
    };
}
