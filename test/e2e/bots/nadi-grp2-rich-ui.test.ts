import {
    context,
    lastText,
    loadTools,
    newSession,
    owner,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import { navigateOk, real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import { ArtifactBodyDoc, ArtifactsDoc } from "../../../src/server/storage/docs.ts";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

const hostTask = `Review this plan. ${"Keep the content visible. ".repeat(30)} Last line.`;

const model = scriptedModel((request) => {
    const messages = (request as { messages: { role: string; content: unknown }[] }).messages;
    const userIndex = messages.findLastIndex((message) => message.role === "user");
    const results = messages
        .slice(userIndex + 1)
        .filter((message) => message.role === "toolResult");

    if (results.length > 0) {
        const text = lastText({ messages: [results.at(-1)!] as never }).text;

        return fauxAssistantMessage([fauxText(`Done: ${text}`)]);
    }

    const prompt = lastText({ messages: [messages[userIndex]!] as never }).text;

    const firstPost = prompt.includes("WORK_AND_ARTIFACT");

    if (firstPost || prompt.includes("VIS_GROUP_PUBLISH")) {
        const artifact = fauxToolCall("artifact", {
            id: "grp2-plan",
            title: "Launch Plan",
            type: "markdown",
            content: firstPost ? "# Launch Plan\n\nReady." : "# Posted update",
        });
        const calls = firstPost
            ? [fauxToolCall("read", { path: "missing-grp2-file.txt" }), artifact]
            : [artifact];

        return fauxAssistantMessage(calls, { stopReason: "toolUse" });
    }

    if (prompt.includes("VIS_GROUP_ARTIFACT_LINKS")) {
        const path = /\/a\/\d+\/grp2-plan/.exec(prompt)?.[0];

        return fauxAssistantMessage(
            `[Posted v3](${path}/3) · [Unposted v2](${path}/2) · [Latest](${path}/latest)`,
        );
    }

    if (prompt.includes("INLINE_IMAGES")) {
        return fauxAssistantMessage([
            fauxText(
                "Local diagram:\n\n![Inline SVG](data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%2260%22%20height%3D%2240%22%3E%3Crect%20width%3D%2260%22%20height%3D%2240%22%20fill%3D%22%236c5ce7%22%2F%3E%3C%2Fsvg%3E)\n\nRemote image:\n\n![Remote tracker](https://evil.example/pixel.png)",
            ),
        ]);
    }

    if (prompt.includes("HOST_CHIP")) {
        return fauxAssistantMessage(
            [fauxToolCall("antigravity", { action: "start", task: hostTask })],
            { stopReason: "toolUse" },
        );
    }

    if (prompt.includes("ASK_CARD")) {
        return fauxAssistantMessage(
            [
                fauxToolCall("ask", {
                    questions: [
                        {
                            header: "Deploy",
                            question: "Which target?",
                            options: [{ label: "Staging" }, { label: "Prod" }],
                        },
                        {
                            header: "Window",
                            question: "When should we ship?",
                            options: [{ label: "Now" }, { label: "Tomorrow" }],
                        },
                    ],
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    if (prompt.includes("SECRET_SAVE")) {
        return fauxAssistantMessage(
            [fauxToolCall("request_secret", { name: "GRP2_API_KEY", title: "API key for group" })],
            { stopReason: "toolUse" },
        );
    }

    if (prompt.includes("SECRET_SKIP")) {
        return fauxAssistantMessage(
            [fauxToolCall("request_secret", { name: "GRP2_SKIP_KEY", title: "Optional token" })],
            { stopReason: "toolUse" },
        );
    }

    return fauxAssistantMessage([fauxText("Acknowledged.")]);
});

const ui = uiFixture({ model, open: { mainBot: true } });

before(async () => {
    await ui.ready;
});

after(async () => {
    await ui.app?.close().catch(() => {});
});

async function sendGroupMessage(text: string) {
    await ui.page.evaluate(`
        const box = document.querySelector('.group-compose textarea');
        box.value = ${JSON.stringify(text)};
        box.dispatchEvent(new Event('input', { bubbles: true }));
    `);

    // A hand-typed @Name is plain text (it goes to everyone): pick the bot from the hint, as a person would.
    if (text.startsWith("@")) {
        await until(
            async () =>
                (await ui.inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-hint-pick') !== null)`,
                )) === true,
            "mention hint shown",
        );
        await ui.page.evaluate(`document.querySelector('.group-hint-pick').click()`);
        await until(
            async () =>
                (await ui.inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-compose-mention') !== null)`,
                )) === true,
            "mention picked",
        );
        assert.equal(
            await ui.inPage<boolean>(
                `return JSON.stringify(document.querySelector('.group-mentions') === null)`,
            ),
            true,
            "autocomplete stays shut on the picked name",
        );
    }

    await until(
        async () =>
            (await ui.inPage<boolean>(
                `return JSON.stringify(document.querySelector('.group-compose .send-button')?.disabled === false)`,
            )) === true,
        "send button enabled",
    );
    await ui.page.evaluate(`document.querySelector(".group-compose .send-button").click()`);
}

test(
    "GRP-2 at 390px: folded Work row, exact-version artifact opener, inline Ask & Secret cards",
    real,
    async () => {
        const { app, page, base, inPage } = ui;
        const me = owner(app);
        const directSession = await newSession(app);
        const builder = await app.bots.create(me, {
            name: "Builder",
            kind: "host",
            folder: work,
        });
        const helper = await app.bots.create(me, {
            name: "Helper",
            kind: "host",
            folder: work,
        });
        const group = await app.groups.create(me, {
            name: "Rich room",
            members: [builder.bot.id, helper.bot.id],
        });

        // Keep a direct session open behind the group so card isolation from view.conversation is verified.
        await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
        await navigateOk(page, `${base}/s/${Number(directSession)}`);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.composer textarea') !== null)`,
                )) === true,
            "direct session open behind group",
        );

        // Open Groups in-app from the unified sidebar so directSession stays behind Groups.
        await page.click({ selector: ".topbar-back" });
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
            "group thread open",
        );

        // 0. Single unified header at 390px: no stacked outer ToolFrame header and faces remain visible.
        const headCheck = await inPage<{
            outerHeadCount: number;
            facesWidth: number;
            overflow: boolean;
        }>(`
            const faces = document.querySelector('.group-thread-head .group-faces');
            return JSON.stringify({
                outerHeadCount: document.querySelectorAll('.groups-page > .tool-head').length,
                facesWidth: faces ? faces.getBoundingClientRect().width : 0,
                overflow: document.documentElement.scrollWidth > 390,
            });
        `);

        assert.equal(headCheck.outerHeadCount, 0);
        assert.ok(headCheck.facesWidth > 0, "group faces visible at 390px");
        assert.equal(headCheck.overflow, false);

        // 1. Folded h1-rail Work row (monochrome SVG icons + status dots) + in-app ArtifactViewer & header badge.
        await sendGroupMessage("@Builder WORK_AND_ARTIFACT");
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-work-toggle') !== null && document.querySelector('.group-artifact-chip') !== null)`,
                )) === true,
            "work fold and artifact chip rendered",
        );

        const collapsed = await inPage<{
            expanded: string | null;
            railCount: number;
            svgIcons: number;
            statusDots: number;
            summary: string;
            togglePaddingLeft: string;
            countTabular: string;
            stemWidth: string;
            stemBg: string;
            botColor: string;
            messagesGap: string;
            href: string | null;
            chipText: string;
            headerArtCount: string;
            headerArtHasSvg: boolean;
            overflow: boolean;
            msgOverflow: boolean;
            botRightInset: number;
        }>(`
            const toggle = document.querySelector('.group-work-toggle');
            const chip = document.querySelector('.group-artifact-chip');
            const artBtn = document.querySelector('.group-thread-head .group-art-btn');
            const botMsg = document.querySelector('.group-message.bot');
            const botBody = botMsg?.querySelector('.group-msg-body');
            const stem = botMsg?.querySelector('.group-avatar-col .group-turn-stem');
            const countEl = toggle.querySelector('.group-work-count');
            const scroller = document.querySelector('.group-messages');
            const stream = document.querySelector('.group-transcript');
            return JSON.stringify({
                expanded: toggle.getAttribute('aria-expanded'),
                railCount: document.querySelectorAll('.group-work-rail').length,
                svgIcons: toggle.querySelectorAll('.group-work-icon-badge svg').length,
                statusDots: toggle.querySelectorAll('.group-work-sdot').length,
                summary: toggle.textContent,
                togglePaddingLeft: getComputedStyle(toggle).paddingLeft,
                countTabular: countEl ? getComputedStyle(countEl).fontVariantNumeric : '',
                stemWidth: stem ? getComputedStyle(stem).width : '',
                stemBg: stem ? getComputedStyle(stem).backgroundImage : '',
                botColor: botMsg ? botMsg.style.getPropertyValue('--bot-color').trim() : '',
                messagesGap: stream ? getComputedStyle(stream).rowGap : '',
                href: chip.getAttribute('href'),
                chipText: chip.textContent,
                headerArtCount: artBtn?.querySelector('.group-art-count')?.textContent ?? '',
                headerArtHasSvg: Boolean(artBtn?.querySelector('svg')),
                overflow: document.documentElement.scrollWidth > 390,
                msgOverflow: scroller ? scroller.scrollWidth > scroller.clientWidth : true,
                botRightInset: botBody ? Math.round(390 - botBody.getBoundingClientRect().right) : 0,
            });
        `);

        assert.equal(collapsed.expanded, "false");
        assert.equal(collapsed.railCount, 0);
        assert.equal(collapsed.svgIcons, 2);
        assert.equal(collapsed.statusDots, 2);
        assert.match(collapsed.summary, /2 tools.*1 artifact.*1 failed/s);
        assert.equal(collapsed.togglePaddingLeft, "6px");
        assert.match(collapsed.countTabular, /tabular-nums/);
        assert.equal(collapsed.stemWidth, "2px");
        assert.match(collapsed.stemBg, /linear-gradient/);
        assert.match(collapsed.botColor, /^#[0-9a-f]{6}$/i);
        assert.equal(collapsed.messagesGap, "20px");
        assert.match(collapsed.href ?? "", /^\/a\/\d+\/grp2-plan\/1$/);
        assert.match(collapsed.chipText, /Launch Plan.*v1/s);
        assert.equal(collapsed.headerArtCount, "1");
        assert.equal(collapsed.headerArtHasSvg, true);
        assert.equal(collapsed.overflow, false);
        assert.equal(collapsed.msgOverflow, false);
        assert.ok(
            collapsed.botRightInset >= 32,
            `bot message right inset should stay clear of viewport edge (got ${collapsed.botRightInset}px)`,
        );

        // Verify the exact-version artifact link opens cleanly (HTTP 200, pinned title).
        const artifactRes = await fetch(`${base}${collapsed.href}`, {
            headers: { authorization: `Bearer ${app.config.ownerToken}` },
        });

        assert.equal(artifactRes.status, 200);
        assert.match(await artifactRes.text(), /<title>Launch Plan<\/title>/);

        // Clicking the artifact chip opens the in-app ArtifactViewer (no forced raw tab).
        await page.evaluate(`document.querySelector('.group-artifact-chip').click()`);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.viewer iframe')?.getAttribute('src')?.startsWith(${JSON.stringify(collapsed.href)}) === true)`,
                )) === true,
            "in-app ArtifactViewer opened for group room artifact",
        );
        const viewerBack = '.artifact-panel button[aria-label="Back"]';

        assert.ok(await page.waitFor({ selector: viewerBack }));
        await page.click({ selector: viewerBack });
        await until(
            () =>
                inPage<boolean>(`
                const chip = document.querySelector('.group-artifact-chip');
                return JSON.stringify(!document.querySelector('.artifact-panel') &&
                    chip?.getAttribute('href') === ${JSON.stringify(collapsed.href)} &&
                    document.querySelector('.group-compose textarea')?.checkVisibility() === true);
            `),
            "phone Back returns to the same Group thread",
        );

        // Expand Work row to verify nested SVG pass/fail step rail.
        await page.evaluate(`document.querySelector('.group-work-toggle').click()`);
        await until(
            async () =>
                (await inPage<number>(
                    `return JSON.stringify(document.querySelectorAll('.group-work-step').length)`,
                )) === 2,
            "work rail expanded",
        );
        const steps = await inPage<
            { ok: boolean; err: boolean; hasSvg: boolean; nameNoWrap: boolean; text: string }[]
        >(
            `return JSON.stringify([...document.querySelectorAll('.group-work-step')].map((el) => ({
                ok: el.classList.contains('ok'),
                err: el.classList.contains('error'),
                hasSvg: el.querySelector('.group-work-step-icon svg') !== null,
                nameNoWrap: getComputedStyle(el.querySelector('.group-work-name')).whiteSpace === 'nowrap',
                text: el.textContent,
            })));`,
        );

        assert.equal(steps[0]?.err, true);
        assert.equal(steps[0]?.hasSvg, true);
        assert.equal(steps[0]?.nameNoWrap, true);
        assert.match(steps[0]?.text ?? "", /read/);
        assert.match(steps[0]?.text ?? "", /Failed/);
        assert.equal(steps[1]?.ok, true);
        assert.equal(steps[1]?.hasSvg, true);
        assert.equal(steps[1]?.nameNoWrap, true);
        assert.match(steps[1]?.text ?? "", /artifact/);
        assert.equal(steps[1]?.text?.includes("Succeeded"), false);

        // 1b. Local inline image click-to-expand lightbox + external image stays sanitized link.
        await sendGroupMessage("@Builder INLINE_IMAGES");
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-md img[alt="Inline SVG"]') !== null)`,
                )) === true,
            "local inline image rendered in group message",
        );
        const imgSecurity = await inPage<{ remoteImgs: number; remoteLinkHref: string | null }>(`
            const imgs = [...document.querySelectorAll('.group-md img')];
            const remoteLink = document.querySelector('.group-md a[href="https://evil.example/pixel.png"]');
            return JSON.stringify({
                remoteImgs: imgs.filter((img) => img.src.includes('evil.example')).length,
                remoteLinkHref: remoteLink?.getAttribute('href') ?? null,
            });
        `);

        assert.equal(imgSecurity.remoteImgs, 0);
        assert.equal(imgSecurity.remoteLinkHref, "https://evil.example/pixel.png");

        await page.evaluate(`document.querySelector('.group-md img[alt="Inline SVG"]').click()`);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.lightbox img[alt="Inline SVG"]') !== null)`,
                )) === true,
            "ImageViewer lightbox opened for local group image",
        );
        // `back.js` lets go of a real tap within SETTLING_MS (280 ms) of a layer opening soon after a tap: the reply
        // now arrives on the server's hint, so the lightbox can open that soon after the last real click. Wait it out.
        await new Promise((resolve) => setTimeout(resolve, 300));
        await page.click({ selector: '.lightbox button[aria-label="Close"]' });
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.lightbox') === null)`,
                )) === true,
            "ImageViewer lightbox closed",
        );

        // 2. Inline stepped Ask card inside .group-messages (h3-dots + foldable banner).
        await sendGroupMessage("@Builder ASK_CARD");
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-messages .group-inline-card .approval.ask:not(.secret)') !== null)`,
                )) === true,
            "inline Ask card rendered inside .group-messages",
        );
        const askInfo = await inPage<{
            attribution: string;
            stepCounter: string;
            dotCount: number;
            visibleAboveFold: boolean;
        }>(`
            const card = document.querySelector('.group-messages .group-inline-card .approval.ask');
            const rect = card.getBoundingClientRect();
            return JSON.stringify({
                attribution: card.querySelector('.group-card-attribution')?.textContent ?? '',
                stepCounter: card.querySelector('.ask-step-counter')?.textContent ?? '',
                dotCount: card.querySelectorAll('.ask-step-dot').length,
                visibleAboveFold: rect.top >= 0 && rect.bottom <= window.innerHeight,
            });
        `);

        assert.match(askInfo.attribution, /Builder needs your answer/);
        assert.equal(askInfo.stepCounter, "1 / 2");
        assert.equal(askInfo.dotCount, 2);
        assert.equal(askInfo.visibleAboveFold, true);

        // Fold to compact inline banner and expand back open.
        await page.evaluate(`document.querySelector('.group-card-fold').click()`);
        await until(
            async () =>
                (
                    await inPage<string>(
                        `return JSON.stringify(document.querySelector('.group-card-banner')?.textContent ?? '')`,
                    )
                ).includes("2 questions"),
            "Ask card folded to compact banner",
        );
        await page.evaluate(`document.querySelector('.group-card-banner').click()`);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-pending-cards .ask-option') !== null)`,
                )) === true,
            "Ask card expanded from banner",
        );

        // Step 1/2 -> Next -> Step 2/2 -> Submit.
        await page.evaluate(`
            [...document.querySelectorAll('.group-pending-cards .ask-option')]
                .find((btn) => btn.textContent.includes('Staging'))
                .click();
        `);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-pending-cards .ask-step-next')?.disabled === false)`,
                )) === true,
            "Ask Next enabled",
        );
        await page.evaluate(
            `document.querySelector('.group-pending-cards .ask-step-next').click()`,
        );
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector('.ask-step-counter')?.textContent ?? '')`,
                )) === "2 / 2",
            "Ask advanced to step 2 / 2",
        );
        await page.evaluate(`
            [...document.querySelectorAll('.group-pending-cards .ask-option')]
                .find((btn) => btn.textContent.includes('Now'))
                .click();
        `);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-pending-cards button[type="submit"]')?.disabled === false)`,
                )) === true,
            "Ask submit enabled",
        );
        await page.evaluate(
            `document.querySelector('.group-pending-cards button[type="submit"]').click()`,
        );
        await until(
            async () =>
                (await inPage<number>(
                    `return JSON.stringify(document.querySelectorAll('.group-pending-cards .approval').length)`,
                )) === 0,
            "Ask card cleared after submit",
        );
        await until(
            async () => !(await app.groups.get(me, group.id)).answering,
            "Ask round settled",
        );

        // 3. Inline Secret card Save: sole recipient locked, zero leakage, stored in vault.
        const sentinel = "grp2-secret-sentinel-123456";

        await sendGroupMessage("@Builder SECRET_SAVE");
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-pending-cards .approval.ask.secret') !== null)`,
                )) === true,
            "inline Secret card rendered",
        );
        const secretMeta = await inPage<{
            attribution: string;
            chipCount: number;
            chipDisabled: boolean;
            chipPressed: string | null;
        }>(`
            const card = document.querySelector('.group-pending-cards .approval.ask.secret');
            const chips = [...card.querySelectorAll('.chip.pick')];
            return JSON.stringify({
                attribution: card.querySelector('.group-card-attribution')?.textContent ?? '',
                chipCount: chips.length,
                chipDisabled: Boolean(chips[0]?.disabled),
                chipPressed: chips[0]?.getAttribute('aria-pressed') ?? null,
            });
        `);

        assert.match(secretMeta.attribution, /Builder requests a secret/);
        assert.equal(secretMeta.chipCount, 1);
        assert.equal(secretMeta.chipDisabled, true);
        assert.equal(secretMeta.chipPressed, "true");

        await page.type({ selector: '.group-pending-cards input[type="password"]' }, sentinel);
        await page.evaluate(
            `document.querySelector('.group-pending-cards button[type="submit"]').click()`,
        );
        await until(
            async () =>
                (await inPage<number>(
                    `return JSON.stringify(document.querySelectorAll('.group-pending-cards .approval').length)`,
                )) === 0,
            "Secret card cleared after save",
        );
        await until(
            async () => !(await app.groups.get(me, group.id)).answering,
            "Secret save round settled",
        );

        const stored = app.secretVault.read().GRP2_API_KEY;

        assert.ok(stored && stored.kind !== "env");
        assert.equal(stored.value, sentinel);
        assert.deepEqual(stored.bots, [builder.bot.id]);
        const leaked = await inPage<boolean>(`
            return JSON.stringify(
                document.documentElement.innerHTML.includes(${JSON.stringify(sentinel)}) ||
                JSON.stringify(localStorage).includes(${JSON.stringify(sentinel)}) ||
                JSON.stringify(sessionStorage).includes(${JSON.stringify(sentinel)})
            );
        `);

        assert.equal(leaked, false);

        // 4. Inline Secret card: waiting indicator in group list, rejected Save across reissue, then Skip.
        await sendGroupMessage("@Builder SECRET_SKIP");
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-pending-cards .approval.ask.secret') !== null)`,
                )) === true,
            "second Secret card rendered",
        );
        const listed = (await app.groups.list(me)).find((each) => each.id === group.id);

        assert.equal(listed?.waiting, true);
        assert.equal("pendingCards" in (listed ?? {}), false);
        assert.equal("rooms" in (listed ?? {}), false);

        // Navigating back closes Groups straight to the unified sidebar and surfaces "Waiting" without exposing hidden card details.
        await page.click({ selector: '.group-thread-head button[aria-label="Back"]' });
        await until(
            async () =>
                (await inPage<string>(
                    `return JSON.stringify(document.querySelector('.home-list [data-part="sidebar-group-row"] .sb-wait')?.getAttribute('title') ?? '')`,
                )) === "Waiting for you",
            "unified sidebar group row waiting badge shown",
        );
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector('.groups-list-col') === null)`,
            ),
            true,
            "mobile back never drops into legacy groups list",
        );
        await page.evaluate(
            `document.querySelector('.home-list [data-part="sidebar-group-row"]').click()`,
        );
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-pending-cards .approval.ask.secret') !== null)`,
                )) === true,
            "re-entered group with Secret card",
        );

        const pending = (await app.groups.get(me, group.id)).pendingCards[0]!;
        const liveApproval = app.approvals.all().find((each) => each.id === pending.id);

        assert.ok(liveApproval?.secret);
        const rejectedSentinel = "grp2-rejected-sentinel-987654";

        // Re-opening Groups registers a fresh back layer soon after the Back click; wait past back.js SETTLING_MS (280 ms).
        await new Promise((resolve) => setTimeout(resolve, 300));
        await page.type(
            { selector: '.group-pending-cards input[type="password"]' },
            rejectedSentinel,
        );
        // Save enables once the typed value has rendered: a click before that does nothing.
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-pending-cards button[type="submit"]')?.disabled === false)`,
                )) === true,
            "Save enabled",
        );
        // Hold background group refreshes across the nonce reissue + click so usePoll cannot update the card's nonce
        // mid-flight; restore fetch as soon as the Save POST fires so onDone() refreshes with the reissued nonce.
        await page.evaluate(`
            const realFetch = window.fetch.bind(window);
            let release;
            const held = new Promise((resolve) => {
                release = resolve;
            });
            const restore = () => {
                if (window.fetch === guardedFetch) {
                    window.fetch = realFetch;
                }
                release();
            };
            const guardedFetch = (url, init) => {
                const target = String(url);
                const method = (init?.method ?? "GET").toUpperCase();
                if (method === "POST" && target.includes("/api/approvals/")) {
                    restore();
                    return realFetch(url, init);
                }
                if (method === "GET" && target.includes("/api/groups/${group.id}")) {
                    return held.then(() => realFetch(url, init));
                }
                return realFetch(url, init);
            };
            window.__grp2RestoreFetch = restore;
            window.fetch = guardedFetch;
            return "true";
        `);

        try {
            liveApproval.secret.nonce = "reissued-nonce-after-restart";
            await page.evaluate(
                `document.querySelector('.group-pending-cards button[type="submit"]').click()`,
            );
            await until(
                async () =>
                    (await inPage<boolean>(
                        `return JSON.stringify((document.body.textContent ?? '').includes('Secret not saved'))`,
                    )) === true,
                "non-secret warning notice shown after rejected Save",
            );
        } finally {
            await page.evaluate(
                `window.__grp2RestoreFetch?.(); delete window.__grp2RestoreFetch; return "true"`,
            );
        }

        const afterReissue = await inPage<{ inputValue: string; leaked: boolean }>(`
            const input = document.querySelector('.group-pending-cards input[type="password"]');
            return JSON.stringify({
                inputValue: input ? input.value : 'missing',
                leaked: document.documentElement.innerHTML.includes(${JSON.stringify(rejectedSentinel)}),
            });
        `);

        assert.equal(afterReissue.inputValue, "");
        assert.equal(afterReissue.leaked, false);
        assert.equal(app.secretVault.read().GRP2_SKIP_KEY, undefined);

        // Wait for save()'s onDone() refresh to finish updating the card with the reissued nonce before clicking Skip.
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-pending-cards .button.deny:not(:disabled)') !== null)`,
                )) === true,
            "Secret card ready for Skip after refresh",
        );

        // Stale-nonce Skip is rejected (404), then real Skip with the reissued card's nonce dismisses it.
        const staleRes = await fetch(`${base}/api/approvals/${encodeURIComponent(pending.id)}`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${app.config.ownerToken}`,
                "content-type": "application/json",
                "x-nadi": "1",
            },
            body: JSON.stringify({ allow: false, nonce: "stale-nonce" }),
        });

        assert.equal(staleRes.status, 404);
        await page.evaluate(`document.querySelector('.group-pending-cards .button.deny').click()`);
        await until(
            async () =>
                (await inPage<number>(
                    `return JSON.stringify(document.querySelectorAll('.group-pending-cards .approval').length)`,
                )) === 0,
            "Secret card dismissed on Skip",
        );
        await until(
            async () => !(await app.groups.get(me, group.id)).answering,
            "Secret skip round settled",
        );
        assert.equal(app.secretVault.read().GRP2_SKIP_KEY, undefined);
        assert.equal(
            (await app.groups.list(me)).find((each) => each.id === group.id)?.waiting,
            undefined,
        );

        const fakeAgy = join(work, "grp2-fake-agy");

        writeFileSync(fakeAgy, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
        await app.setExtensionEnabled(me, "background.ts", true);
        await app.setExtensionEnabled(me, "antigravity.ts", true);
        await app.toolPolicies.save(me, builder.id, { tools: ["antigravity"] });
        await loadTools(app, builder.id, "antigravity");
        const settings = await fetch(`${base}/api/x/antigravity/settings`, {
            method: "PATCH",
            headers: {
                authorization: `Bearer ${app.config.ownerToken}`,
                "content-type": "application/json",
                "x-nadi": "1",
            },
            body: JSON.stringify({ binary: fakeAgy, approve: "auto" }),
        });

        assert.equal(settings.status, 200);
        await sendGroupMessage("@Builder HOST_CHIP");
        const hostCard = ".group-pending-cards .approval";

        await until(
            async () =>
                (await inPage<string>(`
            return JSON.stringify(document.querySelector('${hostCard} .button.primary')?.textContent?.trim() ?? '');
        `)) === "Run on Host",
            "Host approval reuses the inline approval card",
        ).catch(async (error: unknown) => {
            const groupView = await app.groups.get(me, group.id);

            throw new Error(
                JSON.stringify({
                    card: groupView.pendingCards[0]?.tool,
                    reply: groupView.messages.at(-1)?.text,
                }),
                { cause: error },
            );
        });
        assert.equal(
            await inPage<string>(
                `return JSON.stringify(document.querySelector('${hostCard} pre').textContent)`,
            ),
            (await app.groups.get(me, group.id)).pendingCards[0]!.subject,
        );
        assert.equal((await app.background.list(builder.id)).length, 0);
        await page.click({ selector: `${hostCard} .button.primary` });
        await until(
            async () => (await app.background.list(builder.id)).length === 1,
            "one tap launches into the private Host chat",
        );

        // 5. Desktop header opens the posted artifact in the shared panel beside the chat.
        await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-thread-head .group-art-btn') !== null)`,
                )) === true,
            "header artifact icon button visible on desktop",
        );
        await page.evaluate(`document.querySelector('.group-thread-head .group-art-btn').click()`);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.artifact-panel .viewer.inline iframe')?.getAttribute('src')?.includes('/grp2-plan/1') === true)`,
                )) === true,
            "desktop split side panel opened inline ArtifactViewer",
        );
        // Restore the Group artifact tool after the Host-only policy used for the previous assertion.
        await app.toolPolicies.save(me, builder.id, { tools: ["artifact"] });
        await loadTools(app, builder.id, "artifact");
        await verifyPostedVersions(group.id, builder.bot.id, collapsed.href!);
        await page.evaluate(
            `document.querySelector('.artifact-panel .viewer.inline button[aria-label="Close"]').click()`,
        );
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.artifact-panel') === null)`,
                )) === true,
            "desktop split side panel closed",
        );
        await verifyGroupMarkdownArtifacts(group.id, builder.bot.id, collapsed.href!);
    },
);

