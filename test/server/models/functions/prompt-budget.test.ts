// The prompt budget: what Nadi adds to the first request of a plain session (from Pi Pocket c3ad1d7a).
// A health report, not a gate (owner, 2026-11-28): long prompts can be worth it. The suite always
// reports sizes; set NADI_PROMPT_BUDGET / NADI_FEEDBACK_PROMPT_BUDGET (or run `npm run
// health:prompt`) to fail when a budget is exceeded, for review.
import { cleanUp, newSession, openApp, say, scriptedModel } from "../../../helpers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";

/** Optional budget in characters from the environment; unset or 0 means report only. */
function budget(name: string, legacyName: string): number | undefined {
    const value = Number(process.env[name] ?? process.env[legacyName] ?? "");

    return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** About 3,000 tokens at 12,000 (10,046 when set; 11,361 with the ask tool). */
const LIMIT = budget("NADI_PROMPT_BUDGET", "NOID_PROMPT_BUDGET");
// RF1 is offered by default; its schema and guide are measured separately from other tools.
const FEEDBACK_LIMIT = budget("NADI_FEEDBACK_PROMPT_BUDGET", "NOID_FEEDBACK_PROMPT_BUDGET");
const FEEDBACK = new Set(["report_feedback", "feedback_reporting"]);
/** Pi's own tools, and the owner's AGENTS.md and skills: not Nadi's to count. */
const NOT_OURS = new Set(["read", "bash", "edit", "write", "project_context", "skills"]);

type Tool = { name: string; description: string; parameters: unknown };
type System = { sections?: Record<string, string>; toolsAdded?: Tool[] };

test("a new session's sections and tool schemas fit the prompt budget", async (t) => {
    let first: { messages: System[] } | undefined;
    const app = await openApp(
        scriptedModel((request) => {
            first ??= request as never;

            return fauxAssistantMessage([fauxText("ok")]);
        }),
    );

    await say(app, await newSession(app), "hello");
    await app.close();
    cleanUp();
    const items = first!.messages.flatMap((message) => [
        ...Object.entries(message.sections ?? {}).map(
            ([name, text]) => [name, text.length] as const,
        ),
        ...(message.toolsAdded ?? []).map(
            ({ name, description, parameters }) =>
                [name, JSON.stringify({ name, description, parameters }).length] as const,
        ),
    ]);
    const feedback = items
        .filter(([name]) => FEEDBACK.has(name))
        .reduce((sum, [, size]) => sum + size, 0);
    const ours = items
        .filter(([name]) => !NOT_OURS.has(name) && !FEEDBACK.has(name))
        .sort((a, b) => b[1] - a[1]);
    const total = ours.reduce((sum, [, size]) => sum + size, 0);
    const biggest = ours.slice(0, 5).map(([name, size]) => `${name} ${size}`);

    t.diagnostic(`prompt ${total} chars, RF1 ${feedback} chars`);
    t.diagnostic(`all: ${ours.map(([name, size]) => `${name} ${size}`).join(", ")}`);
    assert.ok(feedback > 0, "RF1's report_feedback tool and guide reach a new session.");

    if (FEEDBACK_LIMIT !== undefined) {
        assert.ok(
            feedback <= FEEDBACK_LIMIT,
            `RF1's default prompt footprint is ${feedback} characters (budget ${FEEDBACK_LIMIT}).`,
        );
    }

    if (LIMIT !== undefined) {
        assert.ok(
            total <= LIMIT,
            `Nadi's prompt is ${total} characters, over the budget of ${LIMIT}. Biggest: ${biggest.join(", ")}. Review it: shorten, defer a tool (tool-search.ts), or raise the budget on purpose.`,
        );
    }
});
