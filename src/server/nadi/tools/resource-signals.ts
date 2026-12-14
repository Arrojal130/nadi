/**
 * Frontier resource signals for bounded runs: append compact budget/elapsed footers only on new wake messages or
 * top-level tool results, never rewriting system sections or prior turns so prompt caching stays intact.
 */
import {
    defineExtension,
    hook,
    ToolTask,
    type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { dollars, type ActiveBudgetStatus } from "../../models/providers/spend.ts";

/** Compact elapsed duration: `0s`, `14s`, `2m14s`, `1h05m`. */
export function formatDuration(ms: number): string {
    const totalSeconds = Math.max(0, Math.round(ms / 1000));

    if (totalSeconds < 60) {
        return `${totalSeconds}s`;
    }

    const totalMinutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;

    if (totalMinutes < 60) {
        return `${totalMinutes}m${String(seconds).padStart(2, "0")}s`;
    }

    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;

    return `${hours}h${String(minutes).padStart(2, "0")}m`;
}

/** Single-line budget footer for a bounded session, team, or routine. */
export function formatBudgetStatus(status: ActiveBudgetStatus): string {
    const label = status.kind === "routine" ? "Routine budget" : "Budget";

    if (status.unit === "tokens") {
        const spent = Math.round(status.spent).toLocaleString("en-US");
        const limit = Math.round(status.limit).toLocaleString("en-US");

        return `[${label}: ${spent} / ${limit} tok spent]`;
    }

    return `[${label}: ${dollars(status.spent)} / ${dollars(status.limit)} spent]`;
}

/** Return a copy of `result` with `footer` appended to its last text block (or a new text block if none). */
export function appendOutputFooter(
    result: ToolExecutionResult,
    footer: string,
): ToolExecutionResult {
    const existing = result.output ?? [];
    const output = [...existing];

    for (let index = output.length - 1; index >= 0; index -= 1) {
        const block = output[index];

        if (block !== undefined && block.type === "text") {
            const separator = block.text === "" ? "" : "\n\n";

            output[index] = { ...block, text: `${block.text}${separator}${footer}` };

            return { ...result, output };
        }
    }

    output.push({ type: "text", text: footer });

    return { ...result, output };
}

/** Append live spend status to top-level tool results only on sessions/teams/routines with an active cap. */
export function createResourceSignalsExtension(app: NadiApp) {
    return defineExtension({
        name: "noid-resource-signals",
        hooks: [
            hook(ToolTask, {
                afterTool(call, result, api) {
                    if (call.parent !== undefined) {
                        return undefined;
                    }

                    const status = app.spend.activeBudgetStatus(api.conversationId);

                    if (status === undefined) {
                        return undefined;
                    }

                    return appendOutputFooter(result, formatBudgetStatus(status));
                },
            }),
        ],
    });
}
