import { home, owner, until, work } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import type {
    ClassifyRequest,
    ClassifyResult,
} from "../../../src/server/nadi/function-models/classify.ts";

// Edit bot → Skills → Recommend with a fake classifier that likes only beta-skill (and every tool row): a late answer
// after an edit or after Save starts is dropped, Add fills with a named ledger and Undo, Replace changes nothing until
// Put in draft, and Save writes exactly the draft.
const MODEL = "fake/classifier";
const ui = uiFixture();
const file = join(home, ".agents", "agents", "rec-ui.md");
let id = 0;

function answer(request: ClassifyRequest): ClassifyResult {
    const { skills, toolRows } = request.state as { skills?: object; toolRows?: object };
    const names = Object.keys(skills ?? toolRows ?? {});
    const answers = Object.fromEntries(
        names.map((name, index) => [
            `q${index}`,
            { type: "bool", probability: name === "beta-skill" || toolRows ? 0.95 : 0.1 },
        ]),
    );

    return { status: "answered", model: MODEL, answers, refused: [] } as ClassifyResult;
}

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    for (const name of ["alpha-skill", "beta-skill"]) {
        mkdirSync(join(home, ".agents", "skills", name), { recursive: true });
        writeFileSync(
            join(home, ".agents", "skills", name, "SKILL.md"),
            `---\nname: ${name}\ndescription: ${name} work.\n---\n`,
        );
    }

    mkdirSync(join(home, ".agents", "agents"), { recursive: true });
    writeFileSync(
        file,
        `---\nname: Rec UI\nnoidFolder: ${work}\ntools: [read]\nskills: [alpha-skill]\n---\nReports.\n`,
    );
    id = Number(
        (
            await ui.app.bots.create(
                owner(ui.app),
                { name: "Rec UI", kind: "host", folder: work },
                file,
                { tools: ["read"] },
            )
        ).id,
    );
    ui.app.config.setFunctionModel("classifyModel", MODEL);
    ui.app.classifier.classify = async (request) => answer(request);
    await ui.page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
    await ui.page.navigate(`${ui.base}/s/${id}`);
});

const tap = (selector: string) =>
    ui.page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const tapText = (text: string) =>
    ui.page.evaluate(
        `[...document.querySelectorAll(".bot-sheet button, .bot-subsheet button")].find((each) => each.textContent.trim().startsWith(${JSON.stringify(text)})).click()`,
    );
const picked = async (name: string) =>
    ui.page.evaluate(
        `document.querySelector('.skill-form button.chip.pick[data-key="${name}"]').getAttribute("aria-pressed")`,
    );
const gone = (selector: string) =>
    until(
        async () =>
            (await ui.page.evaluate(
                `document.querySelector(${JSON.stringify(selector)}) === null`,
            )) === "true",
        `${selector} gone`,
    );
const RECOMMEND = '[data-part="recommend"] .bot-recommend-row > button';
// Holds each POST answer of a route whose URL ends with a key of `held` until `held[key].resolve()`.
const hold = (ends: string[]) =>
    ui.page.evaluate(`
        window.original ??= window.fetch;
        window.held = Object.fromEntries(${JSON.stringify(ends)}.map((end) => [end, Promise.withResolvers()]));
        window.fetch = async (url, init) => {
            const response = await window.original(url, init);
            const gate = window.held[Object.keys(window.held).find((end) => String(url).endsWith(end))];
            if (gate && init?.method === "POST") await gate.promise;
            return response;
        };
    `);

test(
    "Skills Recommend: late answer dropped, Add with Undo, Replace via its sheet, Save writes the draft",
    real,
    async () => {
        const { page } = ui;
        const bytes = readFileSync(file, "utf8");

        await page.evaluate(
            `(await import("/sessions/stream/store.js")).openSheet({ type: "bot", id: ${id} })`,
        );
        assert.ok(await page.waitFor({ selector: "#bot-tab-skills" }));
        await tap("#bot-tab-skills");
        assert.ok(await page.waitFor({ selector: `${RECOMMEND}:enabled` }));

        // The InfoTip names what is sent, the owner's category descriptions included.
        await tap('[data-part="recommend"] .info-tip-button');
        assert.ok(await page.waitFor({ text: "also each category's description" }));
        await tap('[data-part="recommend"] .info-tip-button');

        // An answer that comes back after an edit in this tab changes nothing.
        await hold(["/recommend"]);
        await tap(RECOMMEND);
        assert.ok(await page.waitFor({ text: "Recommending…" }));
        await tap('.skill-form button.chip.pick[data-key="alpha-skill"]');
        await page.evaluate(`window.held["/recommend"].resolve()`);
        assert.ok(await page.waitFor({ text: "Result dropped: this tab changed while it ran." }));
        assert.equal(await picked("beta-skill"), "false");
        await tap('.skill-form button.chip.pick[data-key="alpha-skill"]');

        // Add fills the draft at once, names the gain, and Undo puts the draft back.
        await tap(RECOMMEND);
        assert.ok(await page.waitFor({ text: "Recommended · 1 added" }));
        assert.equal(await picked("beta-skill"), "true");
        await tapText("Undo");
        await gone('[data-part="recommend-ledger"]');
        assert.equal(await picked("beta-skill"), "false");

        // Replace shows its ledger first; Cancel changes nothing, Put in draft fills.
        await tap('[aria-label="Recommend mode"] button:nth-child(2)');
        await tap(RECOMMEND);
        assert.ok(await page.waitFor({ text: "Lost · 1" }));
        assert.ok(await page.waitFor({ text: "Gain · 1" }));
        await tapText("Cancel");
        await gone(".bot-subsheet");
        assert.deepEqual(
            [await picked("alpha-skill"), await picked("beta-skill")],
            ["true", "false"],
        );
        assert.equal(readFileSync(file, "utf8"), bytes, "nothing is written without Save");
        await tap(RECOMMEND);
        assert.ok(await page.waitFor({ text: "Put in draft (2)" }));
        await tapText("Put in draft");
        assert.ok(await page.waitFor({ text: "Recommended · 1 added, 1 removed" }));
        await tap(".bot-sheet-footer button.primary");
        await gone(".bot-sheet");
        assert.deepEqual((await ui.app.bots.skillSettings(owner(ui.app), id as never)).skills, [
            "beta-skill",
        ]);
    },
);

