import { context, newSession, owner, scriptedModel, until, work } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { startProfileSession } from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import { SessionsDoc } from "../../../src/server/storage/docs.ts";

const model = scriptedModel((request) => {
    const text = JSON.stringify(request);

    if (text.includes("Planner")) {
        return fauxAssistantMessage([fauxText("## Plan\n\n- **Step one**\n- Run `npm test`\n")]);
    }

    return fauxAssistantMessage([fauxText("Acknowledged.")]);
});

Object.assign(model.getModel("faux-2")!, { reasoning: true });

const ui = uiFixture({ model, open: { mainBot: true } });

before(async () => {
    await ui.ready;
});

after(async () => {
    await ui.app?.close().catch(() => {});
});

test(
    "Bot-first Topbar, group @mention autocomplete and hints, a kept draft, Markdown, and per-bot Models SubSheet",
    real,
    async () => {
        const { app, page, base, inPage } = ui;
        const me = owner(app);
        const mainBotSession = app.bots.list().find(({ bot }) => bot.main)!.conversationId;
        const standalone = await newSession(app);

        const planner = await app.bots.create(me, {
            name: "Planner",
            kind: "host",
            folder: work,
        });
        const reviewer = await app.bots.create(me, {
            name: "Reviewer",
            kind: "host",
            folder: work,
        });
        const namedChat = await startProfileSession(app, me, planner.id, "chat-ui-named");

        await app.harness.commit(async (tx) => {
            const { items } = await tx.doc(SessionsDoc);

            items[String(namedChat.id)]!.title = "Revisión";
            items[String(standalone)]!.title = "Standalone note";
        }, context);

        const group = await app.groups.create(me, {
            name: "Launch room",
            members: [planner.bot.id, reviewer.bot.id],
        });

        // 1. Bot-first Topbar hierarchy across distinct bot chat, same-name Om chat, and standalone chat.
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${Number(namedChat.id)}`);
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector('[data-part="topbar-title"]')?.textContent ?? "")`,
                )) === "Planner",
            "bot name in topbar-title",
        );
        const subWithSession = await inPage<string>(
            `return JSON.stringify(document.querySelector('[data-part="topbar-sub"]')?.textContent ?? "")`,
        );

        assert.match(subWithSession, /Revisión/);

        // Om primary chat ("Om"): omit duplicate "Om" from topbar-sub.
        await page.navigate(`${base}/s/${Number(mainBotSession)}`);
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector('[data-part="topbar-title"]')?.textContent ?? "")`,
                )) === "Om",
            "Om primary topbar-title",
        );
        const omPrimarySub = await inPage<string>(
            `return JSON.stringify(document.querySelector('[data-part="topbar-sub"]')?.textContent ?? "")`,
        );

        assert.equal(omPrimarySub.includes("Om"), false);

        // Standalone non-bot session stays title-first.
        await page.navigate(`${base}/s/${Number(standalone)}`);
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector('[data-part="topbar-title"]')?.textContent ?? "")`,
                )) === "Standalone note",
            "standalone title-first topbar",
        );

        // 2. Mobile 390px: Group @mention autocomplete, blocking, Markdown, and Models SubSheet.
        await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
        await page.navigate(`${base}/`);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.home-list [role="tab"][aria-label="Bots"]') !== null)`,
                )) === true,
            "Bots tab on mobile",
        );
        await page.click({ selector: '.home-list [role="tab"][aria-label="Bots"]' });
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.home-list [data-part="sidebar-group-row"]') !== null)`,
                )) === true,
            "group row listed in unified sidebar",
        );
        await page.evaluate(
            `document.querySelector('.home-list [data-part="sidebar-group-row"]').click()`,
        );
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-compose textarea') !== null)`,
                )) === true,
            "group multiline textarea rendered",
        );

        // Owner rules: NO "Encolar ronda" / "Queue round" and NO "Responde:" / "Replies:" pill.
        const composerHtml = await inPage<string>(
            `return JSON.stringify(document.querySelector('.group-compose')?.textContent ?? "")`,
        );

        assert.equal(/Encolar ronda|Queue round|Responde:|Replies:/i.test(composerHtml), false);

        // Touch targets & no horizontal overflow at 390px.
        const overflow = await inPage<boolean>(
            `return JSON.stringify(document.documentElement.scrollWidth > 390)`,
        );

        assert.equal(overflow, false);

        // Typing `@Pl` opens autocomplete; hand-typed @text is plain, so no alert and Send stays enabled.
        await page.evaluate(`document.querySelector(".group-compose textarea").focus()`);
        await page.type(undefined, "@Pl");
        await until(
            async () =>
                (await inPage<number>(
                    `return JSON.stringify(document.querySelectorAll('.group-mentions [role="option"]').length)`,
                )) === 1,
            "filtered mention option shown for @Pl",
        );
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector('.group-compose [role="alert"]') === null)`,
            ),
            true,
        );
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector('.group-compose .send-button')?.disabled === false)`,
            ),
            true,
        );
        await page.evaluate(`
            const box = document.querySelector('.group-compose textarea');
            box.value = '';
            box.dispatchEvent(new Event('input', { bubbles: true }));
        `);

        // Open @mention autocomplete, move with ArrowDown, select with Enter (must NOT send!), test Escape.
        await page.evaluate(`document.querySelector(".group-compose textarea").focus()`);
        await page.type(undefined, "@");
        await until(
            async () =>
                (await inPage<number>(
                    `return JSON.stringify(document.querySelectorAll('.group-mentions [role="option"]').length)`,
                )) === 2,
            "two mention options shown",
        );
        const rowMinHeight = await inPage<number>(
            `return JSON.stringify(Math.min(...[...document.querySelectorAll('.group-mentions [role="option"]')].map((el) => el.getBoundingClientRect().height)))`,
        );

        assert.ok(rowMinHeight >= 44, `mention row height ${rowMinHeight} < 44`);

        await page.press("ArrowDown");
        await until(
            async () =>
                (
                    await inPage<string>(
                        `return JSON.stringify(document.querySelector('.group-mentions [role="option"][aria-selected="true"]')?.textContent ?? "")`,
                    )
                ).includes("Reviewer"),
            "ArrowDown selects Reviewer",
        );
        await page.press("ArrowUp");
        await until(
            async () =>
                (
                    await inPage<string>(
                        `return JSON.stringify(document.querySelector('.group-mentions [role="option"][aria-selected="true"]')?.textContent ?? "")`,
                    )
                ).includes("Planner"),
            "ArrowUp returns to Planner",
        );
        await page.press("Enter");
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector('.group-compose textarea')?.value ?? "")`,
                )) === "@Planner ",
            "Enter inserted @Planner without sending",
        );
        assert.equal(
            await inPage<number>(
                `return JSON.stringify(document.querySelectorAll('.group-message').length)`,
            ),
            0,
        );

        // Escape dismisses popup without modifying text.
        await page.type(undefined, "check @", { append: true });
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-mentions') !== null)`,
                )) === true,
            "mention popup reopened",
        );
        await page.press("Escape");
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-mentions') === null)`,
                )) === true,
            "Escape closed mention popup",
        );

        // A hand-typed @Unknown is plain text: no alert, no hint, and Send stays enabled.
        await page.type(undefined, "Unknown", { append: true });
        await until(
            async () =>
                (
                    await inPage<string>(
                        `return JSON.stringify(document.querySelector('.group-compose textarea')?.value ?? "")`,
                    )
                ).endsWith("@Unknown"),
            "plain @Unknown typed",
        );
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector('.group-compose [role="alert"]') === null && document.querySelector('.group-inline-hint') === null && document.querySelector('.group-compose .send-button')?.disabled === false)`,
            ),
            true,
        );

        // A hand-typed close name (the pick above is gone with its words) hints, without blocking.
        await page.evaluate(`
            const box = document.querySelector('.group-compose textarea');
            box.value = '@plan ask it';
            box.dispatchEvent(new Event('input', { bubbles: true }));
        `);
        await until(
            async () =>
                /Did you mean @Planner\? Sending to everyone/.test(
                    await inPage<string>(
                        `return JSON.stringify(document.querySelector('.group-inline-hint')?.textContent ?? "")`,
                    ),
                ),
            "a hand-typed close name hints",
        );
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.documentElement.scrollWidth > 390)`,
            ),
            false,
            "the hint fits at 390 px",
        );
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector('.group-compose .send-button')?.disabled === false)`,
            ),
            true,
        );

        // Replace with valid @Planner mention and send; verify Markdown renders cleanly.
        await page.evaluate(`
            const box = document.querySelector('.group-compose textarea');
            box.value = '@Planner share the plan';
            box.dispatchEvent(new Event('input', { bubbles: true }));
        `);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-compose .send-button')?.disabled === false)`,
                )) === true,
            "send enabled for valid mention",
        );
        await page.evaluate(`document.querySelector(".group-compose .send-button").click()`);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-message.bot .group-md h2') !== null && document.querySelector('.group-message.bot .group-md strong') !== null && document.querySelector('.group-message.bot .group-md code') !== null && document.querySelector('.group-message.mine .group-mention-pill')?.textContent === '@Planner')`,
                )) === true,
            "group bot reply rendered unboxed with Markdown and @mention pill",
        );

        // A lost answer keeps the draft; the identical retry finds the first send, so it posts once.
        await page.evaluate(`
            const real = window.fetch;
            let drop = true;
            window.fetch = async (...args) => {
                const response = await real(...args);

                if (drop && String(args[0]).endsWith('/messages')) {
                    drop = false;
                    await response.text();
                    throw new TypeError('Failed to fetch');
                }

                return response;
            };
            const box = document.querySelector('.group-compose textarea');
            box.value = 'LOST ANSWER once';
            box.dispatchEvent(new Event('input', { bubbles: true }));
        `);

        const sendWhenReady = async (label: string) => {
            await until(
                async () =>
                    (await inPage<boolean>(
                        `return JSON.stringify(document.querySelector('.group-compose .send-button')?.disabled === false)`,
                    )) === true,
                label,
            );
            await page.evaluate(`document.querySelector(".group-compose .send-button").click()`);
        };

        await sendWhenReady("send ready before the lost answer");
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector('.group-compose [role="alert"]')?.textContent ?? "")`,
                )) !== "",
            "the lost answer is reported",
        );
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(document.querySelector('.group-compose textarea')?.value ?? "")`,
            ),
            "LOST ANSWER once",
            "the draft stays after a lost answer",
        );
        await sendWhenReady("send ready for the retry");
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector('.group-compose textarea')?.value ?? "")`,
                )) === "",
            "the confirmed retry clears the draft",
        );
        assert.equal(
            (await app.groups.get(me, group.id)).messages.filter(
                (message) => message.text === "LOST ANSWER once",
            ).length,
            1,
            "the retry posted once",
        );

        // A slow send outlives its composer: leave and reopen the group, write on, and when the send lands only its
        // words leave the newer draft, its request id is retired, and nothing is ready to post it twice.
        const textarea = `return JSON.stringify(document.querySelector('.group-compose textarea')?.value ?? "")`;
        const typeInBox = (value: string) =>
            page.evaluate(`
                const box = document.querySelector('.group-compose textarea');
                box.value = ${JSON.stringify(value)};
                box.dispatchEvent(new Event('input', { bubbles: true }));
            `);
        const requestKey = `pocket.sendRequest.group.${me.id}.${group.id}`;

        await page.evaluate(`
            const slowBase = window.fetch;
            window.releaseSlowSend = null;
            window.fetch = async (...args) => {
                const response = await slowBase(...args);

                if (window.releaseSlowSend === null && String(args[0]).endsWith('/messages')) {
                    await new Promise((resolve) => { window.releaseSlowSend = resolve; });
                }

                return response;
            };
        `);
        await typeInBox("SLOW SEND once");
        await sendWhenReady("send ready for the slow send");
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(window.releaseSlowSend !== null)`,
                )) === true,
            "the slow send is on its way",
        );
        await page.evaluate(
            `document.querySelector('.group-thread-head [aria-label="Back"]').click()`,
        );
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-compose') === null)`,
                )) === true,
            "left the group",
        );
        await page.evaluate(
            `document.querySelector('.home-list [data-part="sidebar-group-row"], .group-row')?.click()`,
        );
        await until(
            async () => (await inPage<string>(textarea)) === "SLOW SEND once",
            "the reopened group shows the draft still on its way",
        );
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector('.group-compose .send-button')?.disabled === true)`,
            ),
            true,
            "Send waits for the send on its way",
        );
        await typeInBox("SLOW SEND once and newer words");
        await page.evaluate(`window.releaseSlowSend()`);
        await until(
            async () => (await inPage<string>(textarea)) === "and newer words",
            "only the words that went leave the newer draft",
        );
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(localStorage.getItem(${JSON.stringify(requestKey)}) ?? "")`,
            ),
            "",
            "the acknowledged request id is retired",
        );
        assert.match(
            await inPage<string>(
                `return JSON.stringify(localStorage.getItem(${JSON.stringify(`pocket.draft.group.${me.id}.${group.id}`)}) ?? "")`,
            ),
            /and newer words/,
        );
        assert.equal(
            (await app.groups.get(me, group.id)).messages.filter(
                (message) => message.text === "SLOW SEND once",
            ).length,
            1,
            "the slow send posted once",
        );
        await typeInBox("");

        // The group's draft is kept under its own owner/group key and survives a reload.
        await page.evaluate(`
            const box = document.querySelector('.group-compose textarea');
            box.value = 'kept for later';
            box.dispatchEvent(new Event('input', { bubbles: true }));
        `);
        await until(
            async () =>
                (
                    await inPage<string>(
                        `return JSON.stringify(localStorage.getItem(${JSON.stringify(`pocket.draft.group.${me.id}.${group.id}`)}) ?? "")`,
                    )
                ).includes("kept for later"),
            "group draft stored per owner and group",
        );

        // 3. Per-bot Models SubSheet via ⋯ overflow menu: change Planner's model to faux/faux-2 + thinking high, verify reload persistence.
        await page.evaluate(`document.querySelector('.group-thread-head .group-more-btn').click()`);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-more-menu') !== null)`,
                )) === true,
            "group options menu opened",
        );
        await page.evaluate(`
            [...document.querySelectorAll('.group-more-menu [role="menuitem"]')]
                .find((btn) => btn.textContent.trim() === 'Models')
                .click();
        `);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[role="dialog"][aria-label="Models"]') !== null)`,
                )) === true,
            "Models SubSheet opened",
        );
        await page.evaluate(
            `document.querySelector('[data-bot-id="${planner.bot.id}"] .model-chip').click()`,
        );
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[role="dialog"][aria-label="Model"]') !== null)`,
                )) === true,
            "Model picker opened",
        );
        await page.evaluate(`
            [...document.querySelectorAll('[role="dialog"][aria-label="Model"] [role="option"]')]
                .find((opt) => opt.textContent.includes('faux-2'))
                .click();
        `);
        await until(
            async () =>
                (
                    await inPage<string>(
                        `return JSON.stringify(document.querySelector('[data-bot-id="${planner.bot.id}"] .model-chip')?.textContent ?? "")`,
                    )
                ).includes("faux-2"),
            "Planner model updated to faux-2",
        );

        await page.evaluate(
            `document.querySelector('[data-bot-id="${planner.bot.id}"] .model-chip').click()`,
        );
        await until(
            async () =>
                (await inPage<boolean>(
                    `const pill = document.querySelector('[role="dialog"][aria-label="Model"] [data-part="thinking-pill"]'); return JSON.stringify(Boolean(pill && !pill.disabled))`,
                )) === true,
            "Planner thinking pill enabled after model save",
        );
        const pillBounds = () =>
            inPage<number[]>(`
            const controls = document.querySelector('[role="dialog"][aria-label="Model"] .model-thinking-foot');
            const pill = controls.querySelector('[data-part="thinking-pill"]').getBoundingClientRect();
            return JSON.stringify([pill.left, pill.width, pill.top - controls.getBoundingClientRect().top].map(Math.round));
        `);
        const before = await pillBounds();

        await page.evaluate(
            `document.querySelector('[role="dialog"][aria-label="Model"] [data-part="thinking-pill"]').click()`,
        );
        assert.ok(
            await page.waitFor({
                selector: '[role="dialog"][aria-label="Model"] [data-part="thinking-effort-panel"]',
            }),
        );
        assert.deepEqual(
            await pillBounds(),
            before,
            "Thinking stays in the same row of the picker controls",
        );

        // Escape with focus on member picker outside ThinkingEffort must close only the ThinkingEffort panel, keeping member picker open.
        await page.evaluate(
            `document.querySelector('[role="dialog"][aria-label="Model"]').focus()`,
        );
        await page.press("Escape");
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[role="dialog"][aria-label="Model"] [data-part="thinking-effort-panel"]') === null)`,
                )) === true,
            "Escape folded ThinkingEffort panel when focus was on member picker backdrop",
        );
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector('[role="dialog"][aria-label="Model"]') !== null)`,
            ),
            true,
            "member picker stays open after Escape folds ThinkingEffort",
        );

        // Re-open and pick high.
        await page.evaluate(
            `document.querySelector('[role="dialog"][aria-label="Model"] [data-part="thinking-pill"]').click()`,
        );
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('[role="dialog"][aria-label="Model"] [data-part="thinking-effort-panel"]') !== null)`,
                )) === true,
            "Thinking effort lens re-unfolded",
        );
        await checkThinkingSaves(group.id, planner.bot.id);
        await page.press("Escape");
        await page.press("Escape");
        await until(
            () =>
                inPage<boolean>(
                    `return JSON.stringify(document.activeElement?.matches('[data-bot-id="${planner.bot.id}"] .model-chip') === true)`,
                ),
            "closing the member picker restores chip focus",
        );

        await page.navigate(`${base}/`);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.home-list [role="tab"][aria-label="Bots"]') !== null)`,
                )) === true,
            "Bots tab after reload",
        );
        await page.click({ selector: '.home-list [role="tab"][aria-label="Bots"]' });
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.home-list [data-part="sidebar-group-row"]') !== null)`,
                )) === true,
            "group row after reload",
        );
        await page.evaluate(
            `document.querySelector('.home-list [data-part="sidebar-group-row"]').click()`,
        );
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-thread-head') !== null)`,
                )) === true,
            "group thread reopened after reload",
        );
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector('.group-compose textarea')?.value ?? "")`,
                )) === "kept for later",
            "group draft restored after reload",
        );
        await page.evaluate(`document.querySelector('.group-thread-head .group-more-btn').click()`);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-more-menu') !== null)`,
                )) === true,
            "group options menu reopened after reload",
        );
        await page.evaluate(`
            [...document.querySelectorAll('.group-more-menu [role="menuitem"]')]
                .find((btn) => btn.textContent.trim() === 'Models')
                .click();
        `);
        await until(
            async () =>
                (
                    await inPage<string>(
                        `return JSON.stringify(document.querySelector('[data-bot-id="${planner.bot.id}"] .model-chip')?.textContent ?? "")`,
                    )
                ).includes("faux-2") &&
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector('[data-bot-id="${planner.bot.id}"] .model-level')?.textContent ?? "")`,
                )) === "high",
            "per-bot model and thinking persisted after reload",
        );
    },
);

async function checkThinkingSaves(groupId: string, botId: string) {
    const { app, inPage } = ui;
    const dialog = '[role="dialog"][aria-label="Model"]';
    const path = `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(botId)}/model`;
    const pending = await inPage(`
        const row = document.querySelector(${JSON.stringify(dialog)});
        const fetchReal = window.fetch;
        const release = Promise.withResolvers();
        const sent = [];
        window.fetch = async (url, init) => {
            if (url === ${JSON.stringify(path)} && init.method === 'PUT') {
                sent.push(JSON.parse(init.body).thinkingLevel);
                if (sent.length === 1) await release.promise;
            }
            return fetchReal(url, init);
        };
        const pick = (level) => row.querySelector('button[data-level="' + level + '"]').click();
        const frame = () => new Promise(requestAnimationFrame);
        const state = () => [
            row.querySelector('[data-part="thinking-pill"]').dataset.level,
            getComputedStyle(row).opacity,
            row.querySelector('[data-part="thinking-pill"]').disabled,
        ];
        try {
            pick('low');
            await frame();
            const first = state();
            pick('high');
            await frame();
            return JSON.stringify({ first, latest: state(), sent });
        } finally {
            window.fetch = fetchReal;
            release.resolve();
        }
    `);

    assert.deepEqual(pending, {
        first: ["low", "1", false],
        latest: ["high", "1", false],
        sent: ["low"],
    });
    const saved = () => app.groups.get(owner(app), groupId);

    await until(
        async () => (await saved()).memberModels[botId]?.thinkingLevel === "high",
        "latest thinking level persisted",
    );
    assert.deepEqual((await saved()).memberModels[botId], {
        model: { provider: "faux", modelId: "faux-2" },
        thinkingLevel: "high",
        speed: "normal",
        effectiveSpeed: "normal",
        fastSupported: false,
    });

    const rolledBack = await inPage(`
        const row = document.querySelector(${JSON.stringify(dialog)});
        const fetchReal = window.fetch;
        window.fetch = (url, init) => url === ${JSON.stringify(path)} && init.method === 'PUT'
            ? Promise.resolve(Response.json({ error: 'Model save refused' }, { status: 409 }))
            : fetchReal(url, init);
        try {
            row.querySelector('button[data-level="low"]').click();
            // The refusal can land after the next frame on a loaded machine: wait for the alert.
            for (let frame = 0; frame < 200 && !document.querySelector('.notices .notice.error .notice-text'); frame++) {
                await new Promise(requestAnimationFrame);
            }
            return JSON.stringify([
                row.querySelector('[data-part="thinking-pill"]').dataset.level,
                document.querySelector('.notices .notice.error .notice-text')?.textContent,
            ]);
        } finally {
            window.fetch = fetchReal;
        }
    `);

    assert.deepEqual(rolledBack, ["high", "Model save refused"]);
}
