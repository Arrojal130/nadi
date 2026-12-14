/** Prepare, authorize and publish one image. Paid requests are dispatched only after Pi resolves auth. */
import { posix, win32 } from "node:path";
import { type Context, withAbortSignal } from "@earendil-works/chord/context";
import type { AssistantImages, ImageContent, ImagesOptions } from "@earendil-works/pi-ai";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { NadiApp } from "../../app.ts";
import {
    decodeImage,
    imageFetch,
    IMAGE_TIMEOUT_MS,
    MAX_IMAGE_SOURCES,
} from "../../models/providers/image-apis.ts";
import { imageModel } from "../../models/providers/image-models.ts";
import { LatestImageDoc } from "../../storage/docs.ts";
import {
    GENERATED_IMAGE_ENTRY,
    GENERATED_IMAGE_NAME,
    generatedImageData,
} from "../../sessions/records/entry-format.ts";
import { ownerOf } from "../bots/owner.ts";
import {
    MAX_REFERENCE_BYTES,
    rasterType,
    readRasterBytes,
    saveRaster,
    workspaceRaster,
    type RasterImage,
} from "./image-files.ts";

export const IMAGE_MODULE = "nadi-image.ts";

const SHAPES = {
    square: ["1024x1024", "1:1"],
    landscape: ["1536x1024", "3:2"],
    portrait: ["1024x1536", "2:3"],
} as const;

export type ImageRequest = {
    prompt: string;
    sources?: string[];
    shape?: keyof typeof SHAPES;
    quality?: "low" | "medium" | "high";
};

async function checkGrant(app: NadiApp, api: ToolExecutionApi, context: Context, spec: string) {
    const id = api.conversationId;
    const blocked = await app.toolPolicies.check(id, "image", context, api.taskId);
    const owner = ownerOf(app)?.id;
    const requester = app.attribution.requesterOf(id);

    if (requester !== undefined && requester !== owner) {
        throw new Error("Image generation is not available on a guest turn.");
    }

    if (
        blocked ||
        !app.loader.enabled(IMAGE_MODULE) ||
        app.config.functionModels.imageModel !== spec
    ) {
        throw new Error(
            "Images are off or this bot no longer has the image tool. Check Settings → Models → Images and Edit bot → Tools.",
        );
    }

    if (
        app.spend.heldBack(id, owner) !== undefined ||
        app.spend.routineHeldBackFor(id) !== undefined
    ) {
        throw new Error("Image request blocked by a spend limit.");
    }

    context.abortSignal?.throwIfAborted();
}

async function editSource(
    app: NadiApp,
    api: ToolExecutionApi,
    requested: string,
    context: Context,
    remaining: number,
): Promise<RasterImage> {
    const id = api.conversationId;

    if (requested === "last") {
        const { entry } = (await api.snapshot(LatestImageDoc, id, context)) ?? {};
        const record =
            entry === undefined ? undefined : await app.transcripts.visibleEntry(id, Number(entry));
        const last = generatedImageData(record);

        if (!last || !record) {
            throw new Error(
                "This chat has no generated image yet. Nothing was sent or charged. For a new image, call again now with sources: []. To edit, use an attached image or a saved filename.",
            );
        }

        const env = record.conversationId === id ? api.env! : app.envFor(record.conversationId);

        return workspaceRaster(env, last.file, context, last.sha256, remaining);
    }

    // Resolve only the selected chat's upload store or a generated filename in the bot's own folder.
    const name = win32.basename(posix.basename(requested));

    if (/^[A-Za-z0-9_-][A-Za-z0-9_.() -]{0,159}$/.test(name)) {
        const uploads = new NodeExecutionEnv({ cwd: app.workspace.uploadDirectory(id) });
        const info = await uploads.fileInfo(name, context);

        if (info.ok) {
            const bytes = await readRasterBytes(uploads, name, context, remaining);
            const type = rasterType(bytes);

            if (!type) {
                throw new Error("Attach a PNG, JPEG or WebP image to edit it.");
            }

            return { bytes, ...type };
        }
    }

    if (GENERATED_IMAGE_NAME.test(requested)) {
        return workspaceRaster(api.env!, requested, context, undefined, remaining);
    }

    throw new Error("Use an image attached to this chat, a saved image filename, or last.");
}

async function references(
    app: NadiApp,
    api: ToolExecutionApi,
    sources: string[],
    context: Context,
) {
    const input: ImageContent[] = [];
    let remaining = MAX_REFERENCE_BYTES;

    for (const source of sources) {
        const { bytes, mimeType } = await editSource(app, api, source.trim(), context, remaining);

        remaining -= bytes.byteLength;
        input.push({
            type: "image",
            mimeType,
            data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
        });
    }

    return input;
}

