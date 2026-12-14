/**
 * Server-side facade for bot automation tools (`gate`, `routine`, `webhook`).
 * Allows owner bot turns (direct chats, delegations, bot-mail, requested-result wakes, group chats,
 * and routines) while blocking external webhooks, guests/shared sessions, and eval trials; enforces
 * private target checks, allowlisted outputs (never leaking webhook URLs or secrets to model traces),
 * gate reference checks, and rate limits.
 */
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as context, type Context } from "@earendil-works/chord/context";
import {
    prepareProgram,
    programPath,
    replaceProgram,
    type PreparedProgram,
} from "./program-config.ts";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import type { NadiApp } from "../app.ts";
import type { User } from "../runtime/config.ts";
import { HooksDoc, ScheduleDoc, SessionsDoc } from "../storage/docs.ts";
import { HttpError } from "../runtime/errors.ts";
import {
    deleteGateScript,
    type GateEvent,
    type GateListEntry,
    type GateLogEntry,
    type GateRun,
    type GateState,
    listGates,
    readGateScript,
    runGate,
    writeGateScript,
} from "../access/gates.ts";
import type { HookView } from "./hooks.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import type { ScriptOutcome } from "./routine-delivery.ts";
import {
    createRoutine,
    type CronRoutineRow,
    listRoutines,
    resolveBotAnchor,
    type RoutineCreateResponse,
} from "./routines.ts";

export type ToolTurnRef = {
    conversationId: ConversationId;
    taskId: TaskId;
    callId: string;
};

export type SafeRoutineSummary = Pick<
    CronRoutineRow,
    | "sessionId"
    | "sessionLink"
    | "title"
    | "botName"
    | "scheduleId"
    | "text"
    | "repeat"
    | "next"
    | "zone"
    | "runs"
    | "gate"
    | "script"
    | "runIn"
    | "ended"
    | "times"
    | "drop"
    | "finished"
    | "capReached"
    | "budget"
    | "held"
    | "lastOutcome"
> & { program?: Pick<NonNullable<CronRoutineRow["program"]>, "revision" | "path" | "hook"> };

export type SafeWebhookSummary = {
    id: string;
    name: string;
    target: number;
    targetTitle: string;
    signed: boolean;
    anyone: boolean;
    gate?: string;
    count: number;
    lastAt?: number;
    lastOutcome?: GateLogEntry;
};

