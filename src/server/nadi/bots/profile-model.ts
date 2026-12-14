/** Agent-file model selection and exact provider/model reference resolution. */
import {
    clampThinkingLevel,
    getSupportedThinkingLevels,
    type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import type { ConversationId, ModelRef, Tx } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { SessionsDoc } from "../../storage/docs.ts";
import { HttpError } from "../../runtime/errors.ts";
import {
    findModel,
    isThinkingLevel,
    modelInfo,
    THINKING_LEVELS,
} from "../../models/providers/models.ts";

export type ProfileModel = { model?: ModelRef; thinkingLevel?: ModelThinkingLevel };
export type ModelSource = "file" | "override";
export type DelegationSelector = { model?: string; thinking?: ModelThinkingLevel };
export type DelegationPick = { requested: DelegationSelector } & Required<ProfileModel>;

function modelReference(spec: unknown): ModelRef | undefined {
    if (spec === "inherit") {
        return undefined;
    }

    if (typeof spec !== "string" || !/^[^/\s]+\/[^/\s]+(?:\/[^/\s]+)*$/.test(spec)) {
        throw new HttpError(400, "model must be provider/modelId or inherit.");
    }

    const slash = spec.indexOf("/");

    return { provider: spec.slice(0, slash), modelId: spec.slice(slash + 1) };
}

export function parseProfileModel(header: Record<string, unknown>): ProfileModel {
    const model = Object.hasOwn(header, "model") ? modelReference(header.model) : undefined;
    const thinking = header.thinking;

    if (Object.hasOwn(header, "thinking") && !isThinkingLevel(thinking)) {
        throw new HttpError(400, `thinking must be one of ${THINKING_LEVELS.join(", ")}.`);
    }

    return {
        ...(model === undefined ? {} : { model }),
        ...(isThinkingLevel(thinking) ? { thinkingLevel: thinking } : {}),
    };
}

export function parseDelegationSelector(
    model?: string,
    thinking?: string,
): DelegationSelector | undefined {
    const spec = model?.trim() || undefined;
    const level = thinking?.trim() || undefined;

    if (spec === undefined && level === undefined) {
        return undefined;
    }

    if (spec === "inherit") {
        throw new HttpError(400, "Omit model to inherit it, or give an exact provider/modelId.");
    }

    const { thinkingLevel } = parseProfileModel({
        ...(spec === undefined ? {} : { model: spec }),
        ...(level === undefined ? {} : { thinking: level }),
    });

    return {
        ...(spec === undefined ? {} : { model: spec }),
        ...(thinkingLevel === undefined ? {} : { thinking: thinkingLevel }),
    };
}

export function sameDelegationSelector(a?: DelegationSelector, b?: DelegationSelector): boolean {
    return a?.model === b?.model && a?.thinking === b?.thinking;
}

/** Require the exact model to be available to the signed-in account, not just in its catalog. */
export function checkDelegationPair(app: NadiApp, ref: ModelRef, thinking?: ModelThinkingLevel) {
    const spec = `${ref.provider}/${ref.modelId}`;
    const model = findModel(app.models, spec);

    if (model === undefined || app.providers.needsSignIn(ref.provider) !== undefined) {
        throw new HttpError(409, `The chosen model ${spec} is unavailable or not signed in.`);
    }

    const supported = model.reasoning ? getSupportedThinkingLevels(model) : ["off"];

    if (thinking !== undefined && !supported.includes(thinking)) {
        throw new HttpError(400, `${spec} does not support thinking level ${thinking}.`);
    }

    return model;
}

/** A selector applies only to creation of a fresh delegated child. Only inherited thinking can be adjusted. */
export function resolveDelegationPick(
    app: NadiApp,
    profile: ProfileModel | undefined,
    fallback: () => ProfileModel,
    requested: DelegationSelector,
): Required<ProfileModel> {
    const pinned = requested.model === undefined ? profile?.model : modelReference(requested.model);
    const inherited = pinned === undefined ? fallback() : undefined;
    const ref = pinned ?? inherited?.model;

    if (ref === undefined) {
        throw new HttpError(409, "The receiving bot has no model to use for this delegation.");
    }

    const model = checkDelegationPair(app, ref, requested.thinking);
    const inheritedThinking = profile?.thinkingLevel ?? inherited?.thinkingLevel ?? "off";

    return {
        model: ref,
        thinkingLevel: requested.thinking ?? clampThinkingLevel(model, inheritedThinking),
    };
}

/** A pin must resolve as written. Only inherit or an absent model can use the caller's normal default. */
export async function resolveProfileModel(
    app: NadiApp,
    profile: ProfileModel,
    fallback: () => ProfileModel,
): Promise<ProfileModel> {
    if (profile.model !== undefined) {
        const problem = await app.providers.problem(profile.model);

        if (problem !== undefined) {
            const { provider, modelId } = profile.model;

            throw new HttpError(409, `Cannot use ${provider}/${modelId}: ${problem}.`);
        }
    }

    return profileModelChoice(app, profile, fallback);
}

/** Resolve the choice for display as well as startup; an unavailable pin remains visible. */
export function profileModelChoice(
    app: NadiApp,
    profile: ProfileModel,
    fallback: () => ProfileModel,
) {
    const selected = profile.model === undefined ? fallback() : profile;
    const ref = selected.model;
    const wanted = profile.thinkingLevel ?? selected.thinkingLevel ?? "off";
    const model = ref === undefined ? undefined : app.models.getModel(ref.provider, ref.modelId);

    return {
        model: ref,
        thinkingLevel: model === undefined ? wanted : clampThinkingLevel(model, wanted),
    };
}

/** File saves validate the resulting exact pair; they do not use the legacy reader's clamping. */
export function validateProfileDefaults(
    app: NadiApp,
    file: { model: string | null; thinking: string | null },
    inherited: () => ModelRef | undefined,
): void {
    const { model, thinkingLevel } = parseProfileModel({
        ...(file.model === null ? {} : { model: file.model }),
        ...(file.thinking === null ? {} : { thinking: file.thinking }),
    });
    const ref = model ?? (thinkingLevel === undefined ? undefined : inherited());

    if (ref === undefined) {
        if (thinkingLevel !== undefined) {
            throw new HttpError(400, "Choose a model before setting an explicit thinking level.");
        }

        return;
    }

    checkProfilePair(app, ref, thinkingLevel);
}

function checkProfilePair(app: NadiApp, ref: ModelRef, thinkingLevel?: ModelThinkingLevel) {
    const spec = `${ref.provider}/${ref.modelId}`;
    const model = app.models.getModel(ref.provider, ref.modelId);
    const info = modelInfo(app.models, spec);

    if (
        model === undefined ||
        info === undefined ||
        !app.models.hasConfiguredAuth(ref.provider) ||
        app.providers.needsSignIn(ref.provider) !== undefined
    ) {
        throw new HttpError(409, `The chosen model ${spec} is unavailable or not signed in.`);
    }

    if (thinkingLevel !== undefined && !info.thinkingLevels.includes(thinkingLevel)) {
        throw new HttpError(400, `${spec} does not support thinking level ${thinkingLevel}.`);
    }

    return model;
}

export function profileStartModelSource(profile?: ProfileModel, selector?: DelegationSelector) {
    if (selector !== undefined) {
        return { modelSource: "override" as const };
    }

    return profile === undefined ? {} : { modelSource: "file" as const };
}

export async function setProfileModelSource(tx: Tx, id: ConversationId, source: ModelSource) {
    const meta = (await tx.doc(SessionsDoc)).items[String(id)];

    if (meta !== undefined && (meta.bot?.file !== undefined || meta.profileSession !== undefined)) {
        meta.modelSource = source;
    }
}
