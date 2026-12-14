import { home, owner, root, scriptedModel, until, work } from "../../helpers.ts";
import { openBotSheetOnceListed, real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";

// Settings → Skill folders (global add/check/save/remove + folded Built-in + Settings head (i)) and
// Edit bot → Skills → Folders (draft add previews new folder's skills before Save, then writes agent file).
const ui = uiFixture({ model: scriptedModel(), open: { mainBot: true } });
const extraWork = mkdtempSync("/tmp/sk2b-ui.");
const globalDir = join(extraWork, "global-extra");
const botDir = join(extraWork, "bot-extra");
const agentsDir = join(home, ".agents", "agents");
const builderFile = join(agentsDir, "sk2b-builder.md");

let builderId = 0;
let mainId = 0;

function writeSkill(dir: string, rel: string, description: string): void {
    const folder = join(dir, rel);
    const name = rel.split("/").pop()!;

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${description}\n---\nBody for ${name}.\n`,
    );
}

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    mkdirSync(agentsDir, { recursive: true });
    writeSkill(join(home, ".agents", "skills"), "builtin-home-skill", "Home skill.");
    writeSkill(join(root, "agent", "skills"), "builtin-pi-skill", "Pi skill.");
    writeSkill(globalDir, "global-budget", "Global budget helper.");
    writeSkill(globalDir, "builtin-home-skill", "Shadowed global skill.");
    writeSkill(botDir, "builder/tax-ledger", "Bot-only tax ledger skill.");
    writeSkill(botDir, "builder/ocr-helper", "Bot-only OCR helper.");
    writeFileSync(
        builderFile,
        `---\nname: Builder\ndescription: Finance helper.\nnoidFolder: ${work}\n---\nHelp with finance.\n`,
    );

    await ui.app.bots.syncAgentFiles();
    const builder = ui.app.bots.list().find((entry) => entry.bot.file === builderFile);
    const main = ui.app.bots.list().find((entry) => entry.bot.main === true);

    assert.ok(builder, "fixture Builder bot synced");
    assert.ok(main, "fixture main bot present");
    builderId = Number(builder.conversationId);
    mainId = Number(main.conversationId);

    await ui.page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
});

after(() => {
    rmSync(extraWork, { recursive: true, force: true });
});

test(
    "Skill folders UI: global check/save/remove and bot folder live skill preview before Save",
    real,
    async () => {
        const { page } = ui;

        // 1. Settings → Skills → Folders: head uses (i), no prose paragraph, Built-in expands on tap.
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).openSettings("ext:nadi-skill-organize:skills")`,
        );
        assert.ok(await page.waitFor({ selector: ".sf-page" }), "Skills opens on its Folders tab");
        assert.equal(
            await page.evaluate(`Boolean(document.querySelector(".settings-page-head p"))`),
            "false",
            "Settings head uses (i) instead of a prose paragraph",
        );
        assert.equal(
            await page.evaluate(
                `Boolean(document.querySelector('.settings-crumbs [aria-label="About Skills"]'))`,
            ),
            "true",
            "phone header places (i) next to the title",
        );
        assert.ok(await page.waitFor({ text: "No extra folders." }));

        // Expand Built-in fold row.
        await page.evaluate(`document.querySelector(".sf-builtin-toggle").click()`);
        assert.ok(await page.waitFor({ selector: ".sf-builtin-list" }));
        assert.ok(await page.waitFor({ text: "~/.agents/skills" }));

        // 2. Global folder: type path → Check → inspect sample & count → Add → saved & persisted.
        await page.evaluate(`
            const input = document.querySelector(".sf-add input");
            input.value = ${JSON.stringify(globalDir)};
            input.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        assert.ok(await page.waitFor({ selector: ".sf-check-btn" }));
        await page.evaluate(`document.querySelector(".sf-check-btn").click()`);
        assert.ok(await page.waitFor({ selector: ".sf-confirm" }));
        assert.ok(await page.waitFor({ text: "2 skills" }));
        assert.ok(await page.waitFor({ text: "global-budget" }));

        await page.evaluate(
            `[...document.querySelectorAll(".sf-confirm-actions button")].find((b) => b.textContent.trim() === "Add").click()`,
        );
        assert.ok(
            await page.waitFor({ selector: `.sf-row[data-path=${JSON.stringify(globalDir)}]` }),
        );
        assert.ok(await page.waitFor({ text: "1 shadowed" }));
        assert.deepEqual(ui.app.config.skillFolders.folders, [globalDir]);

        // 2b. Adding an overlapping subfolder gets 400 "already loaded" inline on the add strip.
        const nestedGlobal = join(globalDir, "global-budget");

        await page.evaluate(`
            const input = document.querySelector(".sf-add input");
            input.value = ${JSON.stringify(nestedGlobal)};
            input.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        await page.evaluate(`document.querySelector(".sf-check-btn").click()`);
        assert.ok(await page.waitFor({ selector: ".sf-confirm" }));
        await page.evaluate(
            `[...document.querySelectorAll(".sf-confirm-actions button")].find((b) => b.textContent.trim() === "Add").click()`,
        );
        assert.ok(await page.waitFor({ selector: ".sf-error" }));
        assert.ok(await page.waitFor({ text: "already loaded" }));
        assert.deepEqual(ui.app.config.skillFolders.folders, [globalDir]);

        // 3. Remove global folder in one tap.
        await page.evaluate(
            `document.querySelector('.sf-row[data-path=' + ${JSON.stringify(JSON.stringify(globalDir))} + '] .sf-remove').click()`,
        );
        assert.ok(await page.waitFor({ text: "No extra folders." }));
        assert.deepEqual(ui.app.config.skillFolders.folders, []);

        // 3b. Refused status + computerState (mounted path-only, unreadable warning + (i)).
        await page.evaluate(`
            window.__origFetchSf = window.fetch;
            window.fetch = async (url, init) => {
                if (String(url).endsWith("/api/skill-folders") && (!init?.method || init.method === "GET")) {
                    return new Response(JSON.stringify({
                        revision: 99,
                        builtin: [],
                        limits: { max: 16 },
                        folders: [
                            { path: "~", label: "~", status: "refused", skills: 0, sample: [], shadowed: [], git: false, computer: null, computerState: null },
                            { path: "/opt/mounted", label: "mounted", status: "ok", skills: 2, sample: ["a"], shadowed: [], git: false, computer: "/opt/m", computerState: "mounted" },
                            { path: "/opt/locked", label: "locked", status: "ok", skills: 1, sample: ["b"], shadowed: [], git: false, computer: "/opt/l", computerState: "unreadable" },
                        ],
                    }), { status: 200, headers: { "content-type": "application/json" } });
                }
                return window.__origFetchSf(url, init);
            };
            (await import("/sessions/stream/store.js")).closeSettings();
            (await import("/sessions/stream/store.js")).openSettings("ext:nadi-skill-organize:skills", "folders");
        `);
        assert.ok(await page.waitFor({ text: "refused · not scanned" }));
        assert.ok(await page.waitFor({ text: "The Computer can't read it" }));
        assert.equal(
            await page.evaluate(
                `document.querySelector('.sf-row[data-path="~"]').textContent.includes("Not in the Computer")`,
            ),
            "false",
            "refused row suppresses Not in the Computer",
        );
        assert.equal(
            await page.evaluate(
                `document.querySelector('.sf-row[data-path="/opt/mounted"]').textContent.includes("/opt/m") && !/\\bok\\b/i.test(document.querySelector('.sf-row[data-path="/opt/mounted"]').textContent)`,
            ),
            "true",
            "mounted row shows Computer path without claiming ok",
        );
        await page.evaluate(`window.fetch = window.__origFetchSf; delete window.__origFetchSf;`);

        // 4. Edit bot → Skills → Folders: add a bot folder and see its skills before Save.
        await page.evaluate(`(await import("/sessions/stream/store.js")).closeSettings()`);
        await openBotSheetOnceListed(page, builderId);
        assert.ok(await page.waitFor({ selector: ".bot-sheet #bot-tab-skills" }));
        await page.evaluate(`document.querySelector(".bot-sheet #bot-tab-skills").click()`);
        assert.ok(await page.waitFor({ selector: '[data-part="bot-skills"] .sf-add input' }));

        // Before adding the bot folder, its skill is not in the catalogue.
        assert.equal(
            await page.evaluate(
                `Boolean(document.querySelector('[data-part="bot-skills"] [data-key="tax-ledger"]'))`,
            ),
            "false",
        );

        await page.evaluate(`
            const input = document.querySelector('[data-part="bot-skills"] .sf-add input');
            input.value = ${JSON.stringify(botDir)};
            input.dispatchEvent(new Event("input", { bubbles: true }));
        `);
        assert.ok(await page.waitFor({ selector: '[data-part="bot-skills"] .sf-check-btn' }));
        await page.evaluate(
            `document.querySelector('[data-part="bot-skills"] .sf-check-btn').click()`,
        );
        assert.ok(await page.waitFor({ selector: '[data-part="bot-skills"] .sf-confirm' }));
        await page.evaluate(
            `[...document.querySelectorAll('[data-part="bot-skills"] .sf-confirm-actions button')].find((b) => b.textContent.trim() === "Add").click()`,
        );

        // Live `?folder=` preview auto-opens the new section so its skills appear BEFORE Save.
        assert.ok(
            await page.waitFor({ selector: '[data-part="bot-skills"] [data-key="tax-ledger"]' }),
            "bot folder skill is visible before Save",
        );
        assert.doesNotMatch(
            readFileSync(builderFile, "utf8"),
            /skillFolders/,
            "nothing written to the agent file before Save",
        );

        // Click Save and verify the agent file receives `noid.skillFolders`.
        await page.evaluate(
            `[...document.querySelectorAll(".bot-sheet-footer button")].find((b) => b.textContent.trim() === "Save").click()`,
        );
        assert.ok(await page.waitFor({ text: "Saved." }), "unified bot Save completes");
        assert.match(readFileSync(builderFile, "utf8"), /skillFolders:/);

        // 4b. A stale folder Save keeps edits and offers an explicit discard-and-reload.
        await openBotSheetOnceListed(page, builderId);
        assert.ok(await page.waitFor({ selector: ".bot-sheet #bot-tab-skills" }));
        await page.evaluate(`document.querySelector(".bot-sheet #bot-tab-skills").click()`);
        assert.ok(
            await page.waitFor({
                selector: `[data-part="bot-skills"] .sf-row[data-path=${JSON.stringify(botDir)}]`,
            }),
        );
        await page.evaluate(
            `document.querySelector('[data-part="bot-skills"] .sf-row[data-path=' + ${JSON.stringify(JSON.stringify(botDir))} + '] .sf-remove').click()`,
        );
        // Edit the agent file externally so the sheet's bound revision is stale.
        writeFileSync(builderFile, `${readFileSync(builderFile, "utf8")}\nExternal edit.\n`);
        await page.evaluate(
            `[...document.querySelectorAll(".bot-sheet-footer button")].find((b) => b.textContent.trim() === "Save").click()`,
        );
        assert.ok(await page.waitFor({ text: "Reload the bot's settings" }));
        assert.ok(
            await page.waitFor({
                text: "Discard edits and reload",
            }),
            "409 on skillFolders Save shows the discard-and-reload action",
        );

        // 5. No-file main bot unlocks the Skills selector while keeping Folders Add hidden.
        await openBotSheetOnceListed(page, mainId);
        assert.ok(await page.waitFor({ selector: ".bot-sheet #bot-tab-skills" }));
        await page.evaluate(`document.querySelector(".bot-sheet #bot-tab-skills").click()`);
        assert.ok(
            await page.waitFor({
                selector: '[data-part="bot-skills"] [role="radiogroup"][aria-label="Skill access"]',
            }),
        );
        assert.equal(
            await page.evaluate(
                `Boolean(document.querySelector('[data-part="bot-skills"] .sf-add'))`,
            ),
            "false",
        );
    },
);

