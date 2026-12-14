import { home, owner, scriptedModel, until, work } from "../../helpers.ts";
import { openBotSheetOnceListed, real, setMotion, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import type { BrowserPage } from "../../../src/server/browser/page.ts";
import { agentFrontmatter } from "../../../src/server/nadi/agent-files/agent-files.ts";

const model = scriptedModel(() => {
    throw new Error("Thinking pill UI test must not call a model");
});

Object.assign(model.getModel("faux-2")!, { reasoning: true });

const ui = uiFixture({ model, motion: true });

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    await ui.page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
});

async function waitForLayer(page: BrowserPage, selector: string) {
    assert.ok(await page.waitFor({ selector }), `opened ${selector}`);
    await page.evaluate(`
        const el = document.querySelector(${JSON.stringify(selector)});
        await Promise.all(el.getAnimations()
            .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
            .map((animation) => animation.finished.catch(() => {})));
    `);
}

async function waitClosed(page: BrowserPage, selector: string, label = `${selector} closed`) {
    await until(
        async () =>
            (await page.evaluate(
                `document.querySelector(${JSON.stringify(selector)}) === null`,
            )) === "true",
        label,
    );
    // Let back.js's 280ms layer-settling guard clear before the next tap.
    await new Promise((resolve) => setTimeout(resolve, 350));
}

