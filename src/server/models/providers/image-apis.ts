import { randomUUID } from "node:crypto";
import type { ImageContent, ImagesOptions, Provider, ProviderImages } from "@earendil-works/pi-ai";
import { createPublicFetch } from "../../access/public-fetch.ts";
import { MAX_RASTER_BYTES, rasterType } from "../../nadi/images/image-files.ts";

export const MAX_IMAGE_SOURCES = 16;
export const IMAGE_TIMEOUT_MS = 300_000;
const MAX_BASE64 = Math.ceil(MAX_RASTER_BYTES / 3) * 4;
const MAX_RESPONSE_BYTES = MAX_BASE64 + 64 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
const UNKNOWN_RESULT =
    "The image request did not complete. The result is unknown and may have been charged. It was not retried.";
const CODEX_URL = "https://chatgpt.com/backend-api/codex";
const publicFetch = createPublicFetch();
const openAiChatApis = new Set(["openai-completions", "openai-responses"]);
const unsupportedEdits = new Set(["api.x.ai", "api.together.xyz", "api.together.ai"]);

export function compatibleImageBase(provider: Provider): string | undefined {
    // Use the provider's configured base, not an arbitrary per-chat-model override.
    const chat = provider.getModels();

    if (chat.length > 0 && !chat.some((model) => openAiChatApis.has(model.api))) {
        return undefined;
    }

    return provider.baseUrl;
}

export function decodeImage(data: string): Buffer {
    if (data.length > MAX_BASE64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
        throw new Error("The provider returned invalid or oversized image data.");
    }

    const bytes = Buffer.from(data, "base64");

    if (bytes.length > MAX_RASTER_BYTES || !rasterType(bytes)) {
        throw new Error("The provider did not return a PNG, JPEG or WebP of at most 15 MiB.");
    }

    return bytes;
}

async function boundedBody(response: Response, max: number) {
    if (Number(response.headers.get("content-length")) > max) {
        await response.body?.cancel().catch(() => undefined);

        throw new Error("The image response exceeds the download limit.");
    }

    const bytes = Buffer.allocUnsafe(max);
    let size = 0;
    let oversized = false;

    try {
        for await (const chunk of response.body ?? []) {
            if (size + chunk.length > max) {
                oversized = true;
                break;
            }

            bytes.set(chunk, size);
            size += chunk.length;
        }
    } catch {
        throw new Error(UNKNOWN_RESULT);
    }

    if (oversized) {
        throw new Error("The image response exceeds the download limit.");
    }

    return bytes.subarray(0, size);
}

type ImageProviderError = { code?: unknown; message?: unknown };

type ImageReply = {
    error?: ImageProviderError;
    choices?: { error?: ImageProviderError }[];
    data?: { b64_json?: unknown; url?: unknown }[];
};

function providerError(status: number, error: ImageProviderError | undefined) {
    const detail = [error?.code, error?.message]
        .filter((value) => typeof value === "string" || typeof value === "number")
        .join(": ");

    return new Error(`Image provider (HTTP ${status})${detail ? `: ${detail}` : "."}`);
}

function forwardImageReply(
    response: Response,
    bytes: Buffer<ArrayBuffer>,
    reply: ImageReply | null,
) {
    const error = reply?.choices?.[0]?.error;

    if (
        typeof error?.message !== "string" ||
        !error.message.trim() ||
        (typeof error.code !== "string" && typeof error.code !== "number")
    ) {
        return new Response(bytes, { status: response.status, headers: response.headers });
    }

    // Pi keeps usage from a 200 reply but omits the nested code when there's also a message.
    error.message = `${error.code}: ${error.message}`;
    const headers = new Headers(response.headers);

    headers.delete("content-length");

    return new Response(JSON.stringify(reply), { status: response.status, headers });
}

/** Used also as Pi's OpenRouter fetch: no redirects/retries and bounded JSON. */
export const imageFetch: typeof fetch = async (input, init) => {
    init?.signal?.throwIfAborted();
    const response = await fetch(input, { ...init, redirect: "error" }).catch(() => {
        throw new Error(UNKNOWN_RESULT);
    });
    const bytes = await boundedBody(response, response.ok ? MAX_RESPONSE_BYTES : MAX_ERROR_BYTES);
    let reply: ImageReply | null;

    try {
        reply = JSON.parse(bytes.toString("utf8"));
    } catch {
        if (response.ok) {
            throw new Error("The image provider did not return JSON.");
        }

        reply = null;
    }

    if (!response.ok || reply?.error) {
        throw providerError(response.status, reply?.error);
    }

    return forwardImageReply(response, bytes, reply);
};

async function downloadImage(value: string, endpoint: URL, signal: AbortSignal) {
    try {
        const url = new URL(value);
        // Allow a self-hosted endpoint to serve its own files. Off-origin requests use the public-only transport.
        const response =
            url.origin === endpoint.origin
                ? await fetch(url, { signal, redirect: "error" })
                : await publicFetch(url, {
                      signal,
                      maxBytes: MAX_RASTER_BYTES,
                      timeoutMs: IMAGE_TIMEOUT_MS,
                  });

        if (response.ok) {
            return await boundedBody(response, MAX_RASTER_BYTES);
        }

        await response.body?.cancel();
    } catch {
        // Do not surface signed download URLs in diagnostics.
    }

    throw new Error(
        "The provider returned an image URL, but it could not be downloaded within the size and time limits. It may have been charged.",
    );
}

