// Focused DOM & behavior tests for ThinkingEffort (`web/models/thinking-effort.js`) and shared model-picker helpers.
import { newSession, owner, scriptedModel } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { before, test } from "node:test";

const model = scriptedModel(() => {
    throw new Error("thinking-effort test must not call a model");
});

Object.assign(model.getModel("faux-2")!, { reasoning: true });

const ui = uiFixture({ model, motion: true });

before(async () => {
    await ui.ready;
});

test(
    "ThinkingEffort: folded toggle, max level, null default preservation, keyboard nav, and reduced-motion rAF cleanup",
    real,
    async () => {
        const { page } = ui;

        await page.navigate(`${ui.base}/`);
        assert.ok(await page.waitFor({ selector: "body" }));

        const result = await ui.inPage<{
            labels: Record<string, string>;
            shorts: Record<string, string>;
            tones: Record<string, { tone: string; primaryVar: string; intensity: number }>;
            foldedInitially: boolean;
            unfoldedHasMax: boolean;
            nullPreserved: boolean;
            pickedMax: string | null;
            resetToNull: boolean;
            kbEnd: string | null;
            kbHome: string | null;
            kbRight: string | null;
            kbLeft: string | null;
            escapeFolded: boolean;
            escapeFocusedPill: boolean;
            rafsScheduledWithMotion: number;
            rafsAtRestWhileOpen: number;
            rectCallsDuringRaf: number;
            fillAnim: string;
            fillTransition: string;
            lensRailTransition: string;
            rafsRemainingAfterCollapse: number;
            rafsScheduledReducedMotion: number;
            pickerHelpersOk: boolean;
        }>(`return await (async () => {
            const { render } = await import("preact");
            const { html } = await import("/shell/ui.js");
            const te = await import("/models/thinking-effort.js");
            const mp = await import("/models/model-picker.js");
            const { setPrefs } = await import("/appearance/theme.js");

            const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
            const labels = Object.fromEntries(
                [null, ...levels].map((lv) => [String(lv), te.thinkingDisplayLabel(lv)]),
            );
            const shorts = Object.fromEntries(
                levels.map((lv) => [lv, te.thinkingShortLabel(lv)]),
            );
            const tones = Object.fromEntries(
                [null, ...levels].map((lv, i) => [
                    String(lv),
                    te.effortColorTokens(lv, i - 1, levels.length),
                ]),
            );

            // Track ThinkingEffort VFX rAF ids to prove zero leaked animation loops on collapse/unmount and zero loops in reduced motion.
            const origRaf = window.requestAnimationFrame.bind(window);
            const origCancel = window.cancelAnimationFrame.bind(window);
            const activeRafs = new Set();
            let rafCount = 0;
            let inEffortVfxFrame = false;
            let rectCallsDuringRaf = 0;
            const origGetRect = Element.prototype.getBoundingClientRect;

            Element.prototype.getBoundingClientRect = function () {
                if (inEffortVfxFrame) {
                    rectCallsDuringRaf++;
                }

                return origGetRect.call(this);
            };

            window.requestAnimationFrame = (cb) => {
                const isEffortVfx = cb?.name === "effortVfxFrame";

                if (isEffortVfx) {
                    rafCount++;
                }

                const id = origRaf((ts) => {
                    activeRafs.delete(id);

                    if (isEffortVfx) {
                        inEffortVfxFrame = true;
                    }

                    try {
                        cb(ts);
                    } finally {
                        inEffortVfxFrame = false;
                    }
                });

                if (isEffortVfx) {
                    activeRafs.add(id);
                }

                return id;
            };
            window.cancelAnimationFrame = (id) => {
                activeRafs.delete(id);
                origCancel(id);
            };

            const host = document.createElement("div");
            document.body.appendChild(host);
            let current = null;

            const mount = () => {
                render(
                    html\`<\${te.ThinkingEffort}
                        levels=\${levels}
                        value=\${current}
                        allowDefault=\${true}
                        onChange=\${(next) => {
                            current = next;
                            mount();
                        }}
                        onReset=\${() => {
                            current = null;
                            mount();
                        }}
                    />\`,
                    host,
                );
            };

            const flush = () => new Promise((resolve) => setTimeout(resolve, 16));

            try {
                setPrefs({ theme: "violet", motion: "auto", specialAnimations: true });
                mount();
                await flush();

                const pill = () => host.querySelector('[data-part="thinking-pill"]');
                const panel = () => host.querySelector('[data-part="thinking-effort-panel"]');
                const foldedInitially =
                    panel() === null &&
                    pill().getAttribute("aria-expanded") === "false" &&
                    pill().getAttribute("data-level") === "default";

                // Unfold inline.
                pill().click();
                await flush();
                const unfoldedHasMax =
                    panel() !== null &&
                    host.querySelector('button[data-level="max"]') !== null &&
                    host.querySelector('button[data-level="max"]').textContent.trim() === "max";

                // null must never masquerade as "off".
                const nullPreserved =
                    current === null &&
                    host.querySelector('button[data-level="off"]').getAttribute("aria-checked") ===
                        "false" &&
                    host.querySelector(".thinking-effort-lens") === null;

                // Pick max, verify starburst rAF runs without per-frame getBoundingClientRect, then settles to 0 rAFs at rest while still open.
                rafCount = 0;
                rectCallsDuringRaf = 0;
                host.querySelector('button[data-level="max"]').click();
                await new Promise((r) => setTimeout(r, 50));
                const pickedMax = current;
                const rafsScheduledWithMotion = rafCount;
                const fillStyle = getComputedStyle(host.querySelector(".thinking-effort-fill"));
                const lensRailStyle = getComputedStyle(
                    host.querySelector(".thinking-effort-lens-rail"),
                );
                const fillAnim = fillStyle.animationName;
                const fillTransition = fillStyle.transitionProperty;
                const lensRailTransition = lensRailStyle.transitionProperty;

                for (let wait = 0; wait < 40 && activeRafs.size > 0; wait++) {
                    await new Promise((r) => setTimeout(r, 50));
                }

                const rafsAtRestWhileOpen = activeRafs.size;

                host.querySelector(".bot-thinking-reset-btn").click();
                await flush();
                const resetToNull = current === null;

                // Keyboard nav: End -> max, Home -> off, ArrowRight -> minimal, ArrowLeft -> off.
                const group = host.querySelector('[role="radiogroup"]');
                const fireKey = (el, key) =>
                    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

                host.querySelector('button[data-level="off"]').focus();
                fireKey(group, "End");
                await flush();
                const kbEnd = current;
                fireKey(group, "Home");
                await flush();
                const kbHome = current;
                fireKey(group, "ArrowRight");
                await flush();
                const kbRight = current;
                fireKey(group, "ArrowLeft");
                await flush();
                const kbLeft = current;

                // Switch to high so idle orbit is running, then collapse with Escape and verify zero leaked rAFs.
                host.querySelector('button[data-level="high"]').click();
                await new Promise((r) => setTimeout(r, 40));
                host.querySelector('button[data-level="high"]').focus();
                fireKey(host.querySelector('button[data-level="high"]'), "Escape");
                await new Promise((r) => setTimeout(r, 40));
                const escapeFolded = panel() === null;
                const escapeFocusedPill = document.activeElement === pill();
                const rafsRemainingAfterCollapse = activeRafs.size;

                // Reduced motion must block VFX rAF completely.
                setPrefs({ motion: "reduced" });
                pill().click();
                await new Promise((r) => setTimeout(r, 40));
                rafCount = 0;
                host.querySelector('button[data-level="max"]').click();
                await new Promise((r) => setTimeout(r, 50));
                const rafsScheduledReducedMotion = rafCount;

                // Shared model-picker helpers sanity check.
                const sampleModels = [
                    { provider: "a", id: "m1", name: "Alpha", scoped: true },
                    { provider: "b", id: "m2", name: "Beta Max", scoped: false },
                    { provider: "b", id: "m3", name: "Beta Mini", scoped: true },
                ];
                const scope = mp.modelScopeInfo(sampleModels, "b/m2");
                const sorted = mp.sortModels(sampleModels, "b/m2", "b");
                const pickerHelpersOk =
                    mp.modelKey({ provider: "a", modelId: "m1" }) === "a/m1" &&
                    mp.matchesModel(sampleModels[1], "beta max") === true &&
                    mp.matchesModel(sampleModels[1], "alpha") === false &&
                    scope.scopeName === "scoped" &&
                    scope.scopedModels.some((m) => m.id === "m2") &&
                    sorted[0].id === "m2" &&
                    sorted[1].provider === "b";

                return JSON.stringify({
                    labels,
                    shorts,
                    tones,
                    foldedInitially,
                    unfoldedHasMax,
                    nullPreserved,
                    pickedMax,
                    resetToNull,
                    kbEnd,
                    kbHome,
                    kbRight,
                    kbLeft,
                    escapeFolded,
                    escapeFocusedPill,
                    rafsScheduledWithMotion,
                    rafsAtRestWhileOpen,
                    rectCallsDuringRaf,
                    fillAnim,
                    fillTransition,
                    lensRailTransition,
                    rafsRemainingAfterCollapse,
                    rafsScheduledReducedMotion,
                    pickerHelpersOk,
                });
            } finally {
                render(null, host);
                host.remove();
                Element.prototype.getBoundingClientRect = origGetRect;
                window.requestAnimationFrame = origRaf;
                window.cancelAnimationFrame = origCancel;
                setPrefs({ motion: "auto", specialAnimations: true });
            }
        })()`);

        assert.equal(result.labels.null, "Default");
        assert.equal(result.labels.xhigh, "XHigh");
        assert.equal(result.labels.max, "Max");
        assert.equal(result.shorts.minimal, "min");
        assert.equal(result.shorts.medium, "med");
        assert.equal(result.shorts.max, "max");
        assert.equal(result.tones.medium?.primaryVar, "--accent");
        assert.equal(result.tones.high?.primaryVar, "--o-orange");
        assert.equal(result.tones.xhigh?.primaryVar, "--o-magenta");
        assert.equal(result.tones.max?.primaryVar, "--o-red");
        assert.equal(result.tones.max?.intensity, 1);

        assert.equal(result.foldedInitially, true);
        assert.equal(result.unfoldedHasMax, true);
        assert.equal(result.nullPreserved, true);
        assert.equal(result.pickedMax, "max");
        assert.equal(result.resetToNull, true);

        assert.equal(result.kbEnd, "max");
        assert.equal(result.kbHome, "off");
        assert.equal(result.kbRight, "minimal");
        assert.equal(result.kbLeft, "off");
        assert.equal(result.escapeFolded, true);
        assert.equal(result.escapeFocusedPill, true);

        assert.ok(result.rafsScheduledWithMotion > 0, "starburst animates with full motion");
        assert.equal(result.rafsAtRestWhileOpen, 0, "rAF stops completely at rest while open");
        assert.equal(result.rectCallsDuringRaf, 0, "no getBoundingClientRect calls inside rAF");
        assert.equal(result.fillAnim, "none", "no infinite halftone shimmer animation");
        assert.match(result.fillTransition, /clip-path/);
        assert.match(result.lensRailTransition, /transform/);
        assert.equal(result.rafsRemainingAfterCollapse, 0, "zero leaked rAFs after collapse");
        assert.equal(result.rafsScheduledReducedMotion, 0, "zero VFX rAFs under reduced motion");
        assert.equal(result.pickerHelpersOk, true);
    },
);

