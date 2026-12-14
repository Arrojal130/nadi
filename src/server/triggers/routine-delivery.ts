/**
 * Where a routine runs, and what a script-only routine (no model) delivers there. The schedule, its task and its gate
 * state stay in the routine's own chat; `runIn` only points at the chat that gets each run. A run is bound to the chat it
 * started for, and whether that chat may still get it is asked again at the effect.
 */
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import type { NadiApp } from "../app.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import { appendGateLog, type GateRun } from "../access/gates.ts";
import { isDeletedInTx } from "../sessions/lifecycle/session-cleanup.ts";
import { HttpError } from "../runtime/errors.ts";
import { chatIsArchived, type RoutineChat, type Schedule } from "../storage/docs.ts";
import { appendGateNotice, appendScriptNote } from "./gate-notices.ts";

export type ScriptOutcome =
    { outcome: "delivered" } | { outcome: "silent" } | { outcome: "failed"; reason: string };

/** A visible chat a routine can run in now, not a reservation, archived session or eval trial. */
export function chatAvailable(app: NadiApp, chat: ConversationId): boolean {
    const meta = app.sessionMeta(chat);

    return (
        meta !== undefined &&
        !chatIsArchived(meta) &&
        !app.isRoutineRunReserved(chat) &&
        !app.cwdOf(chat).startsWith("eval://")
    );
}

function isPrivate(app: NadiApp, chat: ConversationId): boolean {
    const owner = ownerOf(app);

    return owner !== undefined && app.isOwnerPrivateSession(owner, chat);
}

/** A choice as stored, with what was true of the chat when it was made. Only the owner may choose a shared one. */
export function chosenChat(app: NadiApp, chat: number, ownerChose: boolean): RoutineChat {
    const id = chat as unknown as ConversationId;

    return {
        kind: "chat",
        chat,
        ...(ownerChose && !isPrivate(app, id) ? { shared: true as const } : {}),
        ...(app.bots.of(id)?.main === true ? { om: true as const } : {}),
    };
}

/** Why a chosen chat gets no runs now; undefined while it does. Asked again at each effect. */
export function refusedChat(app: NadiApp, to: RoutineChat): string | undefined {
    const id = to.chat as unknown as ConversationId;

    if (!chatAvailable(app, id)) {
        return "unavailable";
    }

    if (to.shared !== true && !isPrivate(app, id)) {
        return "shared now";
    }

    return to.om !== true && app.bots.of(id)?.main === true ? "Om's chat now" : undefined;
}

/** The chat a run bound to `to` goes to: that one while it may, else the routine's own. */
export function boundChat(
    app: NadiApp,
    home: ConversationId,
    to: RoutineChat | undefined,
): ConversationId {
    return to !== undefined && refusedChat(app, to) === undefined
        ? (to.chat as unknown as ConversationId)
        : home;
}

/** The chat a routine runs in now. */
export function runChatOf(app: NadiApp, home: ConversationId, schedule: Schedule): ConversationId {
    return boundChat(app, home, schedule.runIn);
}

/** The chat a sending went to, as recorded when it was admitted; its own chat for any other. */
export function sentChatOf(
    home: ConversationId,
    schedule: Schedule,
    requestId: string,
): ConversationId | undefined {
    const record =
        schedule.sent?.requestId === requestId
            ? schedule.sent
            : schedule.history?.find((run) => run.requestId === requestId);

    return record === undefined ? undefined : ((record.chat as ConversationId | undefined) ?? home);
}

/** Delivery mode for owner views. Never project the stored selector or allocation. */
export function ownerDeliveryView({ perRun, runIn }: Pick<Schedule, "perRun" | "runIn">) {
    if (perRun !== undefined) {
        return { perRun: true as const };
    }

    return runIn === undefined ? {} : { runIn: runIn.chat };
}

