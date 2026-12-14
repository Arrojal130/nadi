/**
 * One order for work lists: by rank first (lower first: the way to the current chat, then work going on or needing
 * someone, then history), then newest first, then the later listed first.
 */
export type PriorityRecency = {
    /** Lower ranks come first. */
    rank: number;
    /** When it last moved (ms); newer first. */
    recency: number;
    /** A tie-break: the higher first. */
    index: number;
};

export function comparePriorityRecency(a: PriorityRecency, b: PriorityRecency): number {
    return a.rank - b.rank || b.recency - a.recency || b.index - a.index;
}
