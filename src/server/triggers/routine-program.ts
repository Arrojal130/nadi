/** Server-only admission. A routine observation never posts a submission or admits its reserved chat. */
import type { Context } from "@earendil-works/chord/context";
import { compile, lit, obj, opt, str, union, arr } from "@earendil-works/pi-schema";
import {
    AgentDoc,
    defineExtension,
    defineTask,
    hook,
    NestedCallDoc,
    ToolTask,
    wrapTool,
    type ConversationId,
    type TaskId,
    type ToolRegistration,
    type JsonObject,
    type NestedCallState,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../app.ts";
import type { Schedule } from "../storage/docs.ts";
import { HttpError } from "../runtime/errors.ts";
import { startProfileSession } from "../nadi/bots/coordination/profile-sessions.ts";
import { planActions } from "./program-actions.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import { CodemodeBudgetDoc, ProgramGrantDoc, SessionsDoc, ToolOutputDoc } from "../storage/docs.ts";
import {
    activeProgram,
    hashProgram,
    programAccess,
    programReader,
    PROGRAM_EXTENSION,
} from "./program-access.ts";

import { parseAmbiguity, type Ambiguity } from "./program-classify.ts";

export type ProgramRequest = {
    target?: { home: number; schedule: string };
    program: string;
    revision: number;
    occurrence: string;
    source: string;
    event: JsonObject;
    state: JsonObject;
};
export type OrdinaryDecision = {
    reason: string;
    state?: JsonObject;
    actions?: string[];
    operation?: string;
} & ({ kind: "skip" } | { kind: "wake" | "report"; text: string });
export type ProgramDecision = OrdinaryDecision | { kind: "error"; reason: string };
export type Observation = ProgramDecision | Ambiguity;
const failure = (reason: string): ProgramDecision => ({ kind: "error", reason });
const bounded = (value: unknown, max: number) => Buffer.byteLength(JSON.stringify(value)) <= max;

const common = {
    actions: opt(arr(str())),
    operation: opt(str({ minLength: 1, maxLength: 128 })),
    reason: str({ minLength: 1, maxLength: 512 }),
    state: opt(obj({}, { open: true })),
};
const schema = compile(
    union([
        obj({ ...common, kind: lit("skip") }),
        obj({
            ...common,
            kind: union([lit("report"), lit("wake")]),
            text: str({ minLength: 1, maxLength: 8192 }),
        }),
    ]),
);

function decision(value: unknown): OrdinaryDecision {
    if (!schema.check(value) || !value.reason.trim()) {
        throw new Error();
    }

    if (value.state && !bounded(value.state, 8192)) {
        throw new Error();
    }

    if (value.kind !== "skip" && !value.text.trim()) {
        throw new Error();
    }

    return value;
}

// Pi emits the execution header then one text block. Truncated output has a warning prefix,
// never valid JSON. Do not recover a decision from a partial result or a caught tool refusal.
function decode(result: NestedCallState["result"]): Observation {
    const details = result?.details as
        { calls?: { status: string }[]; fullOutputPath?: string } | undefined;

    if (
        result?.isError !== false ||
        result.diagnostics.length ||
        !details?.calls ||
        details.fullOutputPath ||
        details.calls.some((call) => call.status !== "ok")
    ) {
        return failure("Program or tool call failed");
    }

    const blocks = result.structuredOutput;

    if (!Array.isArray(blocks) || blocks.length !== 2) {
        return failure("Expected one program decision");
    }

    const output = blocks[1] as JsonObject;

    if (output.type !== "text" || typeof output.text !== "string") {
        return failure("Expected a text decision");
    }

    return parseDecision(output.text);
}

export function parseDecision(raw: string): Observation {
    try {
        const value: unknown = JSON.parse(raw);

        if (!bounded(value, 16384)) {
            throw new Error();
        }

        return parseAmbiguity(value, decision) ?? decision(value);
    } catch {
        return failure("Invalid or oversized program decision");
    }
}

export function programEvent(
    item: Schedule,
    at: number,
    manual: boolean,
    payload?: unknown,
): JsonObject {
    const name = item.text;

    if (!item.program?.trigger) {
        return { kind: "schedule", name, at, manual };
    }

    if (typeof payload !== "string" || !payload.trim()) {
        throw new HttpError(400, "Enter a simulated payload.");
    }

    const event = { kind: "webhook", name, at, payload };

    if (!bounded(event, 16384)) {
        throw new HttpError(413, "Webhook payload too large.");
    }

    return event;
}

export function programBody({
    source,
    event,
    state,
}: Pick<ProgramRequest, "source" | "event" | "state">) {
    const data = JSON.stringify(JSON.stringify({ event, state }));

    return (
        '// @options: {"max_output_tokens":4096}\nconst {event,state}=JSON.parse(' +
        data +
        ");\n" +
        source
    );
}

function observation(app: NadiApp) {
    return defineTask<ProgramRequest, { phase: "observe" }, Observation>({
        name: PROGRAM_EXTENSION,
        version: 1,
        initial: () => ({ phase: "observe" }),
        phases: {
            async observe(task, runtime, ctx) {
                const parent = runtime.taskId;
                const key = "program";
                const parentCallId = "observe-" + parent;

                await runtime.commit(async (tx) => {
                    const slot = await tx.doc(NestedCallDoc, parent, key, null);

                    slot.kind = "nested";
                    slot.taskId ??= await tx.createTask(
                        ToolTask,
                        {
                            kind: "nested",
                            parent,
                            parentCallId,
                            key,
                            call: {
                                type: "toolCall",
                                name: "codemode",
                                id: parentCallId + "/program",
                                arguments: { code: programBody(task.input) },
                            },
                        },
                        { ownership: { kind: "task", taskId: parent } },
                    );

                    return undefined;
                }, ctx);
                const member = () => runtime.snapshot(NestedCallDoc, parent, key, ctx);
                const vm = (await member())!.taskId!;
                const settled = await runtime.waitForTask(vm, ctx);
                let result: Observation;

                try {
                    const grant = await activeProgram(app, runtime.conversationId, ctx);

                    result = decode(
                        settled.state.outcome.status === "completed"
                            ? (await member())?.result
                            : undefined,
                    );

                    if (result.kind !== "classify") {
                        await planActions(app, runtime, task.input, grant, result, ctx);
                    }
                } catch {
                    result = failure("Program authorization changed or action refused");
                }

                await runtime.commit(
                    () => ({ status: "terminal", outcome: { status: "completed", result } }),
                    ctx,
                );
            },
        },
        abort: (_task, runtime, ctx) =>
            runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
    });
}

export function programExtension(app: NadiApp) {
    return defineExtension({
        name: PROGRAM_EXTENSION,
        tasks: [observation(app)],
        wraps: [
            wrapTool({ name: "codemode" } as ToolRegistration, (tool) => ({
                ...tool,
                callers: ["tools"],
                async execute(args, api, ctx) {
                    if (
                        !programReader(api.env) ||
                        !(await api.snapshot(CodemodeBudgetDoc, api.taskId, ctx))?.enabled
                    ) {
                        throw new Error("Missing observation boundary");
                    }

                    return tool.execute(args, api, ctx);
                },
            })),
        ],
        hooks: [
            hook(ToolTask, {
                async beforeTool(call, api, ctx) {
                    await programAccess(app, api, call.name, call.arguments, ctx);
                },
                async afterTool(call, result, api, ctx) {
                    if (result.isError || call.name === "codemode") {
                        return;
                    }

                    const clipped = await api.snapshot(
                        ToolOutputDoc,
                        api.conversationId,
                        String(api.taskId),
                        ctx,
                    );

                    if (
                        clipped ||
                        result.diagnostics?.length ||
                        result.output?.some((b) => b.type !== "text")
                    ) {
                        return { isError: true };
                    }

                    await activeProgram(app, api.conversationId, ctx);
                },
            }),
        ],
    });
}

const selected = new Set([
    "coding-tools",
    "pocket-core",
    "noid-tool-policy",
    "noid-codemode-budget",
    "noid-repeat-guard",
    "pocket-guard",
    "pocket-codemode",
]);

function checkRequest(input: ProgramRequest) {
    if (
        !/^[a-zA-Z0-9_-]{1,128}$/.test(input.program) ||
        !input.occurrence ||
        input.occurrence.length > 256 ||
        !Number.isSafeInteger(input.revision)
    ) {
        throw new Error("Invalid program identity");
    }

    if (
        !input.source.trim() ||
        Buffer.byteLength(input.source) > 32768 ||
        !bounded(input.event, 16384) ||
        !bounded(input.state, 8192)
    ) {
        throw new Error("Invalid or oversized program input");
    }
}

/** Resolves to the original task on retry. The caller waits for its typed result separately. */
export async function startProgram(
    app: NadiApp,
    anchor: ConversationId,
    request: ProgramRequest,
    ctx: Context,
) {
    const input = structuredClone(request);

    checkRequest(input);
    const owner = ownerOf(app);

    if (!owner || !app.isOwnerPrivateSession(owner, anchor)) {
        throw new Error("A private bot is required");
    }

    const key = "observe-" + hashProgram(JSON.stringify([anchor, input.program, input.occurrence]));
    const inputHash = hashProgram(JSON.stringify(input));
    const { id } = await startProfileSession(app, owner, anchor, key, {
        origin: "routine-run",
        routineRun: { home: Number(anchor), schedule: input.program, key },
    });
    const agent = await (await app.conversation(id)).agent(ctx);
    const extensions = agent.extensions
        .map((e) => e.name)
        .filter((name) => selected.has(name) || name.startsWith("noid-mcp-"));
    const taskId = await app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(id)];

        if (meta?.routineRun?.key !== key || meta.routineRun.admitted || meta.archived) {
            throw new Error("Invalid reservation");
        }

        if (meta.program) {
            if (meta.program.inputHash !== inputHash) {
                throw new Error("Occurrence inputs changed");
            }

            return meta.program.root as TaskId<Observation>;
        }

        const { grant } = await tx.doc(ProgramGrantDoc, anchor, input.program, null);

        if (
            !grant ||
            grant.revision !== input.revision ||
            grant.sourceHash !== hashProgram(input.source) ||
            grant.reads.length > 16 ||
            !bounded(grant, 16384)
        ) {
            throw new Error("Unapproved program revision");
        }

        const state = await tx.doc(AgentDoc, id);
        const wanted = new Set(["codemode", ...grant.reads.map((r) => r.tool)]);
        const existing = new Set(
            [...agent.tools, ...agent.callable, ...agent.deferred].map((t) => t.name),
        );

        state.tools = [...wanted].filter((name) => existing.has(name));
        state.modelTools = [];
        state.extensions = [...extensions, PROGRAM_EXTENSION];
        delete state.model;
        const root = await tx.createTask(observation(app), input, {
            conversationId: id,
            ownership: { kind: "conversation" },
        });

        meta.program = { root, inputHash, grantHash: hashProgram(JSON.stringify(grant)) };

        return root;
    }, ctx);

    return { id, taskId };
}