async function verifyPostedVersions(groupId: string, botId: string, firstHref: string) {
    const { app, page, inPage } = ui;
    const room = Number(firstHref.split("/")[2]) as ConversationId;
    const path = firstHref.slice(0, firstHref.lastIndexOf("/"));

    // Seed a real private v2, not a Group post. Later versions are published by actual Group turns.
    await app.harness.commit(async (tx) => {
        const index = await tx.doc(ArtifactsDoc, room);
        const meta = index.items["grp2-plan"]!;

        meta.versions.push({ ...meta.versions[0]!, version: 2 });
        await tx.doc(ArtifactBodyDoc, room, "grp2-plan@2", { content: "# Private v2" });
    }, context);

    const publish = async (version: number, expected: number[]) => {
        await app.groups.send(owner(app), groupId, {
            text: `VIS_GROUP_PUBLISH ${version}`,
            mentions: [botId],
        });
        await until(
            () =>
                inPage<boolean>(`
            const select = document.querySelector('.artifact-panel select[aria-label="Version"]');
            return JSON.stringify(JSON.stringify([...select?.options ?? []].map(option => Number(option.value))) === ${JSON.stringify(JSON.stringify(expected))});
        `),
            `only posted versions ${expected.join(", ")}`,
        );
    };

    await publish(3, [3, 1]);
    await page.evaluate(`const select = document.querySelector('.artifact-panel select[aria-label="Version"]');
        select.value = '3'; select.dispatchEvent(new Event('change', { bubbles: true }));`);
    await until(
        () =>
            inPage<boolean>(`
        const frame = document.querySelector('.artifact-panel iframe');
        return JSON.stringify(frame?.getAttribute('src')?.split('?')[0] === ${JSON.stringify(`${path}/3`)});
    `),
        "exact posted v3 is shown",
    );
    await page.evaluate("window.postedV3Frame = document.querySelector('.artifact-panel iframe')");
    await publish(4, [4, 3, 1]);
    assert.equal(
        await inPage<boolean>(`
        const frame = document.querySelector('.artifact-panel iframe');
        return JSON.stringify(frame === window.postedV3Frame && frame.getAttribute('src').split('?')[0] === ${JSON.stringify(`${path}/3`)});
    `),
        true,
    );
}