function renderOptions(request: ImageRequest, native: boolean): ImagesOptions {
    const shape = request.shape === undefined ? undefined : SHAPES[request.shape];
    const options: ImagesOptions = { maxRetries: 0 };

    if (request.quality !== undefined) {
        if (native) {
            throw new Error(
                "OpenRouter's image connector does not expose quality. Omit quality to use the model's default.",
            );
        }

        options.metadata = { quality: request.quality };
    }

    if (shape) {
        if (native) {
            options.aspectRatio = shape[1];
        } else {
            options.size = shape[0];
        }
    }

    return options;
}

function redactProviderError(message: string, sentHeaders: Headers | undefined) {
    for (const [name, value] of sentHeaders ?? []) {
        if (name === "content-type" || !value) {
            continue;
        }

        message = message.replaceAll(value, "[redacted]");
        const bearer = /^Bearer (.+)$/i.exec(value)?.[1];

        if (bearer) {
            message = message.replaceAll(bearer, "[redacted]");
        }
    }

    return message.slice(0, 1000);
}

async function publishImage(
    api: ToolExecutionApi,
    folder: string,
    result: AssistantImages,
    sentHeaders: Headers | undefined,
    context: Context,
): Promise<ToolExecutionResult> {
    const output = result.output.find((each) => each.type === "image");
    const usage = result.usage;

    if (result.stopReason !== "stop" || !output) {
        return {
            isError: true,
            output: [
                {
                    type: "text",
                    // Pi converts thrown provider errors to the same result shape as returned errors.
                    text: redactProviderError(
                        result.errorMessage ?? "The image provider did not return an image.",
                        sentHeaders,
                    ),
                },
            ],
            usage,
        };
    }

    const bytes = decodeImage(output.data);
    const data = await saveRaster(api.env!, folder, { bytes, ...rasterType(bytes)! }, context);

    await api.commit(async (tx) => {
        const latest = await tx.doc(LatestImageDoc, api.conversationId);
        const entry = await tx.appendEntry(api.conversationId, {
            kind: GENERATED_IMAGE_ENTRY,
            data,
        });

        latest.entry = entry.id;
    }, context);

    return {
        output: [
            {
                type: "text",
                text: `Image shown in the chat and saved in the bot's folder as ${data.file}. Use "last" or "${data.file}" in sources for a follow-up edit.`,
            },
        ],
        usage,
    };
}

export async function makeImage(
    app: NadiApp,
    request: ImageRequest,
    api: ToolExecutionApi,
    ctx: Context,
): Promise<ToolExecutionResult> {
    const prompt = request.prompt.trim();
    const env = api.env;
    const sources = request.sources ?? [];
    const spec = app.config.functionModels.imageModel;

    if (!prompt || !env) {
        throw new Error("Image needs a nonempty prompt and a bot workspace.");
    }

    if (sources.length > MAX_IMAGE_SOURCES) {
        throw new Error("Use at most 16 reference images.");
    }

    if (!spec) {
        throw new Error("Choose an image generation model in Settings → Models → Images.");
    }

    await checkGrant(app, api, ctx, spec);
    const model = imageModel(app, spec);

    if (!model) {
        throw new Error(
            "The configured image model is unavailable. Check Settings → Models → Images and Providers.",
        );
    }

    const provider = app.models.getProvider(model.provider);
    const options = renderOptions(request, model.provider === "openrouter");
    const context = withAbortSignal(AbortSignal.timeout(IMAGE_TIMEOUT_MS), ctx);
    const folder = getOrThrow(await env.canonicalPath(env.cwd, context));
    const input = await references(app, api, sources, context);
    let sentHeaders: Headers | undefined;
    const result = await app.models.generateImages(
        model,
        { input: [{ type: "text", text: prompt }, ...input] },
        {
            ...options,
            signal: context.abortSignal,
            fetch: async (url, init) => {
                await checkGrant(app, api, context, spec);

                if (app.models.getProvider(model.provider) !== provider) {
                    throw new Error(
                        "The image provider changed before dispatch. No image request was sent.",
                    );
                }

                sentHeaders = new Headers(
                    init?.headers ?? (url instanceof Request ? url.headers : undefined),
                );

                return imageFetch(url, init);
            },
        },
    );

    return publishImage(api, folder, result, sentHeaders, context);
}