export type AutomationFacade = {
    configureProgram(
        turn: ToolTurnRef,
        args: Record<string, unknown>,
        ctx: Context,
    ): Promise<string>;
    listGates(turn: ToolTurnRef): Promise<{ dir: string; gates: GateListEntry[] }>;
    readGate(turn: ToolTurnRef, name: string): Promise<{ name: string; content: string }>;
    writeGate(
        turn: ToolTurnRef,
        name: string,
        content: string,
    ): Promise<{ name: string; path: string; runnable: true }>;
    testGate(
        turn: ToolTurnRef,
        name: string,
        input?: { event?: Partial<GateEvent>; state?: GateState | null },
    ): Promise<GateRun>;
    deleteGate(turn: ToolTurnRef, name: string): Promise<{ name: string; deleted: boolean }>;
    listRoutines(turn: ToolTurnRef): Promise<SafeRoutineSummary[]>;
    createRoutine(
        turn: ToolTurnRef,
        input: {
            bot: unknown;
            title?: unknown;
            when: unknown;
            prompt: unknown;
            gate?: unknown;
            budgetUnit?: unknown;
            budgetLimit?: unknown;
            script?: unknown;
            /** Omit for the default; "own" keeps the routine's chat, "here" or an id targets an existing one. */
            chat?: unknown;
            times?: unknown;
            /** Omitted: true when `times` is set. */
            drop?: unknown;
        },
    ): Promise<RoutineCreateResponse>;
    setRoutineChat(
        turn: ToolTurnRef,
        session: unknown,
        scheduleId: unknown,
        chat: unknown,
    ): Promise<{ sessionId: number; scheduleId: string; runIn?: number; perRun?: true }>;
    setRoutineGate(
        turn: ToolTurnRef,
        session: unknown,
        scheduleId: unknown,
        gate: unknown,
    ): Promise<{ sessionId: number; scheduleId: string; gate?: string }>;
    runRoutine(
        turn: ToolTurnRef,
        session: unknown,
        scheduleId: unknown,
    ): Promise<{ sessionId: number; scheduleId: string; started: true; ran?: ScriptOutcome }>;
    cancelRoutine(
        turn: ToolTurnRef,
        session: unknown,
        scheduleId: unknown,
    ): Promise<{ sessionId: number; scheduleId: string; cancelled: boolean }>;
    listWebhooks(turn: ToolTurnRef): Promise<SafeWebhookSummary[]>;
    addWebhook(
        turn: ToolTurnRef,
        input: {
            name: unknown;
            instructions?: unknown;
            target?: unknown;
            signed?: unknown;
            anyone?: unknown;
            gate?: unknown;
        },
    ): Promise<SafeWebhookSummary>;
    setWebhookGate(turn: ToolTurnRef, id: unknown, gate: unknown): Promise<SafeWebhookSummary>;
    rotateWebhook(turn: ToolTurnRef, id: unknown): Promise<SafeWebhookSummary>;
    removeWebhook(turn: ToolTurnRef, id: unknown): Promise<{ id: string; name: string }>;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

function toolAttemptId(turn: ToolTurnRef): string {
    const hash = createHash("sha256")
        .update(`${String(turn.taskId)}:${turn.callId}`)
        .digest("hex")
        .slice(0, 32);

    return `tool-${hash}`;
}

async function authorizeTurn(app: NadiApp, turn: ToolTurnRef): Promise<User> {
    const owner = ownerOf(app);

    if (
        owner === undefined ||
        owner.sessions !== undefined ||
        app.cwdOf(turn.conversationId).startsWith("eval://") ||
        app.config.hasSessionInvite(String(turn.conversationId), app.now())
    ) {
        throw new HttpError(
            403,
            "Automation tools require a private owner conversation (no guests, invites, or eval trials).",
        );
    }

    const ok = await app.isPrivateOwnerAutomationTurn(turn.conversationId, turn.taskId);

    if (!ok) {
        throw new HttpError(
            403,
            "Automation tools are blocked during external webhook turns, guest/shared sessions, and eval trials.",
        );
    }

    return owner;
}

function requirePrivateOwnerTarget(app: NadiApp, owner: User, targetId: ConversationId): void {
    const meta = app.sessionMeta(targetId);

    if (meta === undefined) {
        throw new HttpError(404, `No such session /s/${String(targetId)}.`);
    }

    app.requireSee(owner, targetId);
    app.requireSteer(owner);

    if (
        app.cwdOf(targetId).startsWith("eval://") ||
        app.config.hasSessionInvite(String(targetId), app.now()) ||
        app.config.users.some((user) => user.id !== owner.id && app.canSee(user, targetId))
    ) {
        throw new HttpError(
            403,
            `Target session /s/${String(targetId)} must be a private owner session (no guests, invites, or eval trials).`,
        );
    }
}

function parseSessionId(value: unknown, label: string): ConversationId {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new HttpError(400, `${label} must be a numeric session id.`);
    }

    return value as unknown as ConversationId;
}

/**
 * A chat a tool points a routine at must be a private owner session, and only Om may make Om act: from another bot's
 * turn, Om's chats are refused.
 */
function requireRoutineChat(
    app: NadiApp,
    owner: User,
    turn: ToolTurnRef,
    chat: ConversationId,
): void {
    requirePrivateOwnerTarget(app, owner, chat);

    if (app.bots.of(chat)?.main === true && app.bots.of(turn.conversationId)?.main !== true) {
        throw new HttpError(403, "Only Om or the owner can make a routine run in Om's chat.");
    }
}

