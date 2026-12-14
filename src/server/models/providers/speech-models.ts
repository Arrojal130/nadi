import type { NadiApp } from "../../app.ts";
import { ttsSettings, validBaseUrl } from "../../nadi/function-models/function-models.ts";

const OPENAI_SPEECH_MODELS = ["gpt-4o-mini-tts", "tts-1"] as const;

/** For catalogs without capability metadata, recognize dedicated speech-output model families. */
export function dedicatedSpeechId(id: string): boolean {
    const slug = id.slice(id.lastIndexOf("/") + 1);

    return /^(gpt-4o-mini-tts|tts-1(?:-hd)?|pocket-tts|kokoro|orpheus|piper|speaches)(?:[-_.]|$)/i.test(
        slug,
    );
}

function providerBaseUrl(app: NadiApp, provider: string): string | undefined {
    const raw =
        app.models.getProvider(provider)?.baseUrl ??
        app.models.getRegisteredProviderConfig(provider)?.baseUrl;

    if (typeof raw !== "string") {
        return undefined;
    }

    const trimmed = raw.trim().replace(/\/+$/, "");

    return validBaseUrl(trimmed) ? trimmed : undefined;
}

function speechIds(app: NadiApp, provider: string): string[] {
    if (
        !app.models.hasConfiguredAuth(provider) ||
        app.providers.needsSignIn(provider) !== undefined
    ) {
        return [];
    }

    if (providerBaseUrl(app, provider) === undefined) {
        return [];
    }

    if (provider === "openai") {
        return [...OPENAI_SPEECH_MODELS];
    }

    const discovered = app.providers.modelRefresh.speechIds(provider);
    const configured = app.models
        .getModels(provider)
        .map(({ id }) => id)
        .filter(dedicatedSpeechId);

    return [...new Set([...discovered, ...configured])];
}

/** Settings hello reads the loaded catalog and sign-in state without checking credentials. */
export function speechProviders(app: NadiApp): { id: string; name: string; models: string[] }[] {
    return app.models.getProviders().flatMap(({ id, name }) => {
        const models = speechIds(app, id);

        return models.length > 0 ? [{ id, name, models }] : [];
    });
}

export type ResolvedSpeechModel = {
    provider: string;
    id: string;
    baseUrl: string;
};

/** Resolve a `provider/modelId` speech model slot against configured, signed-in providers. Never falls back. */
export function speechModel(app: NadiApp, spec: string): ResolvedSpeechModel | undefined {
    const slash = spec.indexOf("/");

    if (slash <= 0 || slash === spec.length - 1) {
        return undefined;
    }

    const provider = spec.slice(0, slash);
    const id = spec.slice(slash + 1);

    if (!speechIds(app, provider).includes(id)) {
        return undefined;
    }

    const baseUrl = providerBaseUrl(app, provider);

    return baseUrl ? { provider, id, baseUrl } : undefined;
}

/** Whether Read aloud is currently usable via either a configured provider/model or a legacy `ttsBaseUrl`. */
export function isTtsConfigured(app: NadiApp): boolean {
    const settings = ttsSettings(app);

    if (settings.model !== undefined && speechModel(app, settings.model) !== undefined) {
        return true;
    }

    return settings.baseUrl !== undefined;
}

/** Resolve live provider auth headers for a provider-backed speech model without leaking secrets. */
export async function speechAuthHeaders(
    app: NadiApp,
    provider: string,
    signal?: AbortSignal,
): Promise<Headers | undefined> {
    const resolution = await app.models.getAuth(provider, { signal });

    if (!resolution) {
        return undefined;
    }

    const headers = new Headers({ "content-type": "application/json" });

    for (const [key, value] of Object.entries(resolution.auth.headers ?? {})) {
        if (value !== null) {
            headers.set(key, value);
        }
    }

    if (!headers.has("authorization") && resolution.auth.apiKey) {
        headers.set("authorization", `Bearer ${resolution.auth.apiKey}`);
    }

    return headers;
}
