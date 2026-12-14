/**
 * `host.classify`: typed questions about a JSON state, answered by the owner's classifier model (Settings → Function
 * models). It never falls back to another model, and every failure comes back as `pending` with a fixed reason, never
 * the provider's error text. Route's budget is the money cap; this adds a pause after a rejected key, a daily call cap
 * per purpose and an in-memory answer cache. A verdict may wake, label or suggest; it is never a permission. The pause
 * and the daily counts are per process and start over on restart, and Route's budget caps only Route models: another
 * provider's classifier is limited only by the daily count.
 */
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
    ClassifierAnswer,
    ClassifierApi,
    ClassifierModel,
    ClassifierContext,
    ClassifierQuestion,
    ClassifierResult,
    ImageContent,
    Usage,
} from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { LOCAL_CLASSIFIER_SPEC, type LocalClassifier } from "../../local-classifier.ts";
import { matchLocalClassifyRequest } from "../../local-classifier/serialize.ts";
import { recordUsage } from "../../sessions/lifecycle/titles.ts";
import { configuredClassifier } from "./function-models.ts";

export const CLASSIFY_LIMITS = {
    questions: 50,
    timeoutMs: 10_000,
    pauseMs: 15 * 60_000,
    callsPerDay: 2_000,
    cacheEntries: 500,
    cacheMs: 24 * 60 * 60_000,
} as const;

export type ClassifyRequest = {
    /** A short tag for logs and the daily cap, such as `skill-sort` or `feedback`. */
    purpose: string;
    /** Only what the question needs: it goes to the classifier's provider. */
    state: ClassifierContext["state"];
    questions: Record<string, ClassifierQuestion>;
    images?: ImageContent[];
    /**
     * Where to run this request: `"default"` (omitted) uses the owner's cloud `classifyModel`;
     * `"local"` uses opt-in Pulse Nano on CPU and never falls back to the cloud classifier.
     */
    target?: "default" | "local";
};

export type ClassifyPending =
    "unconfigured" | "unavailable" | "timeout" | "refused" | "paused" | "over-cap" | "error";

export type ClassifyResult =
    | {
          status: "answered";
          model: string;
          answers: Record<string, ClassifierAnswer>;
          /** Questions the model refused even when asked alone: the caller treats them as pending. */
          refused: string[];
          usage?: Usage;
      }
    | { status: "pending"; reason: ClassifyPending };

/** Internal admission and accounting for an unattended caller, once per actual provider request. */
export type ClassifierDispatch = {
    admit(): Promise<ClassifyPending | undefined>;
    settle(model: ClassifierModel<ClassifierApi>, usage: Usage | undefined): Promise<void>;
};

type Answered = Extract<ClassifyResult, { status: "answered" }>;
type Attempt = { result: ClassifierResult } | { stop: ClassifyPending };

const REJECTED_KEY = new Set([401, 402, 403]);

function httpStatus(message: string | undefined): number | undefined {
    const status = /\((\d{3})\)/.exec(message ?? "")?.[1];

    return status === undefined ? undefined : Number(status);
}

/** JSON with object keys sorted at every depth (array order kept), so the same state always makes the same key. */
function canonical(value: unknown): string {
    if (Array.isArray(value)) {
        return `[${value.map(canonical).join(",")}]`;
    }

    if (typeof value === "object" && value !== null) {
        const entries = Object.entries(value)
            .filter(([, each]) => each !== undefined)
            .sort(([left], [right]) => (left < right ? -1 : 1));

        return `{${entries.map(([key, each]) => `${JSON.stringify(key)}:${canonical(each)}`).join(",")}}`;
    }

    return JSON.stringify(value) ?? "null";
}

/** A request's whole budget: the owner's deadline and the caller's signal, shared by every attempt it makes. */
type Call = {
    request: ClassifyRequest;
    spec: string;
    signal: AbortSignal;
    deadline: AbortSignal;
    conversationId?: ConversationId;
    isEval: boolean;
    boundary?: ClassifierDispatch;
};

/** A redirect would replay the state at an address the owner did not choose. */
const noRedirect: typeof fetch = (url, init) => fetch(url, { ...init, redirect: "error" });

function classifierSlot(app: NadiApp, id: ConversationId | undefined) {
    if (id !== undefined && app.isEvalConversation(id)) {
        return { isEval: true, spec: app.trialEnvOptions(id)?.classifyModel };
    }

    return { isEval: false, spec: app.config.functionModels.classifyModel };
}

function classifyCacheKey(
    spec: string,
    request: ClassifyRequest,
    isEval: boolean,
): string | undefined {
    if (isEval || (request.images !== undefined && request.images.length > 0)) {
        return undefined;
    }

    return createHash("sha256")
        .update(canonical([spec, request.state, request.questions]))
        .digest("hex");
}