/** The tool's `chat`: undefined for the routine's own, else a session the caller may point a routine at. */
function resolveRoutineChat(
    app: NadiApp,
    owner: User,
    turn: ToolTurnRef,
    raw: unknown,
): number | undefined {
    if (raw === undefined || raw === null || raw === "" || raw === "own") {
        return undefined;
    }

    const id =
        raw === "here"
            ? turn.conversationId
            : parseSessionId(typeof raw === "string" ? Number(raw) : raw, "chat");

    requireRoutineChat(app, owner, turn, id);

    return Number(id);
}

/** A routine already pointed at a chat keeps the same rule when a tool runs, changes or stops it. */
async function requireRoutineCaller(
    app: NadiApp,
    owner: User,
    turn: ToolTurnRef,
    home: ConversationId,
    scheduleId: string,
): Promise<void> {
    requirePrivateOwnerTarget(app, owner, home);
    const item = (await app.schedules.list(home)).find((each) => each.id === scheduleId);
    const chat = item?.runIn?.chat as ConversationId | undefined;

    if (item?.program?.trigger) {
        const facts = await app.turnFacts(turn.conversationId, turn.taskId);
        const allows = await app.toolPolicies.allows(turn.conversationId, context);

        if (facts?.origin !== "direct-owner" || !facts.written || !allows("webhook")) {
            throw new HttpError(
                403,
                "Managing this program requires the owner and webhook permission.",
            );
        }
    }

    if (chat !== undefined && app.sessionMeta(chat) !== undefined) {
        requireRoutineChat(app, owner, turn, chat);
    }
}

function parseNonEmptyId(value: unknown, label: string): string {
    if (typeof value !== "string" || value.trim() === "") {
        throw new HttpError(400, `Provide ${label}.`);
    }

    return value.trim();
}

function resolveWebhookTarget(
    app: NadiApp,
    owner: User,
    source: ConversationId,
    raw: unknown,
): ConversationId {
    if (raw === undefined || raw === null || raw === "" || raw === "here") {
        requirePrivateOwnerTarget(app, owner, source);

        return source;
    }

    if (raw === "main" || raw === "noid") {
        const main = app.sessionTools.available(owner)
            ? app.sessionTools.mainBotSession()
            : undefined;

        if (main === undefined) {
            throw new HttpError(400, "The main bot's session is not available.");
        }

        requirePrivateOwnerTarget(app, owner, main);

        return main;
    }

    const parsed = parseSessionId(raw, "target");

    requirePrivateOwnerTarget(app, owner, parsed);

    return parsed;
}

function safeWebhookSummary(app: NadiApp, view: HookView): SafeWebhookSummary {
    const target = view.target as unknown as ConversationId;
    const targetTitle = app.sessionMeta(target)?.title ?? "New session";
    const lastOutcome = view.gateLog?.[0];

    return {
        id: view.id,
        name: view.name,
        target: view.target,
        targetTitle,
        signed: view.signed === true,
        anyone: view.anyone === true,
        ...(view.gate === undefined ? {} : { gate: view.gate }),
        count: view.count,
        ...(view.lastAt === undefined ? {} : { lastAt: view.lastAt }),
        ...(lastOutcome === undefined ? {} : { lastOutcome }),
    };
}

function safeRoutineSummary(row: CronRoutineRow): SafeRoutineSummary {
    const p = row.program;

    return {
        sessionId: row.sessionId,
        sessionLink: row.sessionLink,
        title: row.title,
        ...(row.botName === undefined ? {} : { botName: row.botName }),
        scheduleId: row.scheduleId,
        text: row.text,
        ...(row.repeat === undefined ? {} : { repeat: row.repeat }),
        next: row.next,
        zone: row.zone,
        runs: row.runs,
        ...(row.gate === undefined ? {} : { gate: row.gate }),
        ...(row.script === undefined ? {} : { script: row.script }),
        ...(p ? { program: { revision: p.revision, path: p.path, hook: p.hook } } : {}),
        ...(row.runIn === undefined ? {} : { runIn: row.runIn }),
        ...(row.ended === undefined ? {} : { ended: row.ended }),
        ...(row.times === undefined ? {} : { times: row.times }),
        ...(row.drop === undefined ? {} : { drop: row.drop }),
        ...(row.finished === undefined ? {} : { finished: row.finished }),
        ...(row.capReached === undefined ? {} : { capReached: row.capReached }),
        ...(row.budget === undefined ? {} : { budget: row.budget }),
        ...(row.held === undefined ? {} : { held: row.held }),
        ...(row.lastOutcome === undefined ? {} : { lastOutcome: row.lastOutcome }),
    };
}

