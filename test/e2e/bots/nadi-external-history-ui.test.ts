import { home, owner, root, scriptedModel, until, work } from "../../helpers.ts";
import { openBotSheetOnceListed, real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import type { BrowserPage } from "../../../src/server/browser/page.ts";
import { putSource } from "../../../src/server/nadi/external-history/connectors/registry.ts";

// The two tests share one app, in this order.
const ui = uiFixture({
    model: scriptedModel(() => {
        throw new Error("External history UI test must not call a model");
    }),
});

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    await ui.page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
});

async function waitForSheet(page: BrowserPage, selector: string) {
    assert.ok(await page.waitFor({ selector }), `opened ${selector}`);
    await page.evaluate(`
        const sheet = document.querySelector(${JSON.stringify(selector)});
        await Promise.all(sheet.getAnimations()
            .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
            .map((animation) => animation.finished.catch(() => {})));
    `);
}

test(
    "Settings → External history: owner adds sources, sees Gemini partial coverage, tests on demand, and removes",
    real,
    async () => {
        const { page } = ui;
        const piDir = mkdtempSync(join(root, "eh-ui-pi-"));
        const geminiDir = mkdtempSync(join(root, "eh-ui-gemini-"));

        // The page is the extension's: it shows once the owner turns the extension on.
        await ui.app.setExtensionEnabled(owner(ui.app), "nadi-external-history.ts", true);
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).openSettings("ext:nadi-external-history:history")`,
        );
        assert.ok(
            await page.waitFor({
                selector: '.settings-page[data-page="ext:nadi-external-history:history"]',
            }),
        );
        assert.ok(await page.waitFor({ text: "zero background scanning" }));

        await page.click({ label: "Add source" });
        await page.type({ label: "Source ID" }, "pi-local");
        await page.type({ label: "Source label" }, "Pi local");
        await page.type({ label: "Source path" }, piDir);
        await page.click({ label: "Add source" });
        assert.ok(await page.waitFor({ selector: '[data-source-id="pi-local"]' }));

        // No probe result until the owner explicitly taps Test source.
        const beforeProbe = await page.evaluate(
            `document.querySelector('[data-source-id="pi-local"] .eh-probe') !== null`,
        );

        assert.equal(beforeProbe, "false");
        await page.click({ selector: '[data-source-id="pi-local"] button' });
        assert.ok(await page.waitFor({ text: "Live read-only OK" }));

        await page.click({ label: "Add source" });
        await page.type({ label: "Source ID" }, "gemini-brain");
        await page.type({ label: "Source label" }, "Antigravity transcripts");
        await page.evaluate(`
            const select = document.querySelector('select[aria-label="Harness"]');
            select.value = "gemini-jsonl";
            select.dispatchEvent(new Event("change", { bubbles: true }));
        `);
        assert.ok(await page.waitFor({ text: "conversations/*.db" }));
        await page.type({ label: "Source path" }, geminiDir);
        await page.click({ label: "Add source" });

        assert.ok(await page.waitFor({ selector: '[data-source-id="gemini-brain"]' }));
        assert.ok(await page.waitFor({ text: "Partial coverage" }));
        await page.click({ selector: '[data-source-id="gemini-brain"] button' });
        assert.ok(await page.waitFor({ text: "partial coverage (transcript.jsonl only)" }));

        // Duplicate ID on Add must fail with 409 rather than silently overwriting the existing source.
        await page.click({ label: "Add source" });
        await page.type({ label: "Source ID" }, "pi-local");
        await page.type({ label: "Source label" }, "Duplicate attempt");
        await page.type({ label: "Source path" }, geminiDir);
        await page.click({ label: "Add source" });
        assert.ok(await page.waitFor({ text: "already exists" }));
        await page.click({ label: "Cancel" });
        assert.ok(await page.waitFor({ text: "Pi local" }));

        await page.click({ selector: '[data-source-id="pi-local"] button.danger' });
        assert.ok(await page.waitFor({ text: "removed" }));
        const removed = await page.evaluate(
            `document.querySelector('[data-source-id="pi-local"]') !== null`,
        );

        assert.equal(removed, "false");
    },
);

test(
    "Edit bot → Extensions → External history: grants save with the sheet, and a repointed source is refused and flagged",
    real,
    async () => {
        const { app, base: url, page } = ui;
        const dirA = mkdtempSync(join(root, "eh-bot-a-"));
        const dirB = mkdtempSync(join(root, "eh-bot-b-"));
        const dirC = mkdtempSync(join(root, "eh-bot-c-"));
        const agents = join(home, ".agents", "agents");
        const file = join(agents, "eh-bot-ui.md");

        mkdirSync(agents, { recursive: true });
        writeFileSync(
            file,
            `---\nname: History Bot\nnoidFolder: ${work}\ntoolGroups: [external-history]\n---\nHistory bot.\n`,
        );
        putSource(app.config, app.dataDir, {
            id: "pi-work",
            label: "Pi work",
            harness: "pi-jsonl",
            path: dirA,
            mode: "live",
            enabled: true,
        });
        putSource(app.config, app.dataDir, {
            id: "codex-work",
            label: "Codex work",
            harness: "codex-jsonl",
            path: dirC,
            mode: "live",
            enabled: true,
        });

        const bot = await app.bots.create(
            owner(app),
            { name: "History Bot", kind: "host", folder: work },
            file,
            { toolGroups: ["external-history"] },
        );

        await app.setExtensionEnabled(owner(app), "nadi-external-history.ts", true);

        const chip = (label: string) =>
            `section[aria-label="External history"] button[title^="${label}"]`;
        const pressed = async (label: string) =>
            page.evaluate(
                `document.querySelector(${JSON.stringify(chip(label))})?.getAttribute("aria-pressed")`,
            );

        const openSection = async () => {
            await page.navigate(`${url}/s/${Number(bot.id)}`);
            await openBotSheetOnceListed(page, Number(bot.id));
            await waitForSheet(page, ".bot-sheet");
            await page.click({ selector: "#bot-tab-extensions" });
            assert.ok(
                await page.waitFor({
                    selector:
                        '[data-extension-id="nadi-external-history"] [data-part="ext-settings-btn"]',
                }),
            );
            await page.click({
                selector:
                    '[data-extension-id="nadi-external-history"] [data-part="ext-settings-btn"]',
            });
            assert.ok(await page.waitFor({ text: "Pi work" }));
        };

        const save = () => page.click({ selector: ".bot-sheet .sheet-actions .button.primary" });

        await openSection();
        await page.click({ selector: chip("pi-jsonl") });
        await save();
        await until(
            () => app.config.externalHistory.grants[bot.bot.id]?.length === 1,
            "the pi-work grant",
        );
        const originalDigest = app.config.externalHistory.grants[bot.bot.id]?.[0]?.pathDigest;

        assert.ok(originalDigest);

        // Repoint pi-work while the sheet is open: granting codex-work too must fail with 409 and keep the sheet
        // open, instead of silently granting the repointed pi-work corpus.
        await openSection();
        putSource(app.config, app.dataDir, {
            id: "pi-work",
            label: "Pi work",
            harness: "pi-jsonl",
            path: dirB,
            mode: "live",
            enabled: true,
        });
        await page.click({ selector: chip("codex-jsonl") });
        await save();
        assert.ok(await page.waitFor({ text: "changed since it was loaded" }));
        assert.ok(await page.waitFor({ selector: ".bot-sheet" }));
        assert.deepEqual(app.config.externalHistory.grants[bot.bot.id], [
            { sourceId: "pi-work", pathDigest: originalDigest },
        ]);

        // Reopened, the repointed source is marked and no longer picked: the owner grants it again on purpose.
        await openSection();
        assert.ok(await page.waitFor({ text: "Repointed" }));
        assert.equal(await pressed("pi-jsonl"), "false");
    },
);