function classifyFailure(result: ClassifierResult): ClassifyPending {
    const message = result.errorMessage ?? "";

    if (/refused to answer/.test(message)) {
        return "refused";
    }

    return /timed out/i.test(message) ? "timeout" : "error";
}

type Limiter = {
    pause?: { spec: string; until: number };
    days: Map<string, { day: string; calls: number }>;
};

async function dispatch(
    app: NadiApp,
    call: Call,
    model: ClassifierModel<ClassifierApi>,
    { questions, takeSlot }: { questions: ClassifierContext["questions"]; takeSlot: () => boolean },
): Promise<Attempt> {
    const { request, signal, conversationId: id } = call;
    const input = { state: request.state, questions, images: request.images };
    const admit = call.isEval ? app.trialEnvOptions(id!)?.admitClassifier : undefined;
    const reservation = admit && (await admit(model.contextWindow, input, signal));
    const stopped = { stop: call.deadline.aborted ? "timeout" : "over-cap" } as const;

    if (call.isEval && !reservation) {
        return stopped;
    }

    const requestSignal = reservation ? AbortSignal.any([signal, reservation.signal]) : signal;
    let usage: Usage | undefined;

    try {
        if (reservation && requestSignal.aborted) {
            return stopped;
        }

        const tried = await sendClassifier(app, call, model, input, requestSignal, takeSlot);

        usage = "result" in tried ? tried.result.usage : undefined;

        return tried;
    } finally {
        reservation?.settle(usage);
    }
}

async function sendClassifier(
    app: NadiApp,
    call: Call,
    model: ClassifierModel<ClassifierApi>,
    input: ClassifierContext,
    signal: AbortSignal,
    takeSlot: () => boolean,
): Promise<Attempt> {
    if (call.boundary) {
        const denied = await call.boundary.admit();

        if (denied) {
            return { stop: denied };
        }

        if (signal.aborted || classifierSlot(app, call.conversationId).spec !== call.spec) {
            return { stop: signal.aborted ? "timeout" : "unavailable" };
        }
    }

    if (!takeSlot()) {
        return { stop: call.deadline.aborted ? "timeout" : "over-cap" };
    }

    let result: ClassifierResult | undefined;

    try {
        result = await app.models.classify(model, input, {
            signal,
            fetch: noRedirect,
            maxRetries: 0,
        });

        return { result };
    } finally {
        await call.boundary?.settle(model, result?.usage);
    }
}

function takeDailySlot(days: Limiter["days"], purpose: string, now: number) {
    const day = new Date(now).toISOString().slice(0, 10);
    const used = days.get(purpose);
    const calls = used?.day === day ? used.calls : 0;

    if (calls < CLASSIFY_LIMITS.callsPerDay) {
        days.set(purpose, { day, calls: calls + 1 });

        return true;
    }

    return false;
}