async function verifyGroupMarkdownArtifacts(groupId: string, botId: string, firstHref: string) {
    const { app, page, inPage } = ui;
    const path = firstHref.slice(0, firstHref.lastIndexOf("/"));

    await app.groups.send(owner(app), groupId, {
        text: `VIS_GROUP_ARTIFACT_LINKS ${path}`,
        mentions: [botId],
    });
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify(Boolean(document.querySelector('.group-md a[href="${path}/3"]')));`,
            ),
        "posted Markdown link",
    );
    const links = await inPage<Record<string, string | null>>(`
        const row = [...document.querySelectorAll('.group-message.bot')].at(-1);
        return JSON.stringify(Object.fromEntries([...row.querySelectorAll('.group-md a')].map(link => [link.textContent, link.getAttribute('href')])));
    `);

    assert.deepEqual(links, { "Posted v3": `${path}/3`, "Unposted v2": null, Latest: null });
    await page.evaluate(`document.querySelector('.group-md a[href="${path}/3"]').click()`);
    await until(
        () =>
            inPage<boolean>(`
        return JSON.stringify(document.querySelector('.artifact-panel iframe')?.getAttribute('src')?.split('?')[0] === ${JSON.stringify(`${path}/3`)});
    `),
        "Group Markdown opens only the exact posted version",
    );
}

test(
    "closed group shows unread in sidebar, collapsed folder, and folded rail, and clears when opened",
    real,
    async () => {
        const { app, page, base, inPage } = ui;
        const me = owner(app);
        const helper = await app.bots.create(me, {
            name: "Unread bot",
            kind: "host",
            folder: work,
        });
        const main = app.bots.list().find(({ bot }) => bot.main)!;
        const group = await app.groups.create(me, {
            name: "Unread room",
            members: [helper.bot.id, main.bot.id],
        });

        await page.setViewport({ width: 1440, height: 900, scale: 1, mobile: false });
        await navigateOk(page, `${base}/s/${main.conversationId}`);
        await until(
            async () =>
                (await inPage<boolean>(`
                    return JSON.stringify(
                        document.querySelector('[data-group-id="${group.id}"] [data-part="sidebar-group-row"]') !== null &&
                        localStorage.getItem('nadi.groupSeenSince') !== null
                    )
                `)) === true,
            "sidebar group row loaded and baseline seeded",
        );

        // New bot reply while the group is closed marks the row unread.
        await app.groups.send(me, group.id, { text: "Check unread signal" });
        await until(
            async () => !(await app.groups.get(me, group.id)).answering,
            "bot reply settled",
        );
        await page.evaluate(`(await import('/sessions/stream/store.js')).refreshGroups()`);
        await until(
            async () =>
                (await inPage<boolean>(`
                    const row = document.querySelector('[data-group-id="${group.id}"] [data-part="sidebar-group-row"]');
                    return JSON.stringify(Boolean(row?.classList.contains('is-unread') && row.querySelector('.unread-dot')));
                `)) === true,
            "closed group row shows unread state",
        );

        // Folded rail group tile shows unread dot too.
        await page.evaluate(`(await import('/appearance/theme.js')).setPrefs({ sidebar: 'rail' })`);
        await until(
            async () =>
                (await inPage<boolean>(`
                    const tile = document.querySelector('[data-part="rail-group"][data-group-id="${group.id}"]');
                    return JSON.stringify(Boolean(tile?.querySelector('.unread-dot')));
                `)) === true,
            "folded rail group tile shows unread dot",
        );

        // Collapsed folder aggregates unread group count.
        await page.evaluate(`
            const { store } = await import('/sessions/stream/store.js');
            const { setPrefs } = await import('/appearance/theme.js');
            setPrefs({ sidebar: 'open' });
            store.set({
                sidebarLayout: {
                    ...store.state.sidebarLayout,
                    folders: [{ id: 'f-unread', name: 'Team', items: ['group:${group.id}'], collapsed: true }],
                    topOrder: ['folder:f-unread'],
                },
            });
        `);
        await until(
            async () =>
                (await inPage<boolean>(`
                    return JSON.stringify(document.querySelector('.sb-folder-signal.is-unread') !== null);
                `)) === true,
            "collapsed folder shows unread signal for group",
        );

        // Opening the group clears unread in both folder and row.
        await page.evaluate(`
            const { store, openTool } = await import('/sessions/stream/store.js');
            store.set({
                sidebarLayout: {
                    ...store.state.sidebarLayout,
                    folders: [],
                    topOrder: [],
                },
            });
            openTool('groups', { groupId: ${JSON.stringify(group.id)} });
        `);
        await until(
            async () =>
                (await inPage<boolean>(`
                    const row = document.querySelector('[data-group-id="${group.id}"] [data-part="sidebar-group-row"]');
                    return JSON.stringify(Boolean(row && !row.classList.contains('is-unread')));
                `)) === true,
            "opening group clears unread state",
        );
    },
);

test("group replies fill the Full transcript at desktop width", real, async () => {
    const { app, page, base, inPage } = ui;
    const me = owner(app);
    const builder = await app.bots.create(me, {
        name: "Layout bot",
        kind: "host",
        folder: work,
    });
    const main = app.bots.list().find(({ bot }) => bot.main)!;
    const group = await app.groups.create(me, {
        name: "Layout room",
        members: [builder.bot.id, main.bot.id],
    });

    await app.groups.send(me, group.id, { text: "Check the conversation column" });
    await page.setViewport({ width: 1440, height: 900, scale: 1, mobile: false });
    await navigateOk(page, `${base}/s/${await newSession(app)}`);
    // Navigation can finish before the owner is known; only then can openTool enter a Group.
    assert.ok(await page.waitFor({ selector: ".pane .composer textarea" }));
    await page.evaluate(`(await import('/sessions/stream/store.js')).openTool('groups', {
        groupId: ${JSON.stringify(group.id)},
    })`);
    await until(
        async () =>
            (await page.evaluate(`Boolean(document.querySelector('.group-message.bot'))`)) ===
            "true",
        "group reply rendered",
    );
    await page.evaluate(`(await import('/appearance/theme.js')).setPrefs({ width: 'full' })`);
    await until(
        async () => (await page.evaluate(`document.documentElement.dataset.width`)) === "full",
        "Full width applied",
    );
    const [left, right, botRight] = await inPage<[number, number, number]>(`
        const box = (selector) => document.querySelector(selector).getBoundingClientRect();
        const composer = box('.group-compose .composer');
        return JSON.stringify([
            box('.group-message.bot').left - composer.left,
            composer.right - box('.group-message.mine').right,
            composer.right - box('.group-message.bot').right,
        ]);
    `);

    assert.ok(
        left > 0 && right > 0 && Math.abs(left - right) < 1,
        `message insets: ${left}, ${right}`,
    );
    assert.ok(Math.abs(botRight - right) < 1, `bot and owner right insets: ${botRight}, ${right}`);
});

test(
    "a real cold Group turn keeps both owner messages and places one divider before the new one",
    real,
    async (t) => {
        const { app, page, base, inPage } = ui;
        const me = owner(app);
        const direct = await newSession(app);
        const worker = await app.bots.create(me, {
            name: "Cold Group worker",
            kind: "host",
            folder: work,
        });
        const main = app.bots.list().find(({ bot }) => bot.main)!;
        const group = await app.groups.create(me, {
            name: "Cold Group fixture",
            members: [worker.bot.id, main.bot.id],
        });
        const earlier = "Earlier Group decision";
        const fresh = "New Group request";

        await app.setLimits(me, { coldResumeIdleMinutes: 1, coldResumeMinTokens: 1 });
        t.after(async () => {
            await app.setLimits(me, { coldResumeIdleMinutes: null, coldResumeMinTokens: null });
        });
        await app.groups.send(me, group.id, { text: earlier, mentions: [worker.bot.id] });
        await until(
            async () => !(await app.groups.get(me, group.id)).answering,
            "the first Group turn settled",
        );
        await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
        await navigateOk(page, `${base}/s/${direct}`);
        assert.ok(await page.waitFor({ selector: ".pane .composer textarea" }));
        await page.evaluate(
            `(await import('/sessions/stream/store.js')).openTool('groups', { groupId: ${JSON.stringify(group.id)} })`,
        );
        assert.ok(await page.waitFor({ selector: ".group-message.mine" }));

        const resumedAt = Date.now() + 61_000;

        t.mock.method(app, "now", () => resumedAt);
        await app.groups.send(me, group.id, { text: fresh, mentions: [worker.bot.id] });
        await until(
            () =>
                inPage<boolean>(`
        const transcript = document.querySelector('.group-transcript');
        const messages = [...transcript.querySelectorAll('.group-message.mine')];
        const dividers = [...transcript.querySelectorAll('.divider')].filter(row =>
            row.textContent.includes('Context refreshed after inactivity'));
        return JSON.stringify(messages.length === 2 &&
            messages[0].textContent.includes(${JSON.stringify(earlier)}) &&
            messages[1].textContent.includes(${JSON.stringify(fresh)}) &&
            dividers.length === 1 && dividers[0].nextElementSibling === messages[1]);
    `),
            "both owner messages with exactly one divider anchored to the new Group input",
        );
    },
);

test(
    "Group Codemode rows nest their calls and keep the script behind Code; flat tool rows stay as they were",
    real,
    async () => {
        const { app, page, base, inPage } = ui;
        const me = owner(app);
        const builder = await app.bots.create(me, {
            name: "Codemode bot",
            kind: "host",
            folder: work,
        });
        const main = app.bots.list().find(({ bot }) => bot.main)!;
        const group = await app.groups.create(me, {
            name: "Codemode room",
            members: [builder.bot.id, main.bot.id],
        });
        const activity = {
            toolCalls: 6,
            durationMs: 2400,
            tools: [
                { name: "read", ok: true, summary: "notes.md" },
                {
                    name: "codemode",
                    ok: true,
                    durationMs: 1800,
                    calls: [
                        { name: "read", ok: true, summary: "plan.md", durationMs: 300 },
                        { name: "bash", ok: false, summary: "ls missing", durationMs: 1200 },
                    ],
                    code: "const plan = await read('plan.md');\nawait bash('ls missing');",
                    codeClipped: true,
                },
                {
                    name: "codemode",
                    ok: true,
                    calls: [{ name: "web_search", ok: true, summary: "launch dates" }],
                    codeRedacted: true,
                },
            ],
        };

        await app.groups.send(me, group.id, { text: "Show the work" });
        await page.setViewport({ width: 1280, height: 800, scale: 1, mobile: false });
        await navigateOk(page, `${base}/s/${await newSession(app)}`);
        assert.ok(await page.waitFor({ selector: ".pane .composer textarea" }));
        // The thread's read: its bot reply carries a Codemode turn as the server now keeps them.
        await page.evaluate(`
        const real = window.fetch;
        window.fetch = async (input, init) => {
            const response = await real(input, init);
            if (!String(input).endsWith("/api/groups/${group.id}") || init?.method === "POST") {
                return response;
            }
            const data = await response.json();
            const reply = data.messages.findLast((message) => message.from !== "owner" && message.kind !== "roster");
            if (reply) reply.activity = ${JSON.stringify(activity)};
            return new Response(JSON.stringify(data), { status: 200 });
        };
        (await import('/sessions/stream/store.js')).openTool('groups', { groupId: ${JSON.stringify(group.id)} });
        1
    `);
        await until(
            async () =>
                (await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.group-work-toggle') !== null)`,
                )) === true,
            "the work row",
        );
        await page.click({ selector: ".group-work-toggle" });

        const rail = await inPage<{
            rows: string[];
            codemode: number;
            nested: number;
            codeButtons: number;
        }>(`
        const rows = [...document.querySelectorAll('.group-work-rail > .group-work-step')];
        return JSON.stringify({
            rows: rows.map((row) => row.querySelector('.group-work-name').textContent.trim()),
            codemode: document.querySelectorAll('[data-part="group-codemode"]').length,
            nested: document.querySelectorAll('.group-work-nested').length,
            codeButtons: document.querySelectorAll('[data-part="group-codemode-code-toggle"]').length,
        });
    `);

        // Top-level rows only: the inner calls wait behind their Codemode row; the flat row is as before.
        assert.deepEqual(rail, {
            rows: ["read", "codemode", "codemode"],
            codemode: 2,
            nested: 0,
            codeButtons: 2,
        });

        await page.evaluate(
            `document.querySelector('[data-part="group-codemode"] .group-work-cm-toggle').click()`,
        );
        const nested = await inPage<{ calls: string[]; failed: number; times: string[] }>(`
        const calls = [...document.querySelectorAll('.group-work-nested .group-work-nested-call')];
        return JSON.stringify({
            calls: calls.map((call) => call.querySelector('.group-work-name').textContent.trim()),
            failed: calls.filter((call) => call.classList.contains('error')).length,
            times: calls.map((call) => call.querySelector('.group-work-dur')?.textContent.trim() ?? ""),
        });
    `);

        assert.deepEqual(nested, { calls: ["read", "bash"], failed: 1, times: ["300ms", "1.2s"] });
        assert.equal(
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector('[data-part="group-codemode-code"]') === null)`,
            ),
            true,
            "the script stays behind Code while the calls are open",
        );

        const codeButtons = '[data-part="group-codemode-code-toggle"]';

        await page.evaluate(`document.querySelectorAll('${codeButtons}')[0].click()`);
        await page.evaluate(`document.querySelectorAll('${codeButtons}')[1].click()`);
        const code = await inPage<string[]>(`
        return JSON.stringify([...document.querySelectorAll('[data-part="group-codemode-code"]')].map((body) => body.textContent.replace(/\\s+/g, " ").trim()));
    `);

        assert.deepEqual(code, [
            "const plan = await read('plan.md'); await bash('ls missing');clipped",
            "Code omitted (sensitive)",
        ]);
    },
);
