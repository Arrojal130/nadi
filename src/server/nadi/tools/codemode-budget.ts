import { CODEMODE_OPTIONS_PREFIX, parseCodemodeSource } from "@earendil-works/pi-codemode/source";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import {
    defineExtension,
    hook,
    ToolTask,
    type Harness,
    type ConversationId,
    type TaskId,
    type Tx,
} from "@earendil-works/pi-durable";
import { CodemodeBudgetDoc } from "../../storage/docs.ts";

import { limitRow } from "../../runtime/limits.ts";

const SCRIPT_TIMEOUT_MS = limitRow("codemodeTimeoutSeconds").default * 1000;

export const SCRIPT_CALLS = 200;
const SCRIPT_CONCURRENCY = 8;

function capTimeout(source: string, limitMs: number) {
    const { code, options } = parseCodemodeSource(source);
    const capped = {
        timeout_ms: Math.min(options.timeoutMs ?? limitMs, limitMs),
        max_output_tokens: options.maxOutputTokens,
    };
    // With an options line, the parser already leaves its newline in the code.
    const separator = code === source ? "\n" : "";

    return {
        code: `${CODEMODE_OPTIONS_PREFIX} ${JSON.stringify(capped)}${separator}${code}`,
        timeoutMs: capped.timeout_ms,
    };
}

/** One durable admission line for Codemode execution budgets. */
async function admit(
    tx: Tx,
    parent: TaskId,
    taskId: TaskId,
    now: number,
): Promise<string | undefined> {
    const budget = await tx.doc(CodemodeBudgetDoc, parent);
    const id = String(taskId);

    if (budget.deadline !== undefined && now >= budget.deadline) {
        return "Codemode script deadline passed";
    }

    if (Object.hasOwn(budget.calls, id)) {
        return; // The hook may re-enter before Durable records execution intent.
    }

    if (Object.keys(budget.calls).length >= SCRIPT_CALLS) {
        return `Codemode call limit: at most ${SCRIPT_CALLS} nested calls per script`;
    }

    const active: TaskId[] = [];

    for (const prior of budget.active) {
        // afterTool runs before settlement. A crash in that gap can replay execute without beforeTool.
        if ((await tx.task(prior))?.state.status !== "terminal") {
            active.push(prior);
        }
    }

    budget.active = active;

    if (active.length >= SCRIPT_CONCURRENCY) {
        return `Codemode concurrency limit: at most ${SCRIPT_CONCURRENCY} nested calls in flight`;
    }

    budget.calls[id] = true;
    budget.active.push(taskId);

    return undefined;
}

export function createCodemodeBudgetExtension(
    harness: () => Harness,
    scriptLimitMs: (id: ConversationId) => number = () => SCRIPT_TIMEOUT_MS,
) {
    return defineExtension({
        name: "noid-codemode-budget",
        hooks: [
            hook(ToolTask, {
                async beforeTool(call, api, context) {
                    if (call.name === CODEMODE_TOOL_NAME) {
                        const { code, timeoutMs } = capTimeout(
                            String(call.arguments.code),
                            scriptLimitMs(api.conversationId),
                        );
                        const deadline = api.now() + timeoutMs;

                        await harness().commit(async (tx) => {
                            const budget = await tx.doc(CodemodeBudgetDoc, api.taskId);

                            budget.enabled = true;
                            budget.deadline ??= deadline;
                        }, context);

                        // Durable records the capped arguments as intent before starting the VM.
                        return { arguments: { ...call.arguments, code } };
                    }

                    const parent = call.parent?.taskId;

                    if (
                        parent === undefined ||
                        !(await api.snapshot(CodemodeBudgetDoc, parent, context))?.enabled
                    ) {
                        return;
                    }

                    const block = await harness().commit(
                        (tx) => admit(tx, parent, api.taskId, api.now()),
                        context,
                    );

                    return block === undefined ? undefined : { block };
                },
                async afterTool(call, _result, api, context) {
                    const parent = call.parent?.taskId;

                    if (
                        parent === undefined ||
                        !(await api.snapshot(CodemodeBudgetDoc, parent, context))?.enabled
                    ) {
                        return;
                    }

                    await harness().commit(async (tx) => {
                        const budget = await tx.doc(CodemodeBudgetDoc, parent);
                        const id = String(api.taskId);

                        // Only a later admission observing a terminal task can reclaim this slot.
                        if (Object.hasOwn(budget.calls, id)) {
                            budget.calls[id] = false;
                        }
                    }, context);
                },
            }),
        ],
    });
}