/** The chosen chat as stored: absent for the routine's own chat. Throws when it cannot take runs. */
export function parseRunIn(app: NadiApp, raw: unknown): number | undefined {
    if (raw === undefined || raw === null) {
        return undefined;
    }

    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
        throw new HttpError(400, "runIn must be a session id, or null for the routine's own chat.");
    }

    if (!chatAvailable(app, raw as unknown as ConversationId)) {
        throw new HttpError(404, `No such session /s/${String(raw)}, or it is archived.`);
    }

    return raw;
}

/** What a script's note says when it did not go to the chosen chat. */
function fallbackText(app: NadiApp, to: RoutineChat | undefined, chat: ConversationId): string {
    if (to === undefined || to.chat === Number(chat)) {
        return "";
    }

    return `The chosen chat is ${refusedChat(app, to) ?? "unavailable"}, so this arrived here.`;
}

export const endsAfterRun = (item: Schedule) => !item.every && !item.program?.trigger;

/** Whether this script/report result will append a visible note (requiring a destination chat). */
export function willDeliverScript(item: Schedule, result: GateRun): boolean {
    if (result.outcome === "error") {
        return !item.gateNoticeOpen;
    }

    return result.outcome === "woke" && (result.context ?? "").trim() !== "";
}

/**
 * Commit one run of a script-only routine: its note, the script's state, the tick and a one-time routine's end,
 * together. The caller has checked that the schedule's gate and tick are still the ones the script ran for.
 */
export async function commitScriptRun(
    tx: Tx,
    app: NadiApp,
    home: ConversationId,
    item: Schedule,
    result: GateRun,
    now: number,
    to: RoutineChat | undefined,
    directChat?: ConversationId,
) {
    const run = await commitOutcome(tx, app, home, item, result, now, to, directChat);

    // A one-time routine ends in the same commit, whatever came of it: a failure was just noted.
    if (endsAfterRun(item)) {
        item.ended = { at: now, outcome: run.ran.outcome };
    }

    return run;
}

async function commitOutcome(
    tx: Tx,
    app: NadiApp,
    home: ConversationId,
    item: Schedule,
    result: GateRun,
    now: number,
    to: RoutineChat | undefined,
    directChat?: ConversationId,
): Promise<{
    ran: ScriptOutcome;
    chat: ConversationId;
    name: string;
    noted?: true;
    push?: string;
}> {
    let chat = directChat ?? boundChat(app, home, to);

    if (directChat === undefined && (await isDeletedInTx(tx, chat))) {
        chat = home;
    }

    const name = app.sessionMeta(home)?.title ?? item.text;

    const log = (outcome: "woke" | "skipped" | "error", reason?: string) => {
        if (item.program) {
            return;
        }

        item.gateLog = appendGateLog(item.gateLog, {
            at: now,
            outcome,
            ...(reason === undefined ? {} : { reason }),
        });
    };

    const done = { chat, name };

    item.gateTicks = (item.gateTicks ?? 0) + 1;
    delete item.gateDecision;

    if (result.outcome === "error") {
        log("error", result.reason);
        let push: string | undefined;

        if (!item.gateNoticeOpen && (await appendGateNotice(tx, chat, item.gate!, result))) {
            item.gateNoticeOpen = true;
            push = result.reason;
        }

        return {
            ...done,
            ran: { outcome: "failed", reason: result.reason },
            ...(push === undefined ? {} : { noted: true as const, push }),
        };
    }

    delete item.gateNoticeOpen;
    const state = result.state;

    if (state !== undefined) {
        item.gateState = state;
    }

    const output = result.outcome === "woke" ? (result.context ?? "") : "";

    if (output.trim() === "") {
        log("skipped");

        return { ...done, ran: { outcome: "silent" } };
    }

    await appendScriptNote(
        tx,
        chat,
        { name, text: fallbackText(app, to, chat), scriptOutput: output },
        now,
    );
    log("woke");
    item.runs += 1;

    return { ...done, ran: { outcome: "delivered" }, noted: true as const, push: output };
}
