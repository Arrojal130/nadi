import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { OPENAI_CODEX_MODELS } from "@earendil-works/pi-ai/providers/openai-codex.models";
import { GenerationTask, hook, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import { HttpError } from "../../runtime/errors.ts";
import { RequestSpeedDoc } from "../../storage/docs.ts";

export const REQUEST_SPEEDS = ["normal", "fast"] as const;
export type RequestSpeed = (typeof REQUEST_SPEEDS)[number];

// Native providers and older catalogs without a Codex subscription marker use Pi’s known IDs.
const FAST_MODELS = new Set(["gpt-5.4", "gpt-5.5", ...Object.keys(OPENAI_CODEX_MODELS)]);
const BUILTIN_PROVIDERS = new Set<string>(getBuiltinProviders());
const ROUTED_CODEX = /^codex\/([^/]+?)(?:-[1-9]\d*kcontext)?$/;

export function supportsFast(model: Model<Api> | undefined): boolean {
    if (model === undefined) {
        return false;
    }

    const { api, id, provider } = model;

    switch (provider) {
        case "openai-codex":
            return api === "openai-codex-responses" && FAST_MODELS.has(id);
        case "openai":
            return api === "openai-responses" && FAST_MODELS.has(id);

        default: {
            if (api !== "openai-responses" || BUILTIN_PROVIDERS.has(provider)) {
                return false;
            }

            const alias = ROUTED_CODEX.exec(id)?.[1];

            const subscription =
                "nadiCodexSubscription" in model && model.nadiCodexSubscription === true;

            return alias !== undefined && (subscription || FAST_MODELS.has(alias));
        }
    }
}

export function speedInfo(speed: RequestSpeed, model: Model<Api> | undefined) {
    const fastSupported = supportsFast(model);
    const effectiveSpeed = fastSupported ? speed : "normal";

    return { speed, effectiveSpeed, fastSupported };
}

export function checkedSpeed(value: unknown): RequestSpeed | undefined {
    if (value === undefined || value === "normal" || value === "fast") {
        return value;
    }

    throw new HttpError(400, "speed must be normal or fast");
}

export async function saveSpeed(tx: Tx, id: ConversationId, speed: RequestSpeed) {
    const doc = await tx.doc(RequestSpeedDoc, id);

    if (speed === "fast") {
        doc.speed = speed;
    } else {
        delete doc.speed;
    }
}

/** Snapshot the launcher's speed, unless explicitly overridden within its existing authority. */
export function workerSpeed(parent: RequestSpeed, asked: RequestSpeed | undefined, owner: boolean) {
    if (asked === "fast" && parent !== "fast" && !owner) {
        throw new HttpError(403, "Only the owner can start Fast workers from a Normal session.");
    }

    return asked ?? parent;
}

/** Only conversation generation uses this hook; isolated requests never inherit a conversation's speed. */
export function requestSpeedHook() {
    return hook(GenerationTask, {
        async beforeProviderRequest({ model, payload }, api, context) {
            if (!supportsFast(model) || !matchesRequestModel(payload, model.id)) {
                return;
            }

            const doc = await api.snapshot(RequestSpeedDoc, api.conversationId, context);

            if (doc?.speed === "fast") {
                return { payload: { ...payload, service_tier: "priority" } };
            }
        },
    });
}

function matchesRequestModel(payload: unknown, id: string): payload is { model: string } {
    return (
        typeof payload === "object" &&
        payload !== null &&
        !Array.isArray(payload) &&
        "model" in payload &&
        payload.model === id
    );
}