test(
    "Effort Pill: 390px inline unfold, 22px halftone track, 44px stops, keyboard nav + Escape focus restore, Default reset, and Save",
    real,
    async () => {
        const { app, page } = ui;
        const agents = join(home, ".agents", "agents");
        const file = join(agents, "thinking-pill-bot.md");

        mkdirSync(agents, { recursive: true });
        writeFileSync(
            file,
            [
                "---",
                "name: Thinking Pill Bot",
                `nadiFolder: ${work}`,
                "nadi:",
                "  model: faux/faux-2",
                "---",
                "Thinking test prompt.",
                "",
            ].join("\n"),
        );

        const me = owner(app);
        const created = await app.bots.create(
            me,
            { name: "Thinking Pill Bot", kind: "host", folder: work },
            file,
        );

        await page.navigate(`${ui.base}/s/${Number(created.id)}`);
        await openBotSheetOnceListed(page, Number(created.id));
        await waitForLayer(page, ".bot-sheet");
        assert.ok(await page.waitFor({ selector: '[data-part="thinking-pill"]:enabled' }));

        const pill = '[data-part="thinking-pill"]';
        const panel = '[data-part="thinking-effort-panel"]';
        const initialPill = await ui.inPage<{
            text: string;
            level: string | null;
            isDefault: boolean;
            expanded: string | null;
            panelOpen: boolean;
        }>(`(() => {
            const el = document.querySelector(${JSON.stringify(pill)});
            return JSON.stringify({
                text: el.textContent.replace(/\\s+/g, " ").trim(),
                level: el.getAttribute("data-level"),
                isDefault: el.classList.contains("is-default"),
                expanded: el.getAttribute("aria-expanded"),
                panelOpen: document.querySelector(${JSON.stringify(panel)}) !== null,
            });
        })()`);

        assert.match(initialPill.text, /Thinking.*Default/);
        assert.equal(initialPill.level, "default");
        assert.equal(initialPill.isDefault, true);
        assert.equal(initialPill.expanded, "false");
        assert.equal(initialPill.panelOpen, false);

        await page.click({ selector: pill });
        assert.ok(await page.waitFor({ selector: panel }));
        assert.equal(
            await page.evaluate(
                `document.querySelector('[data-part="thinking-effort-panel"] .bot-thinking-reset-btn') === null`,
            ),
            "true",
        );

        const stopMetrics = await ui.inPage<{
            count: number;
            minHeight: number;
            trackHeight: number;
            panelWidth: number;
            lensPresent: boolean;
        }>(
            `(() => {
                const stops = [...document.querySelectorAll('[data-part="thinking-effort-panel"] .thinking-effort-stop')];
                const minHeight = Math.min(...stops.map((btn) => btn.getBoundingClientRect().height));
                const trackHeight = document.querySelector('[data-part="thinking-effort-panel"] .thinking-effort-track').getBoundingClientRect().height;
                const panelWidth = document.querySelector('[data-part="thinking-effort-panel"]').getBoundingClientRect().width;
                const lensPresent = document.querySelector('[data-part="thinking-effort-panel"] .thinking-effort-lens') !== null;
                return JSON.stringify({ count: stops.length, minHeight, trackHeight, panelWidth, lensPresent });
            })()`,
        );

        assert.ok(stopMetrics.count >= 4);
        assert.ok(stopMetrics.minHeight >= 44, `stop minHeight ${stopMetrics.minHeight} < 44`);
        assert.equal(Math.round(stopMetrics.trackHeight), 22);
        assert.ok(stopMetrics.panelWidth <= 390);
        assert.equal(stopMetrics.lensPresent, false, "null default shows no active lens");

        // Keyboard ArrowRight / End / Home / ArrowLeft + Escape collapses inline panel and restores focus to the pill.
        await page.evaluate(
            `document.querySelector('[data-part="thinking-effort-panel"] .thinking-effort-stop[tabindex="0"]').focus()`,
        );
        await page.press("End");
        await until(
            async () =>
                (await page.evaluate(
                    `document.querySelector('[data-part="thinking-effort-panel"] .thinking-effort-stop:last-child')?.getAttribute("aria-checked")`,
                )) === "true",
            "End selects last effort level",
        );
        await page.press("Home");
        await until(
            async () =>
                (await page.evaluate(
                    `document.querySelector('[data-part="thinking-effort-panel"] .thinking-effort-stop:first-child')?.getAttribute("aria-checked")`,
                )) === "true",
            "Home selects first effort level",
        );
        await page.press("ArrowRight");
        await until(
            async () =>
                (await page.evaluate(
                    `document.querySelector('[data-part="thinking-effort-panel"] .thinking-effort-stop:nth-child(2)')?.getAttribute("aria-checked")`,
                )) === "true",
            "ArrowRight steps to second effort level",
        );
        await page.press("Escape");
        await until(
            async () =>
                (await page.evaluate(
                    `document.querySelector(${JSON.stringify(panel)}) === null`,
                )) === "true",
            "Escape collapses inline thinking panel",
        );

        const afterEscape = await ui.inPage<{ botOpen: boolean; focusedIsPill: boolean }>(
            `JSON.stringify({
                botOpen: document.querySelector(".bot-sheet") !== null,
                focusedIsPill: document.activeElement === document.querySelector(${JSON.stringify(pill)}),
            })`,
        );

        assert.equal(afterEscape.botOpen, true);
        assert.equal(afterEscape.focusedIsPill, true);

        // Re-open, test distinct Use default reset, then pick high and Save.
        await page.click({ selector: pill });
        assert.ok(await page.waitFor({ selector: `${panel} .bot-thinking-reset-btn` }));
        await page.click({ selector: `${panel} .bot-thinking-reset-btn` });
        await until(
            async () =>
                (await page.evaluate(
                    `document.querySelector(${JSON.stringify(pill)})?.getAttribute("data-level")`,
                )) === "default",
            "Use default reset returns pill to default state",
        );

        await page.click({ selector: `${panel} button[aria-label="high"]` });

        const activePill = await ui.inPage<{
            text: string;
            level: string | null;
            isActive: boolean;
            lensPresent: boolean;
        }>(
            `(() => {
                const el = document.querySelector(${JSON.stringify(pill)});
                return JSON.stringify({
                    text: el.textContent.replace(/\\s+/g, " ").trim(),
                    level: el.getAttribute("data-level"),
                    isActive: el.classList.contains("is-active"),
                    lensPresent: document.querySelector('[data-part="thinking-effort-panel"] .thinking-effort-lens') !== null,
                });
            })()`,
        );

        assert.match(activePill.text, /Thinking.*High/);
        assert.equal(activePill.level, "high");
        assert.equal(activePill.isActive, true);
        assert.equal(activePill.lensPresent, true);

        assert.ok(await page.waitFor({ selector: ".bot-sheet-footer button.primary:enabled" }));
        await page.click({ selector: ".bot-sheet-footer button.primary" });
        await waitClosed(
            page,
            ".bot-sheet",
            `bot-sheet closed (footer=${await page.evaluate(`document.querySelector(".bot-sheet-footer")?.textContent ?? ""`)})`,
        );
        const fm = agentFrontmatter(readFileSync(file, "utf8")).frontmatter;

        assert.equal((fm.nadi as { thinking?: string } | undefined)?.thinking, "high");
    },
);