function requestHeaders(key: string | undefined, options: ImagesOptions, codex: boolean) {
    try {
        const headers = new Headers();

        for (const [name, value] of Object.entries(options.headers ?? {})) {
            if (value !== null && !codex) {
                headers.set(name, value);
            }
        }

        if (codex) {
            const payload = JSON.parse(
                Buffer.from(key!.split(".")[1]!, "base64url").toString("utf8"),
            );
            const account = payload["https://api.openai.com/auth"]?.chatgpt_account_id;

            if (typeof account !== "string" || !account) {
                throw new Error("Missing Codex account");
            }

            headers.set("chatgpt-account-id", account);
            headers.set("originator", "pi");
            headers.set("x-codex-image-turn-id", randomUUID());
        }

        if (key && !headers.has("authorization")) {
            headers.set("authorization", `Bearer ${key}`);
        }

        headers.delete("content-length");

        return headers;
    } catch {
        throw new Error("Invalid image credentials or headers. Check Settings → Providers.");
    }
}

function requestBody(
    fields: Record<string, string>,
    images: ImageContent[],
    headers: Headers,
    codex: boolean,
) {
    if (images.length > 0 && !codex) {
        const body = new FormData();
        const part = images.length === 1 ? "image" : "image[]";

        for (const [name, value] of Object.entries(fields)) {
            body.set(name, value);
        }

        images.forEach(({ data, mimeType }, i) => {
            body.append(
                part,
                new Blob([Buffer.from(data, "base64")], { type: mimeType }),
                `source-${i + 1}.${mimeType.split("/")[1]}`,
            );
        });
        headers.delete("content-type");

        return body;
    }

    headers.set("content-type", "application/json");

    return JSON.stringify(
        images.length === 0
            ? fields
            : {
                  ...fields,
                  images: images.map(({ data, mimeType }) => ({
                      image_url: `data:${mimeType};base64,${data}`,
                  })),
              },
    );
}

function imageEndpoint(baseUrl: string, count: number) {
    const url = new URL(baseUrl);

    if (count > MAX_IMAGE_SOURCES) {
        throw new Error("Use at most 16 reference images.");
    }

    if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
    ) {
        throw new Error(
            "Use an HTTP(S) image provider base URL without credentials, query or fragment.",
        );
    }

    if (count > 0 && unsupportedEdits.has(url.hostname)) {
        throw new Error(
            "This endpoint uses a different image editing protocol. Use an OpenAI-compatible edits endpoint.",
        );
    }

    url.pathname = `${url.pathname.replace(/\/+$/, "")}/images/${count > 0 ? "edits" : "generations"}`;

    return url;
}

async function imageOutput(
    response: Response,
    endpoint: URL,
    signal: AbortSignal,
): Promise<ImageContent> {
    const first = ((await response.json()) as ImageReply | null)?.data?.[0];

    if (typeof first?.b64_json === "string") {
        const type = rasterType(decodeImage(first.b64_json))!;

        return { type: "image", mimeType: type.mimeType, data: first.b64_json };
    }

    if (typeof first?.url !== "string") {
        throw new Error("The image provider did not return image data or a download URL.");
    }

    const bytes = await downloadImage(first.url, endpoint, signal);
    const type = rasterType(bytes);

    if (!type) {
        throw new Error("The provider did not return a PNG, JPEG or WebP image.");
    }

    return { type: "image", mimeType: type.mimeType, data: bytes.toString("base64") };
}

function imageApi(codex: boolean): ProviderImages {
    return {
        async generateImages(model, context, options = {}) {
            const images = context.input.filter((part) => part.type === "image");
            const prompt = context.input
                .flatMap((part) => (part.type === "text" ? [part.text] : []))
                .join("\n\n");
            const endpoint = imageEndpoint(codex ? CODEX_URL : model.baseUrl, images.length);
            const signal = AbortSignal.any([
                AbortSignal.timeout(options.timeoutMs ?? IMAGE_TIMEOUT_MS),
                ...(options.signal ? [options.signal] : []),
            ]);
            const headers = requestHeaders(options.apiKey, options, codex);
            const body = requestBody(
                {
                    model: model.id,
                    prompt,
                    ...(options.size ? { size: options.size } : {}),
                    ...(typeof options.metadata?.quality === "string"
                        ? { quality: options.metadata.quality }
                        : {}),
                },
                images,
                headers,
                codex,
            );
            const response = await (options.fetch ?? imageFetch)(endpoint, {
                method: "POST",
                headers,
                body,
                signal,
            });

            return {
                api: model.api,
                provider: model.provider,
                model: model.id,
                output: [await imageOutput(response, endpoint, signal)],
                stopReason: "stop",
                timestamp: Date.now(),
            };
        },
    };
}

export const openAiImages = { "openai-images": imageApi(false) };
export const codexImages = { "codex-images": imageApi(true) };