test("Auto-equip: an answer still on its way when Save starts is dropped", real, async () => {
    const { page } = ui;
    const AUTO_EQUIP = '[data-part="auto-equip"] .bot-recommend-row > button.button';

    await page.evaluate(
        `(await import("/sessions/stream/store.js")).openSheet({ type: "bot", id: ${id} })`,
    );
    assert.ok(await page.waitFor({ selector: "#bot-tab-skills" }));
    await tap("#bot-tab-skills");
    assert.ok(await page.waitFor({ selector: `${RECOMMEND}:enabled` }));
    // Something else to save, so that Save runs; the Tools draft stays as it is.
    await tap('.skill-form button.chip.pick[data-key="alpha-skill"]');
    await tap("#bot-tab-tools");
    assert.ok(await page.waitFor({ selector: `${AUTO_EQUIP}:enabled` }));
    await hold(["/recommend", "/tools"]);
    await tap(AUTO_EQUIP);
    assert.ok(await page.waitFor({ text: "Auto-equipping…" }));
    // Save starts and waits on its answer; the Auto-equip answer lands meanwhile, with the sheet still open.
    await tap(".bot-sheet-footer button.primary");
    await page.evaluate(`window.held["/recommend"].resolve()`);
    assert.ok(await page.waitFor({ text: "Result dropped: this tab changed while it ran." }));
    assert.equal(
        await page.evaluate(`document.querySelector('[data-part="auto-equip-sheet"]') === null`),
        "true",
    );
    await page.evaluate(`window.held["/tools"].resolve()`);
    await gone(".bot-sheet");
    assert.deepEqual(
        (await ui.app.toolPolicies.view(owner(ui.app), id as never)).profileDefaults.tools,
        ["read"],
        "Save wrote the Tools draft it started with",
    );
});

test("Auto-equip preview exports a .txt summary via the header SVG button", real, async () => {
    const { page } = ui;
    const AUTO_EQUIP = '[data-part="auto-equip"] .bot-recommend-row > button.button';

    await page.evaluate(`(() => {
        window.__exported = null;
        const origCreate = URL.createObjectURL.bind(URL);
        URL.createObjectURL = (blob) => {
            blob.text().then((text) => { window.__exported = { ...(window.__exported ?? {}), text }; });
            return origCreate(blob);
        };
        const origClick = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
            if (this.download) {
                window.__exported = { ...(window.__exported ?? {}), filename: this.download };
                return;
            }
            return origClick.call(this);
        };
    })()`);
    await page.evaluate(
        `(await import("/sessions/stream/store.js")).openSheet({ type: "bot", id: ${id} })`,
    );
    assert.ok(await page.waitFor({ selector: `${AUTO_EQUIP}:enabled` }));
    await tap(AUTO_EQUIP);
    assert.ok(await page.waitFor({ selector: '[data-part="equip-export-txt"]' }));
    await tap('[data-part="equip-export-txt"]');
    await until(
        async () =>
            (await page.evaluate(
                `Boolean(window.__exported?.filename && window.__exported?.text)`,
            )) === "true",
        "exported .txt captured",
    );
    const exported = JSON.parse(await page.evaluate(`JSON.stringify(window.__exported)`)) as {
        filename: string;
        text: string;
    };

    assert.match(exported.filename, /^auto-equip-rec-ui-\d{4}-\d{2}-\d{2}\.txt$/);
    assert.match(
        exported.text,
        /^Auto-equip preview\nBot: Rec UI\nMode: Add\nModel: fake\/classifier/,
    );
    assert.match(exported.text, /=== MCP .*===/);
    assert.match(exported.text, /=== Skills .*===/);
    assert.match(exported.text, /=== Extensions .*===/);
    assert.match(exported.text, /=== Tools .*===/);
    await tap(".bot-subsheet .sheet-actions button:first-child");
    await gone(".bot-subsheet");
    await tap('.bot-sheet [aria-label="Close"]');
    await gone(".bot-sheet");
});
