/**
 * Bounds what Nadi adds to a model request by the window of the model that receives it. The owner's limits stay the
 * ceilings; nothing stored is cut.
 */
import { cutWhole, tailWhole } from "../sessions/records/cut.ts";

/** The characters a model takes in one addition: `perToken` of each token of its window left after `reserve`. */
export function windowChars(
    model: { contextWindow: number } | undefined,
    reserve = 0,
    perToken = 1.5,
): number {
    const window = model?.contextWindow;

    if (window === undefined || !Number.isFinite(window) || window <= 0) {
        return Number.POSITIVE_INFINITY;
    }

    return Math.max(1_000, Math.floor((window - reserve) * perToken));
}

/** A text's start and end, with a plain notice of what was left out of the middle. */
function cutToFit(text: string, max: number): string {
    if (text.length <= max) {
        return text;
    }

    const notice = `\n[Cut to fit this model's context window: ${text.length} characters in all, the middle left out.]\n`;
    const kept = Math.max(0, max - notice.length);
    const head = Math.ceil(kept / 2);

    return `${cutWhole(text, head)}${notice}${tailWhole(text, kept - head)}`;
}

/** The texts within `max` characters together: short ones stay whole, longer ones share what is left. */
export function fitTexts(texts: readonly string[], max: number): string[] {
    const fitted = [...texts];
    const shortestFirst = texts.map((_, index) => index);
    let room = max;

    shortestFirst.sort((a, b) => texts[a]!.length - texts[b]!.length);

    for (const [done, index] of shortestFirst.entries()) {
        const share = Math.floor(room / (texts.length - done));

        fitted[index] = cutToFit(texts[index]!, share);
        room -= Math.min(texts[index]!.length, share);
    }

    return fitted;
}