test(
    "ModelPicker popover uses folded-by-default ThinkingEffort pill and updates session thinking level",
    real,
    async () => {
        const { app, page } = ui;
        const me = owner(app);
        const sessionId = await newSession(app);

        await app.commands.configure(sessionId, me, {
            model: { provider: "faux", modelId: "faux-2" },
            thinkingLevel: "off",
        });

        await page.navigate(`${ui.base}/s/${Number(sessionId)}`);
        assert.ok(await page.waitFor({ selector: ".model-chip" }));
        await page.click({ selector: ".model-chip" });
        assert.ok(await page.waitFor({ selector: ".model-menu" }));
        await page.evaluate(`
            const el = document.querySelector(".model-menu");
            await Promise.all(el.getAnimations()
                .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
                .map((animation) => animation.finished.catch(() => {})));
        `);

        const initial = await ui.inPage<{
            hasPill: boolean;
            panelClosed: boolean;
            hasLegacySegmented: boolean;
        }>(`JSON.stringify({
            hasPill: document.querySelector('.model-menu [data-part="thinking-pill"]') !== null,
            panelClosed: document.querySelector('.model-menu [data-part="thinking-effort-panel"]') === null,
            hasLegacySegmented: document.querySelector('.model-menu .segmented.model-levels') !== null,
        })`);

        assert.equal(initial.hasPill, true);
        assert.equal(initial.panelClosed, true);
        assert.equal(initial.hasLegacySegmented, false);

        await page.click({ selector: '.model-menu [data-part="thinking-pill"]' });
        assert.ok(
            await page.waitFor({ selector: '.model-menu [data-part="thinking-effort-panel"]' }),
        );
        await checkPendingThinking(`/api/c/${sessionId}/configure`);
        assert.equal((await app.agentState(sessionId))?.thinkingLevel, "high");
    },
);