async function countIfBot<T>(app: NadiApp, turn: ToolTurnRef, work: () => Promise<T>): Promise<T> {
    if (app.bots.of(turn.conversationId) === undefined) {
        return work();
    }

    return app.sessionTools.countSchedule(turn.conversationId, `auto:${toolAttemptId(turn)}`, work);
}

/** Scan all stored schedules (including archived/held) and hooks (even if triggers are off) for gate references. */
async function gateReferences(app: NadiApp, name: string): Promise<string[]> {
    return app.harness.commit(async (tx) => {
        const refs: string[] = [];
        const { items: sessions } = await tx.doc(SessionsDoc);

        for (const [idStr, meta] of Object.entries(sessions)) {
            const convId = Number(idStr) as unknown as ConversationId;
            const { items: schedules } = await tx.doc(ScheduleDoc, convId);

            for (const schedule of Object.values(schedules)) {
                if (schedule.gate === name && schedule.ended === undefined) {
                    refs.push(`routine /s/${idStr} (${meta.title ?? "Untitled"} · ${schedule.id})`);
                }
            }
        }

        const { items: hooks } = await tx.doc(HooksDoc);

        for (const hook of Object.values(hooks)) {
            if (hook.gate === name) {
                refs.push(`webhook “${hook.name}” (${hook.id})`);
            }
        }

        return refs;
    }, context);
}

async function createRoutineForTool(
    app: NadiApp,
    turn: ToolTurnRef,
    input: Parameters<AutomationFacade["createRoutine"]>[1],
    program?: PreparedProgram,
): Promise<RoutineCreateResponse> {
    const owner = await authorizeTurn(app, turn);

    return countIfBot(app, turn, async () => {
        let budget: { unit: unknown; limit: unknown } | undefined;

        if (input.budgetUnit !== undefined || input.budgetLimit !== undefined) {
            budget = { unit: input.budgetUnit, limit: input.budgetLimit };
        }

        // A model made it: a bot's id, or `chat` for a chat with no bot.
        const maker = app.bots.of(turn.conversationId)?.id ?? "chat";
        const times = input.times ?? undefined;

        return createRoutine(
            app,
            owner,
            {
                attemptId: toolAttemptId(turn),
                bot: input.bot,
                title: input.title,
                text: input.prompt,
                script: input.script === true,
                runIn:
                    input.chat === "own" ? null : resolveRoutineChat(app, owner, turn, input.chat),
                when: input.when,
                zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                ...(input.gate === undefined || input.gate === "" ? {} : { gate: input.gate }),
                ...(budget === undefined ? {} : { budget }),
                ...(times === undefined ? {} : { times, drop: input.drop !== false }),
            },
            { madeBy: maker, program },
        );
    });
}

async function routineTarget(
    app: NadiApp,
    turn: ToolTurnRef,
    rawSession: unknown,
    rawScheduleId: unknown,
) {
    const owner = await authorizeTurn(app, turn);
    const sessionId = parseSessionId(rawSession, "session");
    const scheduleId = parseNonEmptyId(rawScheduleId, "scheduleId");

    await requireRoutineCaller(app, owner, turn, sessionId, scheduleId);

    return { owner, sessionId, scheduleId };
}

async function setRoutineChat(
    app: NadiApp,
    turn: ToolTurnRef,
    rawSession: unknown,
    rawScheduleId: unknown,
    rawChat: unknown,
) {
    const { owner, sessionId, scheduleId } = await routineTarget(
        app,
        turn,
        rawSession,
        rawScheduleId,
    );

    return countIfBot(app, turn, async () => {
        if (rawChat === "fresh") {
            const updated = await app.schedules.configureRun(sessionId, scheduleId, {
                fresh: true,
            });

            return { sessionId: Number(sessionId), scheduleId: updated.id, perRun: true as const };
        }

        const chat = resolveRoutineChat(app, owner, turn, rawChat);
        const updated = await app.schedules.setRunIn(sessionId, scheduleId, chat ?? null);

        return {
            sessionId: Number(sessionId),
            scheduleId: updated.id,
            ...(updated.runIn === undefined ? {} : { runIn: updated.runIn.chat }),
        };
    });
}

