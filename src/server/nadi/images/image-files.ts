/** Images live as ordinary files at the root of the bot's current workspace, on either execution backend. */
import { createHash, randomUUID } from "node:crypto";
import { type Context, withoutAbortSignal } from "@earendil-works/chord/context";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";

import { GENERATED_IMAGE_NAME } from "../../sessions/records/entry-format.ts";

export const MAX_RASTER_BYTES = 15 * 1024 * 1024;
export const MAX_REFERENCE_BYTES = 128 * 1024 * 1024;

export type RasterImage = { bytes: Uint8Array; ext: "png" | "jpg" | "webp"; mimeType: string };

export function rasterType(bytes: Uint8Array): Omit<RasterImage, "bytes"> | undefined {
    const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 12));

    if (head.length >= 8 && head.readBigUInt64BE() === 0x89504e470d0a1a0an) {
        return { ext: "png", mimeType: "image/png" };
    }

    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
        return { ext: "jpg", mimeType: "image/jpeg" };
    }

    if (
        head.length === 12 &&
        head.toString("ascii", 0, 4) === "RIFF" &&
        head.toString("ascii", 8) === "WEBP"
    ) {
        return { ext: "webp", mimeType: "image/webp" };
    }

    return undefined;
}

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function readRasterBytes(
    env: ExecutionEnv,
    path: string,
    context: Context,
    remaining = MAX_RASTER_BYTES,
): Promise<Uint8Array> {
    const reader = getOrThrow(await env.openBinaryReader(path, { noFollow: true }, context));

    try {
        const info = getOrThrow(await reader.info(context));

        if (info.kind !== "file" || info.size > MAX_RASTER_BYTES) {
            throw new Error("Image must be a regular file of at most 15 MiB.");
        }

        if (info.size > remaining) {
            throw new Error(
                "Reference images are over 128 MiB combined. Use fewer or smaller images.",
            );
        }

        const bytes = getOrThrow(await reader.read(0, info.size + 1, context));

        if (bytes.length !== info.size) {
            throw new Error(
                "The image changed while it was being read. Try again with a stable file.",
            );
        }

        return bytes;
    } finally {
        await reader.close(withoutAbortSignal(context));
    }
}

export async function workspaceRaster(
    env: ExecutionEnv,
    file: string,
    context: Context,
    sha256?: string,
    remaining?: number,
): Promise<RasterImage> {
    if (!GENERATED_IMAGE_NAME.test(file)) {
        throw new Error(
            "Use an attachment or the filename of a generated image in this bot's folder.",
        );
    }

    const bytes = await readRasterBytes(env, file, context, remaining);
    const type = rasterType(bytes);

    if (type === undefined || (sha256 !== undefined && digest(bytes) !== sha256)) {
        throw new Error("The saved image is no longer available as generated.");
    }

    return { bytes, ...type };
}

export async function saveRaster(
    env: ExecutionEnv,
    folder: string,
    image: RasterImage,
    context: Context,
) {
    const file = `image-${randomUUID()}.${image.ext}`;
    const final = getOrThrow(await env.joinPath([folder, file], context));
    const temporary = getOrThrow(await env.joinPath([folder, `.${file}.part`], context));

    if (getOrThrow(await env.canonicalPath(folder, context)) !== folder) {
        throw new Error(
            "The bot's workspace moved while the image was being generated. The image was not saved.",
        );
    }

    try {
        getOrThrow(await env.writeFile(temporary, image.bytes, context));
        context.abortSignal?.throwIfAborted();
        getOrThrow(await env.renameFile(temporary, final, context));
    } catch {
        await env.remove(temporary, { force: true }, withoutAbortSignal(context));
        context.abortSignal?.throwIfAborted();

        throw new Error(
            "The generated image could not be saved in the bot's workspace. Check that the folder is writable.",
        );
    }

    return { file, sha256: digest(image.bytes) };
}
