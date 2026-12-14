import { owner, scriptedModel, until, work } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { before, test } from "node:test";
import type { BrowserPage } from "../../../src/server/browser/page.ts";

async function waitForSheet(page: BrowserPage, selector: string) {
    assert.ok(await page.waitFor({ selector }), `opened ${selector}`);
    await page.evaluate(`
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const sheet = document.querySelector(${JSON.stringify(selector)});
        await Promise.all(sheet.getAnimations()
            .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
            .map((animation) => animation.finished.catch(() => {})));
    `);
    // Clear back.js's 280ms tap-settling guard after a layer opens so immediate E2E taps are not dropped.
    await page.waitFor({ ms: 300 });
}

async function waitForSheetClosed(page: BrowserPage) {
    await until(
        async () => (await page.evaluate(`!document.querySelector(".sec-subsheet")`)) === "true",
        "subsheet closed",
    );
    await page.waitFor({ ms: 300 });
}

const ui = uiFixture({
    model: scriptedModel(() => {
        throw new Error("Secrets UI test must not call a model");
    }),
});

const SECRET_SENTINEL = "fake-sec3-sentinel-value";
const ENV_SENTINEL = "fake-sec3-server-env-value";

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    await ui.app.bots.create(owner(ui.app), { name: "Vault Bot", kind: "host", folder: work });
    await ui.page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
});