test(
    "Effort Pill: desktop inline panel, Violet + Flexoki Light themes, Reduced Motion, and unsupported reset",
    real,
    async () => {
        const { app, page } = ui;
        const agents = join(home, ".agents", "agents");
        const file = join(agents, "thinking-unsupported-bot.md");

        mkdirSync(agents, { recursive: true });
        writeFileSync(
            file,
            [
                "---",
                "name: Unsupported Thinking Bot",
                `nadiFolder: ${work}`,
                "nadi:",
                "  model: faux/faux-1",
                "  thinking: high",
                "---",
                "Unsupported thinking test prompt.",
                "",
            ].join("\n"),
        );

        await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
        const me = owner(app);
        const created = await app.bots.create(
            me,
            { name: "Unsupported Thinking Bot", kind: "host", folder: work },
            file,
        );

        await page.navigate(`${ui.base}/s/${Number(created.id)}`);
        await openBotSheetOnceListed(page, Number(created.id));
        await waitForLayer(page, ".bot-sheet");

        // Unsupported model state shows clear warning cue and 1-tap reset inline.
        const pill = '[data-part="thinking-pill"]';
        const panel = '[data-part="thinking-effort-panel"]';

        assert.ok(await page.waitFor({ selector: `${pill}.is-unsupported` }));
        assert.match(
            await page.evaluate(`document.querySelector(${JSON.stringify(pill)}).textContent`),
            /Unsupported/,
        );

        await page.click({ selector: pill });
        assert.ok(await page.waitFor({ selector: panel }));
        assert.ok(await page.waitFor({ text: "This model has no configurable thinking levels." }));
        assert.ok(await page.waitFor({ text: "is not supported by this model." }));

        // 1-tap Use default reset clears unsupported level cleanly.
        await page.click({ selector: `${panel} .bot-thinking-reset-btn` });
        await until(
            async () =>
                (await page.evaluate(
                    `document.querySelector(${JSON.stringify(pill)})?.getAttribute("data-level")`,
                )) === "default",
            "1-tap Use default reset clears unsupported level to default",
        );

        // Change model link opens Model picker SubSheet cleanly.
        await page.click({ selector: `${panel} .bot-thinking-model-link` });
        await waitForLayer(page, ".bot-model-subsheet");
        await page.evaluate(`
            [...document.querySelectorAll('.bot-model-subsheet [role="option"]')]
                .find((el) => el.textContent.includes('faux/faux-2'))
                .click();
        `);
        await waitClosed(page, ".bot-model-subsheet");

        // Pick high on faux/faux-2 and verify Violet, Flexoki Light, and Reduced Motion.
        await page.click({ selector: pill });
        assert.ok(await page.waitFor({ selector: `${panel} button[aria-label="high"]` }));
        await page.click({ selector: `${panel} button[aria-label="high"]` });

        assert.ok(await page.waitFor({ selector: `${pill}.is-active` }));
        await page.evaluate(`
            const { setPrefs } = await import("/appearance/theme.js");
            setPrefs({ theme: "violet", motion: "auto", specialAnimations: true });
        `);
        const violetState = await ui.inPage<{
            mode: string;
            colors: string;
            anim: string;
            bg: string;
        }>(`(() => {
            const root = document.documentElement;
            const galaxy = document.querySelector(".bot-thinking-pill-galaxy");
            return JSON.stringify({
                mode: root.dataset.mode,
                colors: root.dataset.colors,
                anim: getComputedStyle(galaxy).animationName,
                bg: getComputedStyle(galaxy).backgroundImage,
            });
        })()`);

        assert.equal(violetState.mode, "dark");
        assert.equal(violetState.colors, "violet");
        assert.notEqual(violetState.bg, "none");

        await page.evaluate(`
            const { setPrefs } = await import("/appearance/theme.js");
            setPrefs({ theme: "flexoki-light", specialAnimations: false });
        `);
        const flexokiReduced = await ui.inPage<{
            mode: string;
            colors: string;
            specialMotion: string;
            anim: string;
            fillAnim: string;
            bg: string;
        }>(`(() => {
            const root = document.documentElement;
            const galaxy = document.querySelector(".bot-thinking-pill-galaxy");
            const fill = document.querySelector(".thinking-effort-fill");
            return JSON.stringify({
                mode: root.dataset.mode,
                colors: root.dataset.colors,
                specialMotion: root.dataset.specialMotion,
                anim: getComputedStyle(galaxy).animationName,
                fillAnim: getComputedStyle(fill).animationName,
                bg: getComputedStyle(galaxy).backgroundImage,
            });
        })()`);

        assert.equal(flexokiReduced.mode, "light");
        assert.equal(flexokiReduced.colors, "flexoki-light");
        assert.equal(flexokiReduced.specialMotion, "off");
        assert.equal(flexokiReduced.anim, "none");
        assert.equal(flexokiReduced.fillAnim, "none");
        assert.notEqual(flexokiReduced.bg, "none");

        await setMotion(page, false);
        const motionReduced = await ui.inPage<{ motion: string; anim: string; fillAnim: string }>(
            `(() => {
            const root = document.documentElement;
            const galaxy = document.querySelector(".bot-thinking-pill-galaxy");
            const fill = document.querySelector(".thinking-effort-fill");
            return JSON.stringify({
                motion: root.dataset.motion,
                anim: getComputedStyle(galaxy).animationName,
                fillAnim: getComputedStyle(fill).animationName,
            });
        })()`,
        );

        assert.equal(motionReduced.motion, "reduced");
        assert.equal(motionReduced.anim, "none");
        assert.equal(motionReduced.fillAnim, "none");
    },
);