async function configureProgram(
    app: NadiApp,
    turn: ToolTurnRef,
    args: Record<string, unknown>,
    ctx: Context,
) {
    if (args.action === "set_program") {
        const { sessionId: home } = await routineTarget(app, turn, args.session, args.scheduleId);
        const spec = await replaceProgram(app, turn, home, args, ctx);

        return "Updated program revision " + spec.revision + " at ~/" + programPath(spec).join("/");
    }

    if (args.action !== "create" || args.gate || args.script || !args.title) {
        throw new HttpError(400, "Create programs with title, bot and time; omit gate and script.");
    }

    await authorizeTurn(app, turn);
    const target = resolveBotAnchor(app, args.bot);
    const trigger = args.when === "webhook" || args.when === "github" ? args.when : undefined;

    if (trigger && (args.times !== undefined || args.drop !== undefined)) {
        throw new HttpError(400, "Webhook programs have no timed runs.");
    }

    const program = await prepareProgram(
        app,
        turn,
        target.anchorId,
        { trigger, program: args.program, label: String(args.title) + " · " + String(args.when) },
        ctx,
    );
    const made = await createRoutineForTool(
        app,
        turn,
        {
            ...args,
            bot: target.botId,
            when: args.when,
            prompt: "[routine program] " + String(args.prompt ?? args.title),
            drop: args.drop === true,
        },
        program,
    );

    return (
        "Created program " +
        made.sessionLink +
        ", schedule " +
        made.schedule.id +
        ", revision 1 at ~/" +
        programPath(program.spec).join("/")
    );
}

