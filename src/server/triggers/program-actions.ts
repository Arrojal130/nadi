import type { Context } from "@earendil-works/chord/context";
import {
    AgentDoc,
    NestedCallDoc,
    ToolTask,
    type TaskRuntime,
    type ConversationId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../app.ts";
import { HttpError } from "../runtime/errors.ts";
import {
    ProgramEffectDoc,
    ScheduleDoc,
    SessionsDoc,
    type ProgramAction,
    type ProgramGrant,
} from "../storage/docs.ts";
import type { Observation, ProgramDecision, ProgramRequest } from "./routine-program.ts";
import { effectKey } from "./program-access.ts";
import { startRunChat } from "./routine-run.ts";

type Runtime = TaskRuntime<ProgramRequest, { phase: "observe" }, Observation, object>;
const refused = () => new HttpError(409, "Invalid or unavailable program action");

export function selectedActions(grant: ProgramGrant, result: ProgramDecision) {
    if (result.kind === "error" || !result.actions?.length) {
        return [];
    }

    if (!result.operation?.trim() || new Set(result.actions).size !== result.actions.length) {
        throw refused();
    }

    return result.actions.map((id) => {
        const action = grant.actions?.find((a) => a.id === id);

        if (!action) {
            throw refused();
        }

        return action;
    });
}

export async function planActions(
    app: NadiApp,
    runtime: Runtime,
    input: ProgramRequest,
    grant: ProgramGrant,
    decision: ProgramDecision,
    ctx: Context,
) {
    const actions = selectedActions(grant, decision);

    if (!actions.length) {
        return;
    }

    const { home, schedule } = input.target!;
    const room = home as ConversationId;
    const item = (await runtime.snapshot(ScheduleDoc, room, ctx))?.items[schedule];

    if (item?.programAttempt?.requestId !== input.occurrence) {
        throw refused();
    }

    const chat =
        decision.kind === "wake" && item.perRun !== undefined
            ? await startRunChat(app, room, item, input.occurrence)
            : undefined;

    await runtime.commit(async (tx) => {
        const current = (await tx.doc(ScheduleDoc, room)).items[schedule]!;

        if (
            current.programAttempt?.requestId !== input.occurrence ||
            current.program?.revision !== input.revision
        ) {
            throw refused();
        }

        current.programPlan ??= {
            root: runtime.taskId,
            decision,
            ...(chat ? { chat: Number(chat) } : {}),
        };
        current.programAttempt.actions ??= actions.map(({ id }) => ({ id, status: "pending" }));

        return undefined;
    }, ctx);

    for (const action of actions) {
        if (!(await apply(runtime, input, action, ctx))) {
            break;
        }
    }
}

async function apply(runtime: Runtime, input: ProgramRequest, action: ProgramAction, ctx: Context) {
    const { home, schedule } = input.target!;
    const parent = runtime.taskId;
    const key = "action-" + action.id;
    const room = home as ConversationId;

    const record = async (tx: Tx) => {
        const item = (await tx.doc(ScheduleDoc, room)).items[schedule]!;

        if (item.programPlan?.root !== parent) {
            throw refused();
        }

        const row = item.programAttempt!.actions!.find((a) => a.id === action.id)!;
        const receipt = await tx.doc(ProgramEffectDoc, room, effectKey(item, action.id), null);

        return { row, receipt };
    };

    await runtime.commit(async (tx) => {
        const { row, receipt } = await record(tx);
        const slot = await tx.doc(NestedCallDoc, parent, key, null);

        if (slot.taskId) {
            return undefined;
        }

        if (receipt.status) {
            row.status = receipt.status === "confirmed" ? "previous" : "uncertain";

            return undefined;
        }

        const session = (await tx.doc(SessionsDoc)).items[String(runtime.conversationId)]!;
        const agent = await tx.doc(AgentDoc, runtime.conversationId);

        agent.tools = [action.tool];
        slot.kind = "nested";
        slot.taskId = await tx.createTask(
            ToolTask,
            {
                kind: "nested",
                parent,
                key,
                parentCallId: String(parent),
                call: { type: "toolCall", name: action.tool, id: key, arguments: action.args },
            },
            { ownership: { kind: "task", taskId: parent } },
        );
        session.program!.action = { home, schedule, id: action.id, task: slot.taskId };

        return undefined;
    }, ctx);
    const slot = () => runtime.snapshot(NestedCallDoc, parent, key, ctx);
    const task = (await slot())?.taskId;

    if (task) {
        await runtime.waitForTask(task, ctx);
    }

    const result = (await slot())?.result;
    let done = false;

    await runtime.commit(async (tx) => {
        const { row, receipt } = await record(tx);

        if (result?.isError === false && receipt.status) {
            row.status = receipt.status = "confirmed";
        }

        if (row.status === "pending") {
            row.status = "failed";
        }

        done = row.status === "confirmed" || row.status === "previous";

        return undefined;
    }, ctx);

    return done;
}
