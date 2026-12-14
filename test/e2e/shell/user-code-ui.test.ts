// Code in a person's message, in a real browser: `spans` and ``` fences show as code, and nothing else in the
// message changes from what was typed.
import { newSession, say, until } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const ui = uiFixture();
const { inPage } = ui;

test("a person's spans and fences show as code, and the rest as typed", real, async () => {
    const { app, base, page } = ui;
    const id = await newSession(app);
    const text = [
        "Run `npm test` and ``a ` b`` in @src/app.ts, *not* bold.",
        "```js",
        "const x = 1;",
        "```",
        "A stray ` and an open ``` stay text.",
    ].join("\n");

    await say(app, id, text);
    await page.navigate(`${base}/s/${id}`);
    await until(
        async () => (await inPage<string>(TEXT)) !== "",
        "the message in the conversation",
        20_000,
    );

    const shown = await inPage<{
        spans: string[];
        blocks: string[];
        lang: string;
        text: string;
        mention: string;
    }>(SHOWN);

    assert.deepEqual(shown.spans, ["npm test", "a ` b"]);
    assert.deepEqual(shown.blocks, ["const x = 1;"]);
    assert.ok(shown.lang !== "", "the js fence is colored");
    assert.equal(shown.mention, "@src/app.ts");
    assert.equal(
        shown.text,
        "Run npm test and a ` b in @src/app.ts, *not* bold.const x = 1;A stray ` and an open ``` stay text.",
    );
});

/** The first message's text, once it shows. */
const TEXT = `return JSON.stringify(document.querySelector(".user-text")?.textContent ?? "")`;
/** What the first message shows: its spans, its blocks, whether a block is colored, its mention, and its text. */
const SHOWN = `
    const message = document.querySelector(".user-text");

    return JSON.stringify({
        spans: [...message.querySelectorAll(":scope > code")].map((each) => each.textContent),
        blocks: [...message.querySelectorAll("pre.user-code")].map((each) => each.textContent),
        lang: message.querySelector("pre.user-code span")?.className ?? "",
        mention: message.querySelector(".file-mention")?.textContent.trim() ?? "",
        text: message.textContent,
    });
`;