test(
    "Settings → Secrets at 390px: add, edit bots without overwriting value, delete, and manage Workspace env",
    real,
    async () => {
        const { app, page } = ui;
        const prevToken = process.env.SEC3_E2E_TOKEN;

        process.env.SEC3_E2E_TOKEN = ENV_SENTINEL;

        try {
            // Seed a workspace env entry so both tabs have real entries to inspect and delete.
            app.secretVault.setEnv("SEC3_WS_FLAG", {
                workspace: work,
                value: "ws-flag-on",
                by: "tool",
            });

            await page.evaluate(
                `(await import("/sessions/stream/store.js")).openSettings("ext:secrets:secrets")`,
            );
            assert.ok(await page.waitFor({ selector: '[data-part="secrets-page"]' }));
            assert.equal(
                await page.evaluate(`document.documentElement.scrollWidth <= window.innerWidth`),
                "true",
                "no horizontal overflow at 390px",
            );

            // Expand Host server env info row: shows names only, never values.
            await page.click({ selector: ".sec-fold-btn" });
            assert.ok(await page.waitFor({ text: "SEC3_E2E_TOKEN" }));
            const leakServerEnv = await page.evaluate(
                `document.documentElement.innerHTML.includes(${JSON.stringify(ENV_SENTINEL)})`,
            );

            assert.equal(leakServerEnv, "false", "server env value must never appear in DOM");

            // Add a secret through the SubSheet at 390px: verify label, hint, inline Name error, and auto-uppercase.
            await page.click({ label: "Add secret" });
            await waitForSheet(page, ".sec-subsheet");
            assert.ok(await page.waitFor({ text: "Secret name (env variable)" }));
            assert.ok(
                await page.waitFor({
                    text: "Uppercase letters, digits, and _ (used as an environment variable name).",
                }),
            );
            // Invalid characters show inline validation right beneath the Name field.
            await page.type({ label: "Secret name (env variable)" }, "bad-name");
            assert.ok(
                await page.waitFor({
                    text: "Secret name must use uppercase letters, digits, and _, starting with a letter or _.",
                }),
            );
            // Typing lowercase auto-uppercases smoothly while preserving caret position.
            const caretCheck = JSON.parse(
                await page.evaluate(`
                    const input = document.querySelector('.sec-subsheet input.mono');
                    input.value = "sec3_key";
                    input.setSelectionRange(4, 4);
                    input.dispatchEvent(new Event("input", { bubbles: true }));
                    JSON.stringify({ value: input.value, start: input.selectionStart, end: input.selectionEnd });
                `),
            );

            assert.deepEqual(caretCheck, { value: "SEC3_KEY", start: 4, end: 4 });
            await page.evaluate(`
                const input = document.querySelector('.sec-subsheet input.mono');
                input.value = "sec3_ui_key";
                input.dispatchEvent(new Event("input", { bubbles: true }));
            `);
            await page.type({ label: "Value" }, SECRET_SENTINEL);
            await page.type({ label: "Note (optional)" }, "E2E key");
            await page.click({ selector: '.sec-subsheet .chip.pick[data-key="pi"]' });
            await page.click({ selector: '.sec-subsheet button[type="submit"]' });
            await waitForSheetClosed(page);

            assert.ok(await page.waitFor({ selector: '[data-secret-name="SEC3_UI_KEY"]' }));
            assert.ok(await page.waitFor({ text: "E2E key" }));

            // Verify zero secret value in DOM, localStorage, and sessionStorage.
            const leaked = await page.evaluate(`
                document.documentElement.innerHTML.includes(${JSON.stringify(SECRET_SENTINEL)}) ||
                JSON.stringify(localStorage).includes(${JSON.stringify(SECRET_SENTINEL)}) ||
                JSON.stringify(sessionStorage).includes(${JSON.stringify(SECRET_SENTINEL)})
            `);

            assert.equal(leaked, "false", "secret value must never persist in DOM or web storage");
            assert.equal(
                (app.secretVault.read().SEC3_UI_KEY as { value: string }).value,
                SECRET_SENTINEL,
            );

            // Add must not overwrite an existing secret, even when submitted from the browser.
            await page.click({ label: "Add secret" });
            await waitForSheet(page, ".sec-subsheet");
            await page.type({ label: "Secret name (env variable)" }, "SEC3_UI_KEY");
            await page.type({ label: "Value" }, "fake-replacement-value");
            await page.click({ selector: '.sec-subsheet .chip.pick[data-key="pi"]' });
            await page.click({ selector: '.sec-subsheet button[type="submit"]' });
            assert.ok(await page.waitFor({ text: "SEC3_UI_KEY is already stored." }));
            assert.equal(app.secretVault.read().SEC3_UI_KEY?.value, SECRET_SENTINEL);
            await page.click({ label: "Cancel" });
            await waitForSheetClosed(page);

            // Reopen in Edit SubSheet, toggle Vault Bot on without touching Value, and save.
            await page.click({ selector: '[data-secret-name="SEC3_UI_KEY"]' });
            await waitForSheet(page, ".sec-subsheet");
            const blankInput = await page.evaluate(
                `document.querySelector('.sec-subsheet input[type="password"]')?.value === ""`,
            );

            assert.equal(blankInput, "true", "Edit SubSheet must start with blank password input");
            const vaultBotId = app.bots.list().find((each) => each.bot.name === "Vault Bot")!.bot
                .id;

            await page.click({
                selector: `.sec-subsheet .chip.pick[data-key=${JSON.stringify(vaultBotId)}]`,
            });
            await page.click({ selector: '.sec-subsheet button[type="submit"]' });
            await waitForSheetClosed(page);
            assert.ok(await page.waitFor({ text: "Vault Bot" }));
            assert.equal(
                (app.secretVault.read().SEC3_UI_KEY as { value: string }).value,
                SECRET_SENTINEL,
                "bot-only edit must keep stored secret value intact",
            );

            // Delete the secret via inline 2-tap confirmation.
            await page.click({ selector: '[data-secret-name="SEC3_UI_KEY"]' });
            await waitForSheet(page, ".sec-subsheet");
            await page.click({ label: "Delete secret" });
            await page.click({ label: "Confirm delete" });
            await waitForSheetClosed(page);
            assert.ok(await page.waitFor({ text: "No secrets stored yet." }));
            assert.equal(app.secretVault.read().SEC3_UI_KEY, undefined);

            await checkWorkspaceEnv();

            // Retired bot ID on a stored secret is visibly flagged in both list and Edit SubSheet.
            const retired = await app.bots.create(owner(app), {
                name: "Old Bot",
                kind: "host",
                folder: work,
            });

            app.secretVault.saveSecret("SEC3_RETIRED_HINT", {
                value: SECRET_SENTINEL,
                bots: [retired.bot.id, "pi"],
            });
            await app.bots.setRetired(owner(app), retired.id, true);
            await page.evaluate(`document.querySelectorAll(".notice").forEach((n) => n.click())`);
            // The list loaded before the bot was retired: leave the page and come back for it again.
            await page.evaluate(
                `const s = await import("/sessions/stream/store.js"); s.openSettings("limits"); s.openSettings("ext:secrets:secrets")`,
            );
            assert.ok(await page.waitFor({ selector: '[data-secret-name="SEC3_RETIRED_HINT"]' }));
            assert.ok(await page.waitFor({ text: "Retired · Old Bot" }));
            await page.click({ selector: '[data-secret-name="SEC3_RETIRED_HINT"]' });
            await waitForSheet(page, ".sec-subsheet");
            assert.ok(
                await page.waitFor({ text: "Untick retired or unknown bots before saving." }),
            );
            const save = '.sec-subsheet button[type="submit"]';

            assert.ok(await page.waitFor({ selector: `${save}[disabled]` }));
            await page.click({
                selector: `.sec-subsheet .chip.pick[data-key=${JSON.stringify(retired.bot.id)}]`,
            });
            assert.ok(await page.waitFor({ selector: `${save}:not([disabled])` }));
            await page.click({ selector: save });
            await waitForSheetClosed(page);
            assert.equal(app.secretVault.read().SEC3_RETIRED_HINT?.value, SECRET_SENTINEL);
            app.secretVault.deleteEntry("SEC3_RETIRED_HINT");
        } finally {
            if (prevToken === undefined) {
                delete process.env.SEC3_E2E_TOKEN;
            } else {
                process.env.SEC3_E2E_TOKEN = prevToken;
            }
        }
    },
);