export function createClassifier(
    app: NadiApp,
    now: () => number = Date.now,
    local?: LocalClassifier,
) {
    const [live, trials]: [Limiter, Limiter] = [{ days: new Map() }, { days: new Map() }];
    const cache = new Map<string, { at: number; answered: Answered }>();

    async function attempt(
        call: Call,
        model: ClassifierModel<ClassifierApi>,
        questions: Record<string, ClassifierQuestion>,
    ): Promise<Attempt> {
        const { request, spec, deadline } = call;
        const limiter = call.isEval ? trials : live;

        if (limiter.pause?.spec === spec && limiter.pause.until > now()) {
            return { stop: "paused" };
        }

        const tried = await dispatch(app, call, model, {
            questions,
            takeSlot: () => takeDailySlot(limiter.days, request.purpose, now()),
        });

        if ("stop" in tried) {
            return tried;
        }

        const { result } = tried;

        if (call.isEval && result.usage !== undefined) {
            await app.harness.commit(
                (tx) => recordUsage(tx, call.conversationId!, model, result.usage!),
                BACKGROUND_CONTEXT,
            );
        }

        if (deadline.aborted) {
            return { stop: "timeout" };
        }

        const status = httpStatus(result.errorMessage);

        if (result.usage !== undefined) {
            const { input, output, cost } = result.usage;

            app.log(
                `classify ${request.purpose}: ${input} in, ${output} out, $${cost.total.toFixed(6)}`,
            );
        }

        if (status !== undefined && REJECTED_KEY.has(status)) {
            limiter.pause = { spec, until: now() + CLASSIFY_LIMITS.pauseMs };
            app.log(`classify paused for 15 minutes: the provider rejected the key (${status})`);

            return { stop: "paused" };
        }

        return { result };
    }

    /** One refusal fails the whole call, so each question is asked once alone and only the refused ones stay pending. */
    async function askAlone(call: Call): Promise<ClassifyResult> {
        const { request, spec, signal } = call;
        const answers: Record<string, ClassifierAnswer> = {};
        const refused: string[] = [];

        for (const [name, question] of Object.entries(request.questions)) {
            // The owner may have turned the slot off or changed it while this batch was resolving.
            const { spec: slot } = classifierSlot(app, call.conversationId);

            if (slot !== spec) {
                return {
                    status: "pending",
                    reason: slot === undefined ? "unconfigured" : "unavailable",
                };
            }

            const model = await configuredClassifier(app, spec, signal).catch(() => undefined);

            if (model === undefined) {
                return {
                    status: "pending",
                    reason: call.deadline.aborted ? "timeout" : "unavailable",
                };
            }

            const tried = await attempt(call, model, { [name]: question });

            if ("stop" in tried) {
                return { status: "pending", reason: tried.stop };
            }

            const answer = tried.result.answers[name];

            if (tried.result.stopReason === "stop" && answer !== undefined) {
                answers[name] = answer;
            } else if (classifyFailure(tried.result) === "refused") {
                refused.push(name);
            } else {
                return { status: "pending", reason: classifyFailure(tried.result) };
            }
        }

        if (refused.length === Object.keys(request.questions).length) {
            return { status: "pending", reason: "refused" };
        }

        return { status: "answered", model: spec, answers, refused };
    }

    async function classifyLocal(
        request: ClassifyRequest,
        signal?: AbortSignal,
    ): Promise<ClassifyResult> {
        if (app.config.functionModels.localClassifierEnabled !== true) {
            return { status: "pending", reason: "unconfigured" };
        }

        if (local === undefined || !local.isReady()) {
            return { status: "pending", reason: "unavailable" };
        }

        const count = Object.keys(request.questions).length;

        if (count < 1 || count > CLASSIFY_LIMITS.questions) {
            return { status: "pending", reason: "error" };
        }

        if (matchLocalClassifyRequest(request) === undefined) {
            return { status: "pending", reason: "unavailable" };
        }

        const deadline = AbortSignal.timeout(CLASSIFY_LIMITS.timeoutMs);
        const combined = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);

        try {
            const answers = await local.classify(request, combined);

            if (deadline.aborted) {
                return { status: "pending", reason: "timeout" };
            }

            return {
                status: "answered",
                model: LOCAL_CLASSIFIER_SPEC,
                answers,
                refused: [],
            };
        } catch {
            return { status: "pending", reason: deadline.aborted ? "timeout" : "error" };
        }
    }

    async function classify(
        request: ClassifyRequest,
        signal?: AbortSignal,
        conversationId?: ConversationId,
        boundary?: ClassifierDispatch,
    ): Promise<ClassifyResult> {
        if (request.target === "local") {
            return classifyLocal(request, signal);
        }

        const { isEval, spec } = classifierSlot(app, conversationId);
        const count = Object.keys(request.questions).length;

        if (spec === undefined) {
            return { status: "pending", reason: "unconfigured" };
        }

        // One deadline for the whole request, including every solo retry and Pi's auth lookup.
        const deadline = AbortSignal.timeout(CLASSIFY_LIMITS.timeoutMs);
        const call: Call = {
            request,
            spec,
            deadline,
            signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
            conversationId,
            isEval,
            boundary,
        };
        const model = await configuredClassifier(app, spec, call.signal).catch(() => undefined);

        if (model === undefined) {
            return { status: "pending", reason: deadline.aborted ? "timeout" : "unavailable" };
        }

        if (count < 1 || count > CLASSIFY_LIMITS.questions) {
            return { status: "pending", reason: "error" };
        }

        const key = classifyCacheKey(spec, request, isEval);
        const cached = key === undefined ? undefined : cache.get(key);

        if (key !== undefined && cached !== undefined) {
            cache.delete(key);

            if (now() - cached.at < CLASSIFY_LIMITS.cacheMs) {
                cache.set(key, cached);

                return cached.answered;
            }
        }

        const tried = await attempt(call, model, request.questions);

        if ("stop" in tried) {
            return { status: "pending", reason: tried.stop };
        }

        const { result } = tried;

        if (result.stopReason === "stop") {
            const answered: Answered = {
                status: "answered",
                model: spec,
                answers: result.answers,
                refused: [],
                usage: result.usage,
            };

            if (key !== undefined) {
                cache.set(key, { at: now(), answered });

                if (cache.size > CLASSIFY_LIMITS.cacheEntries) {
                    cache.delete(cache.keys().next().value!);
                }
            }

            return answered;
        }

        if (classifyFailure(result) === "refused" && count > 1) {
            return askAlone(call);
        }

        return { status: "pending", reason: classifyFailure(result) };
    }

    /** Choosing another classifier model in Settings ends a pause at once. */
    function endPause(): void {
        live.pause = undefined;
    }

    return { classify, endPause };
}
