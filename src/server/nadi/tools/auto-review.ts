/** Stored auto review preferences. The checker is retired: nothing reads or writes them, and the kind stays readable. */
import { defineDoc, type ModelRef } from "@earendil-works/pi-durable";
import { rebased } from "../../storage/docs.ts";

export type AutoReviewState = { on: boolean; model?: ModelRef; backup?: ModelRef };

export const AutoReviewDoc = defineDoc<AutoReviewState>({
    kind: "x.noid.auto-review",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ on: false }),
});
