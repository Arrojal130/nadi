import { existsSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AgentDoc, configure, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import { findTailscale } from "../../launcher/access.ts";
import type { NadiApp } from "../app.ts";
import { findBrowser } from "../browser/discovery.ts";
import { requestSetupOmPlacement, setupOmPlacement } from "../nadi/computer/host-cutover.ts";
import { BUNDLED_SAMSKARA_BIN } from "../nadi/context/samskara-launch.ts";
import { APP_ROOT, type OnboardingState, type OnboardingStep } from "../runtime/config.ts";
import { HttpError } from "../runtime/errors.ts";
import { saveSpeed } from "../models/providers/request-speed.ts";
import { ChatDoc, RequestSpeedDoc, SessionsDoc } from "../storage/docs.ts";
import { type ApiRequest, json, readJson } from "./io.ts";

const steps: readonly OnboardingStep[] = ["model", "where", "browser", "memory", "om", "phone"];
const required = new Set<OnboardingStep>(["model", "om"]);
const SAMSKARA_FILE = "nadi-samskara.ts";

function initialState(): OnboardingState {
    return { step: "model", done: [], skipped: [], finished: false };
}

function onlyOm(catalogue: ReturnType<NadiApp["sessionCatalogue"]>, id: ConversationId): boolean {
    return Object.keys(catalogue).length === 1 && catalogue[String(id)]?.bot?.main === true;
}

async function pristine(app: NadiApp, id: ConversationId, autoOffer = true): Promise<boolean> {
    const eligible = () => !app.isBusy(id) && (!autoOffer || onlyOm(app.sessionCatalogue(), id));

    if (!eligible()) {
        return false;
    }

    const conversation = await app.conversation(id);
    const [page, chat] = await Promise.all([
        conversation.entries({}, 1, undefined, context),
        app.harness.snapshot(ChatDoc, id, context),
    ]);

    return (
        page.items.length === 0 &&
        !chat?.messages.some(({ kind }) => kind !== "event") &&
        eligible()
    );
}

function view(id: ConversationId | undefined, state: OnboardingState | null, offer = false) {
    const active = id !== undefined && state !== null && !state.finished;

    return {
        show: (id !== undefined && offer) || (active && state.reminder === undefined),
        showReminder: active && state.reminder === "card",
        state,
        omSessionId: id ?? null,
    };
}

async function readState(app: NadiApp, id: ConversationId | undefined) {
    const agent = id === undefined ? undefined : await app.agentState(id);
    const offer = app.config.onboarding === "new" && id !== undefined && (await pristine(app, id));
    const stored = app.config.onboarding;
    const state = typeof stored === "object" ? stored : null;
    const model = agent?.model;
    const omPlacement =
        id !== undefined && app.sessionMeta(id)?.omPlacementRequest !== undefined
            ? await setupOmPlacement(app, id)
            : undefined;

    return {
        ...view(id, state, stored === "new" && offer),
        omModel: model === undefined ? null : { provider: model.provider, modelId: model.modelId },
        ...(omPlacement === undefined ? {} : { omPlacement }),
    };
}

async function start(app: NadiApp, id: ConversationId) {
    const before = app.config.onboarding;

    if (typeof before === "object" && !before.finished) {
        return view(id, before);
    }

    if (before !== "new" || !(await pristine(app, id))) {
        throw new HttpError(409, "Setup is not offered automatically. Open it from Settings.");
    }

    // Another tab may already have started (or restarted) setup during the history read.
    const current = app.config.onboarding;

    if (typeof current === "object") {
        return view(id, current);
    }

    return save(app, id, initialState());
}

function save(app: NadiApp, id: ConversationId, state: OnboardingState) {
    app.config.saveOnboarding(state);

    return view(id, state);
}

/** Extra chats end the automatic offer, not setup's ownership of an unused Om. */
async function setupTarget(tx: Tx, app: NadiApp, id: ConversationId) {
    const { items } = await tx.doc(SessionsDoc);
    const meta = items[String(id)];

    if (!meta?.bot?.main || meta.modelSource !== undefined || app.isBusy(id)) {
        return;
    }

    if (!meta.setupModel && (!onlyOm(items, id) || (await tx.doc(AgentDoc, id)).model)) {
        return;
    }

    const chat = await tx.doc(ChatDoc, id);

    if (
        (await tx.latestEntryId(id)) === undefined &&
        chat.messages.every(({ kind }) => kind === "event")
    ) {
        return meta;
    }
}

async function seedUnusedOm({ app, user }: ApiRequest, id: ConversationId) {
    const choice = app.config.defaultModel;

    if (
        !choice ||
        app.signInNeeded(choice.provider) ||
        !app.models
            .getAvailableSnapshot()
            .some((m) => m.provider === choice.provider && m.id === choice.modelId)
    ) {
        throw new HttpError(409, "Choose an available default model.");
    }

    if (!(await pristine(app, id, false))) {
        return;
    }

    app.requireSee(user, id);
    await app.requireDriver(id, user);
    const initial = app.commands.defaultModel();

    await app.harness.commit(async (tx) => {
        const meta = await setupTarget(tx, app, id);

        if (!meta) {
            return;
        }

        if (app.config.defaultModel !== choice || app.config.userById(user.id)?.role !== "owner") {
            throw new HttpError(409, "Default changed. Try again.");
        }

        await configure(tx, id, initial);

        if (!meta.setupModel && (await tx.doc(RequestSpeedDoc, id)).speed) {
            meta.omSpeedPicked = true;
        }

        if (!meta.omSpeedPicked) {
            await saveSpeed(tx, id, choice.speed ?? "normal");
        }

        meta.setupModel = true;
    }, context);
}

async function requireReady({ app }: ApiRequest, id: ConversationId, step: OnboardingStep) {
    if (step === "model") {
        const model = (await app.agentState(id))?.model;
        const available = app.models
            .getAvailableSnapshot()
            .some(
                ({ provider, id: modelId }) =>
                    provider === model?.provider && modelId === model.modelId,
            );

        if (!available || model === undefined || app.signInNeeded(model.provider)) {
            throw new HttpError(409, "Sign in to a provider and choose an available model for Om.");
        }
    }
}

async function advance(route: ApiRequest, id: ConversationId) {
    const { app, request } = route;
    const { action, step, useDefault } = await readJson<{
        step?: unknown;
        action?: unknown;
        useDefault?: unknown;
    }>(request, 512);

    if (action !== "back" && action !== "continue" && action !== "skip") {
        throw new HttpError(400, "Use back, continue or skip.");
    }

    const state = app.config.onboarding;

    if (typeof state !== "object" || state.finished || step !== state.step) {
        throw new HttpError(409, "Setup changed. Refresh and try again.");
    }

    const index = steps.indexOf(state.step);

    if (action === "back") {
        return save(app, id, { ...state, step: steps[Math.max(0, index - 1)]! });
    }

    if (required.has(state.step)) {
        if (action === "skip") {
            throw new HttpError(400, "This step is required.");
        }

        if (state.step === "model" && useDefault === true) {
            await seedUnusedOm(route, id);
        } else {
            await requireReady(route, id, state.step);
        }

        if (app.config.onboarding !== state) {
            throw new HttpError(409, "Setup changed. Refresh and try again.");
        }
    }

    return save(app, id, advanceStep(state, steps[index + 1], action === "skip"));
}

function advanceStep(
    state: OnboardingState,
    next: OnboardingStep | undefined,
    skip: boolean,
): OnboardingState {
    const done = state.done.filter((step) => step !== state.step);
    const skipped = state.skipped.filter((step) => step !== state.step);

    (skip ? skipped : done).push(state.step);

    return { ...state, step: next ?? state.step, done, skipped, finished: next === undefined };
}

function restart(app: NadiApp, id: ConversationId) {
    const current = app.config.onboarding;
    const reminder = typeof current === "object" ? current.reminder : undefined;

    return save(app, id, { ...initialState(), reminder });
}

function setReminder(app: NadiApp, id: ConversationId, reminder: "card" | "dismissed") {
    const current = app.config.onboarding;

    if (typeof current !== "object" || current.finished) {
        throw new HttpError(409, "There is no unfinished setup.");
    }

    if (current.reminder === reminder) {
        return view(id, current);
    }

    if (reminder === "dismissed" && current.reminder !== "card") {
        throw new HttpError(409, "There is no setup reminder to dismiss.");
    }

    return save(app, id, { ...current, reminder });
}

function tailscaleDetected(app: NadiApp): boolean {
    if (app.access?.mode === "tailscale-serve" || app.access?.mode === "tailscale") {
        return true;
    }

    return findTailscale() !== undefined;
}

async function capabilities({ app, request }: ApiRequest, id: ConversationId | undefined) {
    const port = request.socket.localPort;
    const [linuxEngineReachable, omPlacement] = await Promise.all([
        app.computer.linuxEngineReachable(),
        setupOmPlacement(app, id),
    ]);

    return {
        where: { omPlacement, linuxEngineReachable },
        browser: { chromiumDetected: findBrowser() !== undefined },
        memory: {
            samskaraBundled: existsSync(BUNDLED_SAMSKARA_BIN),
            samskaraEnabled: app.loader.enabled(SAMSKARA_FILE),
        },
        phone: {
            tailscaleDetected: tailscaleDetected(app),
            // An installed folder puts no `nadi` on PATH, so name the launcher in full.
            command: `node "${join(APP_ROOT, "bin", "nadi.js")}" phone${port === undefined ? "" : ` --port ${port}`} --qr`,
        },
    };
}

export async function onboardingRoutes(route: ApiRequest, parts: string[]) {
    const { app, request, response, user } = route;

    if (user.role !== "owner" || user.sessions !== undefined) {
        throw new HttpError(403, "Only the owner can manage setup.");
    }

    response.setHeader("cache-control", "no-store");

    const id = app.sessionTools.mainBotSession();
    const action = `${request.method} ${parts.join("/")}`;

    if (action === "GET onboarding") {
        return json(response, 200, await readState(app, id));
    }

    if (action === "GET onboarding/capabilities") {
        return json(response, 200, await capabilities(route, id));
    }

    if (id === undefined) {
        throw new HttpError(409, "Om is not available for setup.");
    }

    switch (action) {
        case "POST onboarding/start":
            return json(response, 200, await start(app, id));
        case "POST onboarding/restart":
            return json(response, 200, restart(app, id));

        case "POST onboarding/om-placement": {
            const { placement } = await readJson<{ placement?: unknown }>(request, 128);

            return json(response, 200, await requestSetupOmPlacement(app, id, placement));
        }

        case "POST onboarding/finish-later":
            return json(response, 200, setReminder(app, id, "card"));
        case "POST onboarding/dismiss-reminder":
            return json(response, 200, setReminder(app, id, "dismissed"));
        case "POST onboarding":
            return json(response, 200, await advance(route, id));
        default:
            throw new HttpError(404, "Unknown setup route.");
    }
}
