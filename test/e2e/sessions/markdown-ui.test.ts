import { lastText, newSession, scriptedModel, until } from "../../helpers.ts";
import { chromium, real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { renderMarkdown } from "../../../src/server/http/artifacts.ts";

// Deep enough to run marked out of stack (rakazo #2489), even on Linux Chromium's 8 MB main thread (Node's ~1 MB, as on
// Windows and phones, gives out near 3000): quotes in quotes, then a plain line after.
const DEEP = `${">".repeat(60_000)} deep\n\nafter`;
const ui = uiFixture({
    model: scriptedModel(
        (request) =>
            lastText(request as never).text.includes("ramble")
                ? fauxAssistantMessage([fauxText("and then, and")], { stopReason: "length" })
                : fauxAssistantMessage([fauxText(DEEP)]),
        { pace: false },
    ),
});
let id: ConversationId;

before(async () => {
    await ui.ready;

    if (chromium !== undefined) {
        id = await newSession(ui.app);
    }
});

test("a Markdown artifact that nests too deeply shows as written", async () => {
    const html = await renderMarkdown(DEEP);

    assert.ok(
        html.startsWith('<pre style="white-space:pre-wrap">&#62;&#62;&#62;'),
        html.slice(0, 80),
    );
    assert.ok(html.endsWith("deep\n\nafter</pre>"), html.slice(-80));
    assert.equal(html.includes("<blockquote"), false);
    assert.equal(await renderMarkdown("# Title"), "<h1>Title</h1>\n");
});

test(
    "a reply that nests too deeply shows as written, and the transcript still draws",
    real,
    async () => {
        await ui.page.setViewport(VIEWPORTS.desktop);
        await ui.page.navigate(`${ui.base}/s/${Number(id)}`);
        await until(
            async () =>
                await ui.inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".composer textarea") !== null)`,
                ),
            "the message box",
            20_000,
        );
        await ui.page.type({ selector: ".composer textarea" }, "nest");
        await ui.page.press("Enter");
        await until(
            async () =>
                await ui.inPage<boolean>(`
                const plain = document.querySelector(".reply .md-plain");

                return JSON.stringify(plain !== null && plain.textContent.endsWith("deep\\n\\nafter"));
            `),
            "the reply, as written",
            60_000,
        ).catch(async (error: unknown) => {
            const seen = await ui.page.evaluate(`
            return JSON.stringify({
                path: location.pathname,
                replies: document.querySelectorAll(".reply").length,
                quotes: document.querySelectorAll(".reply blockquote").length,
                md: document.querySelector(".reply .md")?.outerHTML.slice(0, 300),
                classes: [...document.querySelectorAll(".reply *")].map((n) => n.className).filter(Boolean).slice(0, 30),
            });
        `);

            throw new Error(`${String(error)}: ${seen}`);
        });

        const shown = await ui.inPage<{ asked: boolean; quotes: number; wraps: string }>(`
        const plain = document.querySelector(".reply .md-plain");

        return JSON.stringify({
            asked: [...document.querySelectorAll(".transcript *")].some((node) => node.textContent === "nest"),
            quotes: document.querySelectorAll(".reply blockquote").length,
            wraps: getComputedStyle(plain).whiteSpace,
        });
    `);

        assert.deepEqual(shown, { asked: true, quotes: 0, wraps: "pre-wrap" });
    },
);

test("a reply the output limit cut says so under its words (rakazo #2342)", real, async () => {
    await ui.page.type({ selector: ".composer textarea" }, "ramble");
    await ui.page.press("Enter");
    await until(
        async () =>
            await ui.inPage<boolean>(`
                return JSON.stringify(
                    [...document.querySelectorAll(".reply .muted.small")].some(
                        (note) => note.textContent === "Cut off at the model's output limit.",
                    ),
                );
            `),
        "the cut note",
        20_000,
    );
});
