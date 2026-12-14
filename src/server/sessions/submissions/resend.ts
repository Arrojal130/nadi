/**
 * Sending a message again: it goes out in a new fork, made in one commit with a task that sends it. A restart before
 * the message went out cannot leave the fork without it. Whoever sends it again sends it right away as well; with one
 * request id per fork, it goes out once either way.
 */
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AgentDoc } from "@earendil-works/pi-durable";
import { HttpError } from "../../runtime/errors.ts";
import { RequestSpeedDoc } from "../../storage/docs.ts";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, EntryId, ModelRef } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { ownRequest } from "./requests.ts";

/** What a fork sends: the text, by whom, and the message whose images go along, when the model takes images. */
export type Resend = {
    text: string;
    by: string;
    images?: { entry: EntryId };
    sourceEntry?: EntryId;
};

export type ResendRequest = {
    entryId?: unknown;
    text?: unknown;
    model?: unknown;
    thinkingLevel?: unknown;
    speed?: unknown;
    worktree?: unknown;
    attempt?: unknown;
};

export function resendReceipt(id: ConversationId, user: string, request: ResendRequest) {
    const { attempt, entryId, text, thinkingLevel, speed, worktree } = request;

    if (attempt === undefined) {
        return undefined;
    }

    if (typeof attempt !== "string" || !/^[\w-]{1,128}$/.test(attempt)) {
        throw new HttpError(400, "Invalid resend attempt.");
    }

    // Bind only the checked reference, not the order of properties supplied by the browser.
    const { provider, modelId } = (request.model ?? {}) as Partial<ModelRef>;
    const choice = [id, entryId, text, provider, modelId, thinkingLevel, speed, worktree === true];

    return {
        key: `resend:${user}:${attempt}`,
        hash: createHash("sha256").update(JSON.stringify(choice)).digest("hex"),
    };
}

export async function beforeMessage(app: NadiApp, id: ConversationId, entryId: number) {
    const source = await app.conversation(id);
    const page = await source.entries(
        { maxEntryId: (entryId - 1) as unknown as EntryId },
        1,
        undefined,
        context,
    );

    return page.items[0]?.id;
}

export async function resendSelection(
    app: NadiApp,
    id: ConversationId,
    at: EntryId,
    owner: boolean,
) {
    const agent = await app.harness.snapshotAsOf(AgentDoc, id, at, context);
    const current = await app.agentState(id);
    const fallback: string[] = [];
    const model = agent?.model ?? current?.model;
    const thinkingLevel = agent?.thinkingLevel ?? current?.thinkingLevel ?? "off";

    if (!agent?.model) {
        fallback.push(
            model ? `Current model: ${model.provider}/${model.modelId}` : "No current model",
        );
    }

    if (agent?.thinkingLevel === undefined) {
        fallback.push(`Current Thinking: ${thinkingLevel}`);
    }

    const speed = owner ? await messageSpeed(app, id, at, fallback) : undefined;

    return { model, thinkingLevel, speed, fallback };
}

async function messageSpeed(app: NadiApp, id: ConversationId, at: EntryId, fallback: string[]) {
    let doc = await app.harness.snapshotAsOf(RequestSpeedDoc, id, at, context);

    if (doc === undefined) {
        const previous = await beforeMessage(app, id, Number(at));

        const source = previous === undefined ? "Current" : "Fork-point";

        doc =
            previous === undefined
                ? await app.harness.snapshot(RequestSpeedDoc, id, context)
                : await app.harness.snapshotAsOf(RequestSpeedDoc, id, previous, context);
        fallback.push(`${source} Fast setting: ${doc?.speed === "fast" ? "Fast" : "Normal"}`);
    }

    return doc?.speed ?? "normal";
}

/** The request id of the message a fork was made to send. */
export const resendRequest = (resend: Resend) => ownRequest(resend.by, "resend");

export async function resendSource(
    app: NadiApp,
    id: ConversationId,
    cutoff: number,
    resend: Resend,
    ctx: Context,
) {
    if (resend.sourceEntry !== undefined) {
        return app.transcripts.visibleEntry(id, Number(resend.sourceEntry));
    }

    // Legacy tasks did not carry sourceEntry; the original message immediately follows the fork cutoff.
    const source = await app.conversation(id);
    const { items } = await source.entries(
        { order: "ascending", minEntryId: (cutoff + 1) as unknown as EntryId },
        1,
        undefined,
        ctx,
    );

    return items[0];
}

/**
 * A message's text and images, from a `pi.user` entry's model message. Files sent along with it (`<file>` parts) are
 * left out: sent again, the message mentions them as before.
 */
export function userContent(model: unknown): { text: string; images: ImageContent[] } {
    const content = (model as { content?: unknown } | undefined)?.content;

    if (typeof content === "string") {
        return { text: content, images: [] };
    }

    const parts = Array.isArray(content) ? (content as (TextContent | ImageContent)[]) : [];

    return {
        text: parts
            .flatMap((part, index) =>
                part.type === "text" && (index === 0 || !part.text.startsWith('<file name="'))
                    ? [part.text]
                    : [],
            )
            .join("\n"),
        images: parts.filter((part): part is ImageContent => part.type === "image"),
    };
}

/** The message to send: its text, with the images of the message it repeats. */
export const resendContent = (text: string, images: readonly ImageContent[]) =>
    images.length === 0 ? text : [{ type: "text" as const, text }, ...images];