async function checkWorkspaceEnv() {
    const { app, page } = ui;

    // Switch to Workspace env tab: test denylist feedback, allow-list add/remove, and env entry delete.
    await page.evaluate(`document.querySelectorAll(".notice").forEach((n) => n.click())`);
    await page.evaluate(`(await import("/sessions/stream/store.js")).openSettings("computer")`);
    assert.ok(await page.waitFor({ selector: '[data-part="secrets-env-page"]' }));
    assert.ok(await page.waitFor({ selector: '[data-env-entry="SEC3_WS_FLAG"]' }));

    const addEnvBtn = '.sec-env-add button[type="submit"]:not([disabled])';

    // The page draws again when its data arrives, which can wipe what was typed before: type until it stays.
    await until(
        async () =>
            (await page.evaluate(`
                const input = document.querySelector('input[aria-label="Allowed env variable name"]');
                if (input && input.value !== "LD_PRELOAD") {
                    input.value = "LD_PRELOAD";
                    input.dispatchEvent(new Event("input", { bubbles: true }));
                }
                Boolean(document.querySelector(${JSON.stringify(addEnvBtn)}))
            `)) === "true",
        "the typed env name",
    );
    await page.click({ label: "Add" });
    assert.ok(await page.waitFor({ selector: '[role="alert"]' }));
    assert.ok(await page.waitFor({ text: "denylist" }));

    await page.evaluate(`
        const input = document.querySelector('input[aria-label="Allowed env variable name"]');
        input.value = "SEC3_WS_FLAG";
        input.dispatchEvent(new Event("input", { bubbles: true }));
    `);
    assert.ok(await page.waitFor({ selector: addEnvBtn }));
    // Changes made elsewhere after the tab loaded must survive both actions.
    app.config.setBotEnvNames(["SEC3_LIVE_ADD"]);
    await page.click({ label: "Add" });
    assert.ok(await page.waitFor({ selector: '[data-env-allow="SEC3_WS_FLAG"]' }));
    assert.deepEqual(app.config.botEnvNames, ["SEC3_LIVE_ADD", "SEC3_WS_FLAG"]);

    app.config.setBotEnvNames(["SEC3_WS_FLAG", "SEC3_LIVE_REMOVE"]);
    await page.click({ label: "Remove SEC3_WS_FLAG from allow-list" });
    assert.ok(await page.waitFor({ selector: '[data-env-allow="SEC3_LIVE_REMOVE"]' }));
    assert.deepEqual(app.config.botEnvNames, ["SEC3_LIVE_REMOVE"]);

    // Fail only the next list read: the removal lands, but the stale list must be flagged.
    await page.evaluate(`
        const fetchOriginal = window.fetch;
        window.fetch = (url, ...args) => {
            if (String(url).endsWith("/api/x/secrets/list")) {
                window.fetch = fetchOriginal;
                return Promise.resolve(new Response("", { status: 503 }));
            }
            return fetchOriginal(url, ...args);
        };
    `);
    await page.click({ label: "Remove SEC3_LIVE_REMOVE from allow-list" });
    assert.ok(await page.waitFor({ text: "Could not refresh Workspace env." }));
    assert.deepEqual(app.config.botEnvNames, []);

    await page.click({ label: "Delete SEC3_WS_FLAG" });
    assert.ok(await page.waitFor({ text: "No workspace env entries stored yet." }));
    assert.equal(app.secretVault.read().SEC3_WS_FLAG, undefined);
}
