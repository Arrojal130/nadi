import type { ImageApi, ImageModel } from "@earendil-works/pi-ai";
import type { NadiApp } from "../../app.ts";

const CODEX_IMAGE = "gpt-image-2";
const OPENROUTER_OPENAI_PREFIX = "openai/gpt-image-";

/** For catalogs without capability metadata, recognize dedicated image model families, not vision/chat models. */
export function dedicatedImageId(id: string): boolean {
    const slug = id.slice(id.lastIndexOf("/") + 1);

    return /^(gpt-image|dall-e|imagen|flux(?:\.\d+)?|stable-diffusion)(?:[-_.]|$)/i.test(slug);
}

export function compatibleImageModel(id: string, baseUrl: string, api = "openai-images") {
    return {
        type: "image" as const,
        id,
        name: id,
        api,
        baseUrl,
        input: ["text", "image"] as ("text" | "image")[],
        output: ["image"] as "image"[],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
}

function imageIds(app: NadiApp, provider: string): string[] {
    if (
        !app.models.hasConfiguredAuth(provider) ||
        app.providers.needsSignIn(provider) !== undefined
    ) {
        return [];
    }

    if (provider === "openai-codex") {
        return [CODEX_IMAGE];
    }

    if (provider === "openai") {
        return app.models
            .getModelsOfType("image", "openrouter")
            .filter(({ id }) => id.startsWith(OPENROUTER_OPENAI_PREFIX))
            .map(({ id }) => id.slice("openai/".length));
    }

    return app.models.getModelsOfType("image", provider).map(({ id }) => id);
}

/** Settings hello reads the loaded catalog and sign-in state without checking credentials. */
export function imageProviders(app: NadiApp) {
    return app.models.getProviders().flatMap(({ id, name }) => {
        const models = [...new Set(imageIds(app, id))];

        return models.length > 0 ? [{ id, name, models }] : [];
    });
}

/** Resolve precisely the configured image slot. Never borrow the chat model or fall back. */
export function imageModel(app: NadiApp, spec: string): ImageModel<ImageApi> | undefined {
    const slash = spec.indexOf("/");
    const provider = spec.slice(0, slash);
    const id = spec.slice(slash + 1);

    if (!imageIds(app, provider).includes(id)) {
        return undefined;
    }

    if (provider === "openai" || provider === "openai-codex") {
        const baseUrl = app.models.getProvider(provider)?.baseUrl;
        const api = provider === "openai" ? "openai-images" : "codex-images";

        return baseUrl ? { ...compatibleImageModel(id, baseUrl, api), provider } : undefined;
    }

    return app.models.getModelOfType("image", provider, id);
}
