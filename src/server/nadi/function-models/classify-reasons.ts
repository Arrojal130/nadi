/**
 * What each pending classifier reason means, in words for the owner: shared by the `classify` tool (`nadi-classify.ts`)
 * and Recommend in Edit bot (`recommend.ts`), which adds its own `model-changed` and `catalogue`.
 */
import type { ClassifyPending } from "./classify.ts";

export type RecommendPending = ClassifyPending | "model-changed" | "catalogue";

export const CLASSIFY_REASONS: Record<RecommendPending, string> = {
    unconfigured:
        "No classifier model is set: the owner can pick one in Settings → Classifier model.",
    unavailable: "The classifier model is not available right now.",
    timeout: "The classifier did not answer in time.",
    refused: "The classifier refused to answer.",
    paused: "The classifier is paused for a while after its provider rejected the key.",
    "over-cap": "The daily classifier call cap is used up.",
    error: "The classifier failed.",
    "model-changed":
        "The classifier model changed after you tapped Recommend: nothing more was sent. Try again.",
    catalogue: "This tab's catalogue is not available right now, so nothing was asked.",
};