/** Build the internal `host.automation` facade backed by `NadiApp`. */
export function createAutomationFacade(app: NadiApp): AutomationFacade {
    const gateOpts = () => app.schedules.gateCheckOptions();

    return {
        listGates: async (turn) => {
            await authorizeTurn(app, turn);

            return listGates(gateOpts());
        },

        readGate: async (turn, name) => {
            await authorizeTurn(app, turn);
            const content = readGateScript(name, gateOpts());

            return { name, content };
        },

        writeGate: async (turn, name, content) => {
            await authorizeTurn(app, turn);

            return countIfBot(app, turn, async () => writeGateScript(name, content, gateOpts()));
        },

        testGate: async (turn, name, input) => {
            await authorizeTurn(app, turn);

            return countIfBot(app, turn, async () => {
                const rawEvent = input?.event;
                const kind = rawEvent?.kind === "webhook" ? "webhook" : "schedule";
                const eventName =
                    typeof rawEvent?.name === "string" && rawEvent.name.trim() !== ""
                        ? rawEvent.name.trim()
                        : "test";
                const at =
                    typeof rawEvent?.at === "number" && Number.isFinite(rawEvent.at)
                        ? rawEvent.at
                        : app.now();
                const state =
                    input?.state === undefined || input.state === null
                        ? null
                        : isPlainObject(input.state)
                          ? input.state
                          : (() => {
                                throw new HttpError(400, "state must be a JSON object or null.");
                            })();
                const event: GateEvent = {
                    kind,
                    name: eventName,
                    at,
                    ...(rawEvent?.payload === undefined ? {} : { payload: rawEvent.payload }),
                };

                return runGate({
                    ...gateOpts(),
                    limits: app.schedules.gateRunLimits(),
                    name,
                    state,
                    event,
                });
            });
        },

        deleteGate: async (turn, name) => {
            await authorizeTurn(app, turn);

            return countIfBot(app, turn, async () => {
                const refs = await gateReferences(app, name);

                if (refs.length > 0) {
                    throw new HttpError(
                        409,
                        `Gate “${name}” is still attached to: ${refs.join(", ")}. Detach it first.`,
                    );
                }

                const deleted = deleteGateScript(name, gateOpts());

                return { name, deleted };
            });
        },

        listRoutines: async (turn) => {
            const owner = await authorizeTurn(app, turn);
            const { cron } = await listRoutines(app, owner);

            return cron.map(safeRoutineSummary);
        },

        configureProgram: (turn, args, ctx) => configureProgram(app, turn, args, ctx),
        createRoutine: (turn, input) => createRoutineForTool(app, turn, input),

        setRoutineChat: (turn, session, scheduleId, chat) =>
            setRoutineChat(app, turn, session, scheduleId, chat),

        setRoutineGate: async (turn, session, schedule, rawGate) => {
            const { sessionId, scheduleId } = await routineTarget(app, turn, session, schedule);
            const gate =
                rawGate === "" || rawGate === null || rawGate === undefined
                    ? null
                    : typeof rawGate === "string"
                      ? rawGate
                      : (() => {
                            throw new HttpError(400, "gate must be a gate name string or null.");
                        })();
            const updated = await app.schedules.setGate(sessionId, scheduleId, gate);

            return {
                sessionId: Number(sessionId),
                scheduleId: updated.id,
                ...(updated.gate === undefined ? {} : { gate: updated.gate }),
            };
        },

        runRoutine: async (turn, session, schedule) => {
            const { sessionId, scheduleId } = await routineTarget(app, turn, session, schedule);

            return countIfBot(app, turn, async () => {
                const ran = await app.schedules.runNow(sessionId, scheduleId, {
                    owner: true,
                    attempt: toolAttemptId(turn),
                });

                if (ran === undefined) {
                    throw new HttpError(404, `No such schedule ${scheduleId}.`);
                }

                return {
                    sessionId: Number(sessionId),
                    scheduleId,
                    started: true as const,
                    ...(ran.ran === undefined ? {} : { ran: ran.ran }),
                };
            });
        },

        cancelRoutine: async (turn, session, schedule) => {
            const { sessionId, scheduleId } = await routineTarget(app, turn, session, schedule);
            const cancelled = await app.schedules.cancel(sessionId, scheduleId);

            return { sessionId: Number(sessionId), scheduleId, cancelled: cancelled !== undefined };
        },

        listWebhooks: async (turn) => {
            const owner = await authorizeTurn(app, turn);
            const list = await app.hooks.list(owner);

            return list.map((view) => safeWebhookSummary(app, view));
        },

        addWebhook: async (turn, input) => {
            const owner = await authorizeTurn(app, turn);
            const targetId = resolveWebhookTarget(app, owner, turn.conversationId, input.target);

            return countIfBot(app, turn, async () => {
                const view = await app.hooks.add(owner, targetId, {
                    name: input.name,
                    instructions: input.instructions ?? "",
                    signed: input.signed === true,
                    anyone: input.anyone === true,
                    ...(input.gate === undefined || input.gate === "" ? {} : { gate: input.gate }),
                });

                return safeWebhookSummary(app, view);
            });
        },

        setWebhookGate: async (turn, rawId, rawGate) => {
            const owner = await authorizeTurn(app, turn);
            const id = parseNonEmptyId(rawId, "id");
            const gate =
                rawGate === "" || rawGate === null || rawGate === undefined ? null : rawGate;
            const view = await app.hooks.setGate(owner, id, gate);

            return safeWebhookSummary(app, view);
        },

        rotateWebhook: async (turn, rawId) => {
            const owner = await authorizeTurn(app, turn);
            const id = parseNonEmptyId(rawId, "id");

            return countIfBot(app, turn, async () => {
                const view = await app.hooks.rotate(owner, id);

                return safeWebhookSummary(app, view);
            });
        },

        removeWebhook: async (turn, rawId) => {
            const owner = await authorizeTurn(app, turn);
            const id = parseNonEmptyId(rawId, "id");
            const removed = await app.hooks.remove(owner, id);

            return { id: removed.id, name: removed.name };
        },
    };
}