test(
    "pocket.settingsPage: Skills shows in place under Tools & skills, switches tabs, and goes with its extension",
    real,
    async () => {
        const { page, app } = ui;
        const nav = `.settings-nav-item[data-page="ext:nadi-skill-organize:skills"]`;
        const file = "nadi-skill-organize.ts";

        await page.evaluate(`(await import("/sessions/stream/store.js")).openSettings()`);
        assert.ok(await page.waitFor({ selector: nav }));
        assert.equal(
            await page.evaluate(
                `document.querySelector(${JSON.stringify(nav)}).closest(".settings-nav-section").querySelector(".settings-nav-group").textContent`,
            ),
            "Tools & skills",
        );
        await page.evaluate(`document.querySelector(${JSON.stringify(nav)}).click()`);
        assert.ok(await page.waitFor({ selector: ".sf-page" }), "the first tab is Folders");
        await page.evaluate(`document.querySelector("#settings-tab-tab-organize").click()`);
        assert.ok(
            await page.waitFor({ selector: ".so-page" }),
            "Organize is another tab of the same page",
        );
        assert.equal(await page.evaluate(`Boolean(document.querySelector(".sf-page"))`), "false");
        assert.equal(
            await page.evaluate(
                `(await import("/sessions/stream/store.js")).store.state.settings.tab`,
            ),
            "organize",
            "the tab is in Settings' route",
        );

        await app.setExtensionEnabled(owner(app), file, false);
        await until(
            async () =>
                (await page.evaluate(`Boolean(document.querySelector(${JSON.stringify(nav)}))`)) ===
                "false",
            "Skills gone with its extension",
        );
        await app.setExtensionEnabled(owner(app), file, true);
    },
);