test(
    "Default model picker keeps a pending choice and restores the last saved level on refusal",
    real,
    async () => {
        const { app, page } = ui;

        await app.setDefaultModel(owner(app), {
            provider: "faux",
            modelId: "faux-2",
            thinkingLevel: "off",
        });
        await page.navigate(`${ui.base}/`);
        await page.evaluate(`(await import('/sessions/stream/store.js')).openSheet({
        type: 'model', id: 'default', forDefault: true,
    })`);
        assert.ok(await page.waitFor({ selector: '.model-menu [data-part="thinking-pill"]' }));
        await page.click({ selector: '.model-menu [data-part="thinking-pill"]' });
        await checkPendingThinking("/api/settings");
        assert.equal(app.config.defaultModel?.thinkingLevel, "high");
    },
);

async function checkPendingThinking(path: string) {
    const { page, inPage } = ui;
    const pending = await inPage(`
        const realFetch = window.fetch;
        const release = Promise.withResolvers();
        const refuse = Promise.withResolvers();
        const second = Promise.withResolvers();
        const sent = [];
        window.fetch = async (url, init) => {
            if (url !== ${JSON.stringify(path)} || init?.method !== 'POST') {
                return realFetch(url, init);
            }
            const change = JSON.parse(init.body);
            sent.push(change.thinkingLevel ?? change.defaultModel.thinkingLevel);
            if (sent.length === 1) {
                await release.promise;
                return realFetch(url, init);
            }
            second.resolve();
            await refuse.promise;
            return Response.json({ error: 'Thinking level refused' }, { status: 409 });
        };
        const stops = '.model-menu .thinking-effort-stop';
        const pick = (level) => document.querySelector(stops + '[data-level="' + level + '"]').click();
        const visible = () => document.querySelector(stops + '[aria-checked="true"]').dataset.level;
        const draw = () => new Promise(requestAnimationFrame);
        try {
            pick('high');
            await draw();
            const first = visible();
            pick('medium');
            await draw();
            const latest = visible(), sentBeforeRelease = [...sent];
            release.resolve();
            await second.promise;
            await draw();
            return JSON.stringify({ first, latest, sentBeforeRelease, whileWaiting: visible() });
        } finally {
            window.fetch = realFetch;
            release.resolve();
            refuse.resolve();
        }
    `);

    assert.deepEqual(pending, {
        first: "high",
        latest: "medium",
        sentBeforeRelease: ["high"],
        whileWaiting: "medium",
    });
    assert.ok(await page.waitFor({ text: "Thinking level refused" }));
    assert.ok(
        await page.waitFor({
            selector: '.model-menu .thinking-effort-stop[data-level="high"][aria-checked="true"]',
        }),
    );
}

