/** Explicit per-bot access to the owner's image model. */
import { StringEnum } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import type { NadiHost } from "../extension-runtime/host.ts";
import { MAX_IMAGE_SOURCES } from "../models/providers/image-apis.ts";

export const toolGroupExclude = ["image"];

export default function nadiImage(host: NadiHost) {
    if (!host.makeImage) {
        throw new Error("Restart the server before enabling Image generation.");
    }

    return defineExtension({
        name: "noid-image",
        tools: [
            defineTool({
                name: "image",
                description:
                    "Create one image, or edit attached or previously generated images. The result appears in chat and is saved in this bot's folder. This uses the configured image provider and may incur charges. Do not retry a request that failed or was interrupted after it was sent without asking.",
                parameters: obj({
                    prompt: str({
                        minLength: 1,
                        maxLength: 12_000,
                        description:
                            "What the new image should show, or what to change in the reference images.",
                    }),
                    sources: opt(
                        arr(str({ minLength: 1, maxLength: 4096 }), {
                            maxItems: MAX_IMAGE_SOURCES,
                            description:
                                'Images to edit. Use [] for a new image. For an edit, use paths from Attached files, saved image filenames, or "last" for the latest image made in this chat.',
                        }),
                    ),
                    shape: opt(StringEnum(["square", "landscape", "portrait"] as const)),
                    quality: opt(StringEnum(["low", "medium", "high"] as const)),
                }),
                // A request interrupted by a stop or a restart might already have been billed.
                replay: "unsafe",
                execute: (request, api, ctx) => host.makeImage(request, api, ctx),
            }),
        ],
    });
}
