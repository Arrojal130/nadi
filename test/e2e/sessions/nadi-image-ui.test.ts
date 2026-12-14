import { context, newSession, owner, root, until, work } from "../../helpers.ts";
import { navigateOk, real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { GENERATED_IMAGE_ENTRY } from "../../../src/server/sessions/records/entry-format.ts";

const fakeBase = "http://127.0.0.1:1/v1";
const customId = "codex/gpt-image-2";

writeFileSync(
    join(root, "agent", "models.json"),
    JSON.stringify({
        providers: {
            openai: { baseUrl: fakeBase, apiKey: "fixture-only" },
            openrouter: { baseUrl: fakeBase, apiKey: "fixture-only" },
            "openai-codex": { baseUrl: fakeBase },
            "fixture-images": {
                name: "Fixture Images",
                baseUrl: fakeBase,
                api: "openai-completions",
                apiKey: "fixture-only",
                models: [{ id: customId }, { id: "gpt-image-2" }],
            },
        },
    }),
);
writeFileSync(
    join(root, "agent", "auth.json"),
    JSON.stringify({
        "openai-codex": {
            type: "oauth",
            access: "fixture-only",
            refresh: "fixture-only",
            expires: Date.now() + 3_600_000,
        },
    }),
);

const ui = uiFixture();

test("a generated image is visible in the phone transcript and opens on tap", real, async () => {
    await ui.ready;
    const { app, base, page } = ui;
    const id = await newSession(app);
    const file = `image-${crypto.randomUUID()}.png`;
    const bytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVQI12P8zwAFTDAGAwATKQEDO7FpHgAAAABJRU5ErkJggg==",
        "base64",
    );

    writeFileSync(join(work, file), bytes);
    await (
        await app.conversation(id)
    ).submit(
        {
            type: "write",
            entry: {
                kind: GENERATED_IMAGE_ENTRY,
                data: { file, sha256: createHash("sha256").update(bytes).digest("hex") },
            },
        },
        context,
    );

    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/s/${Number(id)}`);
    assert.ok(await page.waitFor({ selector: ".generated-image img" }));
    assert.ok(await page.waitFor({ text: file }));
    assert.equal(
        await page.evaluate(`
        const img = document.querySelector(".generated-image img");
        const rect = img.getBoundingClientRect();
        return String(img.naturalWidth === 3 && rect.left >= 0 && rect.right <= innerWidth);
    `),
        "true",
    );
    await page.click({ selector: ".generated-image button" });
    assert.ok(await page.waitFor({ selector: '.lightbox[aria-label="Generated image"] img' }));
    assert.equal(
        await page.evaluate(`return String(document.querySelector(".lightbox img").naturalWidth)`),
        "3",
    );
    await page.evaluate(`(await import("/sessions/stream/store.js")).closeSheet()`);
    await until(
        async () =>
            (await page.evaluate(
                `String(document.querySelector(".lightbox") === null && (history.state?.pocket?.layers ?? 0) === 0)`,
            )) === "true",
        "lightbox history settled",
    );
});

test("Images lists image providers and saves an exact ID or Off", real, async () => {
    await ui.ready;
    const { app, page } = ui;
    const picker = 'select[aria-label="Image generation model"]';
    const spec = `fixture-images/${customId}`;
    const old = "fixture-images/retired-model";

    app.config.setFunctionModel("imageModel", old);
    await navigateOk(page, `${ui.base}/`);
    await page.evaluate(`(await import("/sessions/stream/store.js")).openSettings("images")`);
    assert.ok(await page.waitFor({ selector: picker }));
    await until(
        async () =>
            (await page.evaluate(
                `String(Boolean(document.querySelector(${JSON.stringify(`${picker} option[value="${spec}"]`)})) && Boolean(document.querySelector(${JSON.stringify(`${picker} option[value="${old}"]`)})))`,
            )) === "true",
        "image catalog mounted",
    );
    const { value, options, grouped } = await ui.inPage<{
        value: string;
        options: string[];
        grouped: string[];
    }>(`
        const select = document.querySelector(${JSON.stringify(picker)});
        return JSON.stringify({ value: select.value, options: [...select.options].map((o) => o.textContent),
            grouped: [...select.querySelectorAll("optgroup option")].map((o) => o.value) });
    `);

    assert.equal(value, old);
    assert.deepEqual(options.slice(0, 2), ["Off", old + " (unavailable)"]);
    assert.ok(options.includes(customId));
    assert.ok(grouped.includes("openai-codex/gpt-image-2"));
    assert.ok(grouped.includes("openai/gpt-image-2"));
    assert.ok(grouped.includes("openrouter/openai/gpt-image-2"));
    assert.ok(grouped.includes("fixture-images/gpt-image-2"));

    const save = async (choice: string) => {
        await page.evaluate(`
            const select = document.querySelector(${JSON.stringify(picker)});
            select.value = ${JSON.stringify(choice)};
            select.dispatchEvent(new Event("change", { bubbles: true }));
            await new Promise((ready) => requestAnimationFrame(() => setTimeout(ready, 0)));
            document.querySelector(".settings-savebar .button.primary").click();
        `);
        await until(async () => {
            const synced = await page.evaluate(
                `(await import("/sessions/stream/store.js")).store.state.server?.imageModel ?? ""`,
            );

            return synced === choice && (app.config.functionModels.imageModel ?? "") === choice;
        }, "image choice saved");
    };

    await save(spec);
    await save("");
    await assert.rejects(app.setFunctionModel(owner(app), "imageModel", old), /available image/);
});
