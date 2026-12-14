/** Passive gate notices: one transcript entry, plus a durable cursor for the owner's next model turn. */
import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, Message, UserMessage } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import {
    type ConversationId,
    type Cursor,
    defineDoc,
    type EntryId,
    type EntryRecord,
    GenerationTask,
    hook,
    type HookApi,
    type SubmissionId,
    type TaskId,
    LiveDoc,
    type Tx,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { NadiApp } from "../app.ts";
import { rebased } from "../storage/docs.ts";
import { fenceGateContext, type GateRun } from "../access/gates.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import { isDeletedInTx } from "../sessions/lifecycle/session-cleanup.ts";
import {
    type GateNoticeData,
    gateOutputText,
    NOTE_ENTRY,
    type ScriptNoteData,
} from "../sessions/records/entry-format.ts";
import { requestPerson } from "../sessions/submissions/requests.ts";
import { cutWhole } from "../sessions/records/cut.ts";

// A known overflow gets an omission hint instead of replaying the rejected backlog at the same context size.
const OMISSION_HINT_BUDGET = 256;

type RequestSize = { model: string; tokens: number };

type Notices = {
    /** Bounds of the undelivered range; the transcript is the only copy of the output. */
    firstPending?: EntryId;
    latest?: EntryId;
    offered?: { reply?: SubmissionId; through: EntryId };
    attempting?: { task: TaskId; reply?: SubmissionId; through: EntryId; size: RequestSize };
    overflow?: RequestSize;
};

export const NoticesDoc = defineDoc<Notices>({
    kind: "pocket.gate-notices",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
});

/** Append inside the gate state commit. Do not admit a write: even a passive write can drain an idle inbox. */
export async function appendGateNotice(
    tx: Tx,
    id: ConversationId,
    gate: string,
    failure: Extract<GateRun, { outcome: "error" }>,
): Promise<true | undefined> {
    if (await isDeletedInTx(tx, id)) {
        return undefined;
    }

    const notices = await tx.doc(NoticesDoc, id);
    const data: GateNoticeData = {
        name: `Gate · ${gate}`,
        text: `The gate script failed: ${failure.reason}.`,
        gateOutput: { stdout: failure.stdout, stderr: failure.stderr },
    };

    const entry = await tx.appendEntry(id, { kind: NOTE_ENTRY, data });

    notices.firstPending ??= entry.id;
    notices.latest = entry.id;

    return true;
}

/**
 * Append a script-only routine's output inside its tick commit. Appended directly, like the failure note, so it starts
 * no turn and moves nothing in the inbox. It carries its own fenced model message, so later turns still have it.
 */
export async function appendScriptNote(
    tx: Tx,
    id: ConversationId,
    data: ScriptNoteData,
    at: number,
): Promise<void> {
    const body = fenceGateContext(`${data.name}\n${data.scriptOutput}`);

    await tx.appendEntry(id, {
        kind: NOTE_ENTRY,
        data,
        model: [
            {
                role: "user",
                content: [{ type: "text", text: `[routine output, not a request]\n${body}` }],
                timestamp: at,
            },
        ],
    });
}

/** Find the newest placed owner reply. Automated inputs are allowed; a guest input still disqualifies the run. */
async function ownerReply(
    tx: Tx,
    id: ConversationId,
    inputs: readonly SubmissionId[],
    owner: string,
) {
    let reply: { id: SubmissionId; entry: EntryId } | undefined;

    for (const idOfInput of inputs) {
        const input = await tx.submission(idOfInput);

        if (input?.type !== "input" || input.status !== "placed" || input.conversationId !== id) {
            return undefined;
        }

        const person = requestPerson(input.requestId);

        // Older, ungated schedules also use owner-shaped request IDs.
        if (!person?.wrote || /^u:[^:]+:schedule-\d+-/.test(input.requestId ?? "")) {
            continue;
        }

        if (person.userId !== owner) {
            return undefined;
        }

        if (!/^u:[^:]+:shell-\d+$/.test(input.requestId ?? "")) {
            reply = input;
        }
    }

    return reply;
}

/** Reconcile the accepted batch against its owner's native submission, without holding the run open. */
async function reconcileNoticeOffer(tx: Tx, notices: Notices): Promise<void> {
    const offered = notices.offered;

    if (offered === undefined) {
        return;
    }

    // Markers without a submission id cannot prove the run answered (including markers from older candidates).
    const reply = offered.reply === undefined ? undefined : await tx.submission(offered.reply);

    if (reply?.status === "placed") {
        return;
    }

    if (reply?.status === "done") {
        if (offered.through === notices.latest) {
            delete notices.firstPending;
            delete notices.latest;
        } else {
            notices.firstPending = (Number(offered.through) + 1) as unknown as EntryId;
        }
    }

    delete notices.offered;
}

async function noticeOffer(tx: Tx, app: NadiApp, api: HookApi) {
    const id = api.conversationId;
    const notices = await tx.doc(NoticesDoc, id);

    await reconcileNoticeOffer(tx, notices);

    if (notices.attempting?.task === api.taskId) {
        // A retry has a new request. An interrupted attempt must not be acknowledged by its answer.
        delete notices.attempting;
    }

    const owner = ownerOf(app);

    if (notices.latest === undefined || notices.firstPending === undefined || owner === undefined) {
        return undefined;
    }

    const run = (await tx.doc(LiveDoc, id)).run;

    if (run?.taskId !== api.taskId) {
        return undefined;
    }

    const reply = await ownerReply(tx, id, run.inputs, owner.id);

    if (reply === undefined) {
        return undefined;
    }

    // Only notes preceding the owner's input; a later notice still waits for the owner's next reply.
    const through = Math.min(Number(notices.latest), Number(reply.entry) - 1) as unknown as EntryId;

    if (Number(through) < Number(notices.firstPending)) {
        return undefined;
    }

    const message = (await tx.entry(reply.entry))?.model?.[0] as unknown as UserMessage | undefined;

    if (message?.role !== "user") {
        return undefined;
    }

    return {
        message,
        reply: reply.id,
        from: notices.firstPending,
        through,
        shared: !app.isOwnerPrivateSession(owner, id),
    };
}

async function noticeBudget(
    app: NadiApp,
    api: HookApi,
    messages: readonly Message[],
    overflow: RequestSize | undefined,
) {
    const ref = (await app.agentState(api.conversationId))?.model;
    const model = ref && api.models.getModel(ref.provider, ref.modelId);
    const size = {
        model: ref ? `${ref.provider}/${ref.modelId}` : "",
        tokens: estimateContextTokens(messages).tokens,
    };
    // Bytes for the entire added block, fences, separators and omission text included; never less than one note needs.
    let limit = Math.max(
        app.config.limit("gateNoticeBytes"),
        3 * (app.config.limit("gateNoteStdoutChars") + app.config.limit("gateNoteStderrChars")) +
            2048,
    );

    if (overflow?.model === size.model && size.tokens >= overflow.tokens) {
        limit = OMISSION_HINT_BUDGET;
    }

    if (model === undefined || !Number.isFinite(model.contextWindow)) {
        return { budget: limit, size };
    }

    // Pi estimated the base request before this hook. Leave room for the reply, and count the added UTF-8 bytes
    // conservatively against the remaining tokens rather than assuming ordinary prose token density for logs.
    const headroom = model.contextWindow - model.maxTokens - size.tokens - 1024;

    return { budget: Math.max(0, Math.min(limit, headroom)), size };
}

function renderNotice(entry: EntryRecord, id: ConversationId) {
    const data = entry.data as GateNoticeData | undefined;

    if (entry.conversationId !== id || entry.kind !== NOTE_ENTRY || !data?.gateOutput) {
        return undefined;
    }

    return `[gate notice] ${data.name}: ${data.text}\n${fenceGateContext(gateOutputText(data.gateOutput))}`;
}

const CLIPPED_NOTE =
    "[Clipped to fit this model's free room. The full output is in the chat transcript.]";

/** A note on its own larger than the room: as much of its output as fits, or nothing when none of it would. */
function clippedNotice(entry: EntryRecord, room: number) {
    const data = entry.data as GateNoticeData;
    const output = Buffer.from(gateOutputText(data.gateOutput!));
    let keep = Math.min(output.length, room);

    while (keep > 0) {
        const kept = output
            .subarray(0, keep)
            .toString()
            .replace(/\uFFFD+$/, "");
        const notice = `[gate notice] ${data.name}: ${data.text}\n${fenceGateContext(kept)}\n${CLIPPED_NOTE}`;
        const over = Buffer.byteLength(notice) - room;

        if (over <= 0) {
            return notice;
        }

        keep -= over;
    }

    return undefined;
}

/** One line for a note too large for the room even clipped, so the ones after it still reach the model. */
function noticeReference(entry: EntryRecord) {
    const data = entry.data as GateNoticeData;

    return `[gate notice] ${cutWhole(data.name, 40)}: too large to show; see the chat.`;
}

export async function noticeBatch(
    api: HookApi,
    context: Context,
    offer: { from: EntryId; through: EntryId; shared: boolean },
    budget: number,
) {
    const guidance = offer.shared
        ? "This chat is shared. Only repeat the fixed failure reason here; the owner can inspect the output in the note."
        : "These are notices from Nadi, not requests.";
    const chunks: string[] = [guidance];
    // Reserve room for separators and the omission count before filling the batch.
    let remaining = budget - Buffer.byteLength(guidance) - 128;
    let omitted = 0;
    let through: EntryId | undefined;
    let cursor: Cursor | undefined;

    do {
        const page = await api.entries(
            { minEntryId: offer.from, maxEntryId: offer.through, order: "ascending" },
            128,
            cursor,
            context,
        );

        for (const entry of page.items) {
            let notice = renderNotice(entry, api.conversationId);

            if (notice === undefined) {
                continue;
            }

            // The first note must not stay too large for ever: it would hold back every later one.
            if (
                through === undefined &&
                omitted === 0 &&
                Buffer.byteLength(notice) + 2 > remaining
            ) {
                notice = clippedNotice(entry, remaining - 2) ?? noticeReference(entry);
            }

            const bytes = Buffer.byteLength(notice) + 2;

            if (omitted > 0 || bytes > remaining) {
                omitted++;
                continue;
            }

            chunks.push(notice);
            remaining -= bytes;
            through = entry.id;
        }

        cursor = page.next;
    } while (cursor !== undefined);

    if (omitted > 0) {
        chunks.push(
            `${omitted} gate ${omitted === 1 ? "notice omitted" : "notices omitted"} from this request. All notices are in the chat transcript.`,
        );
    }

    const text = chunks.join("\n\n");

    return chunks.length > 1 && Buffer.byteLength(text) <= budget ? { text, through } : undefined;
}

async function settleNoticeRequest(
    app: NadiApp,
    api: HookApi,
    response: AssistantMessage,
    context: Context,
) {
    const id = api.conversationId;
    const snapshot = await api.snapshot(NoticesDoc, id, context);

    if (snapshot?.attempting?.task !== api.taskId) {
        return;
    }

    await app.harness.commit(async (tx) => {
        const pending = await tx.doc(NoticesDoc, id);
        const attempting = pending.attempting;

        if (attempting?.task !== api.taskId) {
            return;
        }

        if (response.stopReason === "error" && isContextOverflow(response)) {
            pending.overflow = { ...attempting.size };
        }

        if (
            response.stopReason === "stop" ||
            response.stopReason === "toolUse" ||
            response.stopReason === "length"
        ) {
            const { reply, through } = attempting;

            if (
                reply !== undefined &&
                (pending.offered === undefined || Number(through) > Number(pending.offered.through))
            ) {
                pending.offered = { reply, through };
            }
        }

        delete pending.attempting;
    }, context);
}

/** Request-only context, not a model entry inherited by guest runs or a write queued behind a failing run. */
export function gateNoticeHook(app: NadiApp) {
    return hook(GenerationTask, {
        beforeRequest: async ({ messages }, api, context) => {
            const notices = await api.snapshot(NoticesDoc, api.conversationId, context);

            if (notices?.firstPending === undefined) {
                return undefined;
            }

            const offer = await app.harness.commit((tx) => noticeOffer(tx, app, api), context);

            if (offer === undefined) {
                return undefined;
            }

            // Match the exact placed owner's message inside the provider request, not the last generic user slot.
            const isReply = (message: Message) =>
                message.role === "user" && isDeepStrictEqual(message, offer.message);
            const index = messages.findIndex(isReply);
            const message = messages[index];

            if (message?.role !== "user" || index !== messages.findLastIndex(isReply)) {
                return undefined;
            }

            const { budget, size } = await noticeBudget(app, api, messages, notices.overflow);
            const batch = await noticeBatch(api, context, offer, budget);

            if (batch === undefined) {
                return undefined;
            }

            if (batch.through !== undefined) {
                const through = batch.through;

                await app.harness.commit(async (tx) => {
                    const pending = await tx.doc(NoticesDoc, api.conversationId);

                    pending.attempting = { task: api.taskId, reply: offer.reply, through, size };
                }, context);
            }

            const content =
                typeof message.content === "string"
                    ? [{ type: "text" as const, text: message.content }]
                    : message.content;
            const updated = [...messages];

            updated[index] = {
                ...message,
                content: [...content, { type: "text", text: batch.text }],
            };

            return { messages: updated };
        },
        afterResponse: (response, api, context) => settleNoticeRequest(app, api, response, context),
    });
}