test("ThinkingEffort track previews a drag and only commits on release", real, async () => {
    const result = await ui.inPage(`
        const { render } = await import('preact');
        const { html } = await import('/shell/ui.js');
        const { ThinkingEffortTrack } = await import('/models/thinking-effort.js');
        const host = document.body.appendChild(document.createElement('div'));
        const changes = [];
        try {
            render(html\`<\${ThinkingEffortTrack} levels=\${['off', 'low', 'medium', 'high']}
                value="off" vfx=\${false} onChange=\${(level) => changes.push(level)} />\`, host);
            const shell = host.querySelector('.thinking-effort-shell');
            // Synthetic events do not register an active pointer with the browser.
            shell.setPointerCapture = () => {};
            const { left, width } = host.querySelector('.thinking-effort-track').getBoundingClientRect();
            const fire = (type, index, target = shell) => target.dispatchEvent(new PointerEvent(type, {
                pointerId: 1, isPrimary: true, clientX: left + width * (index + 0.5) / 4, bubbles: true,
            }));
            const selected = () => host.querySelector('[aria-checked="true"]').dataset.level;
            const previews = [];
            fire('pointerdown', 0);
            for (const index of [1, 2, 3]) {
                fire('pointermove', index);
                await Promise.resolve();
                previews.push([selected(), changes.length]);
                if (index === 1) {
                    fire('lostpointercapture', 1, host.querySelector('button[data-level="off"]'));
                }
            }
            fire('pointerup', 3);
            await Promise.resolve();
            const afterRelease = [...changes];
            const cancelled = [];
            for (const event of ['pointercancel', 'lostpointercapture']) {
                fire('pointerdown', 0);
                fire('pointermove', 2);
                fire(event, 2);
                fire('pointerup', 2);
                await Promise.resolve();
                cancelled.push([selected(), changes.length]);
            }
            fire('pointerdown', 0);
            fire('pointermove', 3);
            fire('pointerup', 0);
            return JSON.stringify({ previews, afterRelease, cancelled, changes });
        } finally {
            render(null, host);
            host.remove();
        }
    `);

    assert.deepEqual(result, {
        previews: [
            ["low", 0],
            ["medium", 0],
            ["high", 0],
        ],
        afterRelease: ["high"],
        cancelled: [
            ["off", 1],
            ["off", 1],
        ],
        changes: ["high"],
    });
});
