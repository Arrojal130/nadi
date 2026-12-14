import {
    lastText,
    modelTexts,
    newSession,
    owner,
    say,
    scriptedModel,
    showSessions,
    until,
    work as fixtureFolder,
} from "../../helpers.ts";
import { MOUSE, real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";

const held = new Map<string, PromiseWithResolvers<void>>();
const ui = uiFixture({
    args: [...MOUSE, "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
    model: scriptedModel(
        async (request, options) => {
            const { text } = lastText(request as never);
            const gate = held.get(text);
            const signal = options?.signal;

            if (gate && signal && !signal.aborted) {
                await Promise.race([gate.promise, once(signal, "abort")]);
            }

            return fauxAssistantMessage([
                fauxText(`echo: ${text}\n\n[Reference](https://example.com)`),
            ]);
        },
        { pace: false },
    ),
});
const wide = { width: 1440, height: 900, scale: 1, mobile: false };
const narrow = { ...wide, width: 1024 };
const ids: ConversationId[] = [];
const pane = (id: ConversationId) => `.session-pane[data-id="${id}"]`;
const row = (id: ConversationId) => `.sidebar .session-row[data-id="${id}"]`;
const box = (id: ConversationId) => `${pane(id)} .composer textarea`;
const stop = (id: ConversationId) => `${pane(id)} button[aria-label="Stop"]`;
const tabs = '[role="tablist"][aria-label="Panes"]';
const click = (selector: string) => ui.page.click({ selector });
const tap = (selector: string) =>
    ui.page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const see = async (selector: string) => assert.ok(await ui.page.waitFor({ selector }), selector);
const stored = () => ui.inPage<number[]>('return localStorage.getItem("nadi.panes.v1");');

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    for (const title of ["Atlas", "Boreal", "Cirrus", "Delta", "Echo"]) {
        const id = await newSession(ui.app);

        ids.push(id);
        await ui.app.commands.updateSession(id, owner(ui.app), { title });
    }
});

async function openAtlas() {
    const a = ids[0];

    assert.ok(a);
    await ui.page.setViewport(wide);
    await ui.page.evaluate(
        'localStorage.removeItem("nadi.panes.v1"); localStorage.removeItem("nadi.panes.v2")',
    );
    await ui.page.navigate(`${ui.base}/s/${a}`);
    await showSessions(ui.page);
    await see(".pane .composer textarea");
}

async function openFromRow(id: ConversationId) {
    const selector = `${row(id)} button[aria-label="Open to the side"]`;

    await see(row(id));
    await ui.page.hover({ selector: `${row(id)} .session` });
    await click(selector);
}

function work(id: ConversationId, text: string) {
    const gate = Promise.withResolvers<void>();

    held.set(text, gate);

    return { done: say(ui.app, id, text), release: gate.resolve };
}

test("inactive Send, Stop and Esc stay in their rooms; only activation reads", real, async () => {
    const [a, b] = ids;

    assert.ok(a && b);
    await openAtlas();
    await openFromRow(b);
    await see(box(b));
    await ui.page.type({ selector: box(b) }, "Boreal only");
    await click(`${pane(b)} button[aria-label="Send"]`);
    await see(`${pane(b)} .transcript a`);
    await see(`${pane(a)}[data-active]`);
    assert.match((await modelTexts(ui.app, b)).join(" "), /Boreal only/);
    assert.doesNotMatch((await modelTexts(ui.app, a)).join(" "), /Boreal only/);

    await see(`${row(b)}.unseen`);
    await click(`${pane(b)} .scroller`);
    await see(`${pane(b)}[data-active]`);
    await tap(`${pane(a)} .session-pane-title`);
    await see(`${pane(a)}[data-active]`);
    assert.equal(await ui.page.evaluate(`!!document.querySelector('${row(b)}.unseen')`), "false");

    const aRun = work(a, "Keep Atlas running");
    const bRun = work(b, "Stop Boreal only");

    try {
        await see(stop(a));
        await see(stop(b));
        await ui.page.evaluate(`document.querySelector('${pane(b)} .transcript a').focus()`);
        await ui.page.press("Escape");
        await ui.page.press("Escape");
        const prompt = "Press Esc again to stop Pi.";

        await ui.page.evaluate(`document.querySelector('${box(a)}').focus()`);
        await ui.page.press("Escape");
        assert.ok(await ui.page.waitFor({ text: prompt }));
        await tap(`${pane(b)} .session-pane-title`);
        assert.equal(
            await ui.inPage<boolean>(`
            const { store } = await import("/sessions/stream/store.js");
            return JSON.stringify(store.state.notices.some(({ message }) => message === "${prompt}"));
        `),
            false,
            "navigation clears the old arm, not just its timer",
        );
        await see(`${pane(b)}[data-active] button[aria-label="Stop"]`);
        await ui.page.evaluate(`document.querySelector('${box(b)}').focus()`);
        await ui.page.press("Escape");
        assert.ok(await ui.page.waitFor({ text: prompt }), "the first Esc in B only arms B");
        await tap(`${pane(a)} .session-pane-title`);
        await click(stop(b));
        await until(
            async () =>
                (await ui.page.evaluate(`!document.querySelector('${stop(b)}')`)) === "true",
            "Boreal stopped",
        );
        await see(stop(a));
    } finally {
        aRun.release();
        bRun.release();
        await Promise.all([aRun.done, bRun.done]);
    }

    assert.match((await modelTexts(ui.app, a)).join(" "), /echo: Keep Atlas running/);
    assert.doesNotMatch((await modelTexts(ui.app, b)).join(" "), /echo: Stop Boreal only/);
    const running = work(b, "Finish after close");

    try {
        await see(stop(b));
        await click(`${pane(b)} .pane-close`);
        assert.deepEqual(await stored(), [a]);
    } finally {
        running.release();
        await running.done;
    }

    assert.match((await modelTexts(ui.app, b)).join(" "), /echo: Finish after close/);
});

test("switching panes keeps both chats mounted without refreshing Sessions", real, async () => {
    const [a, b] = ids;

    assert.ok(a && b);
    await say(ui.app, a, "Atlas history");
    await say(ui.app, b, "Boreal history");
    await openAtlas();
    await openFromRow(b);
    await see(box(b));
    // Let the list's 400 ms broadcast for opening a pane settle before measuring focus alone.
    await new Promise((resolve) => setTimeout(resolve, 600));
    const before = await ui.inPage<{ kept: boolean; revision: number; sessionsFetches: number }>(`
        const { store } = await import('/sessions/stream/store.js');
        const panes = [...document.querySelectorAll('.session-pane')];
        const boxes = panes.map(pane => pane.querySelector('textarea'));
        panes.forEach(pane => pane.querySelector('.transcript').setAttribute('data-test-kept', ''));
        performance.clearResourceTimings();
        const fetch = window.fetch;
        window.paneHandoffs = [];
        window.fetch = (url, options) => {
            if (url === '/api/focus' || url === '/api/watch') {
                const body = JSON.parse(options.body);
                for (const { conversationId, have } of body.rooms ?? [body]) {
                    window.paneHandoffs.push([url, conversationId, typeof have === 'string']);
                }
            }
            return fetch(url, options);
        };
        window.paneSnapshot = () => JSON.stringify({
            // Every received sessions SSE event increments this revision.
            revision: store.state.sessionsRevision,
            sessionsFetches: performance.getEntriesByType('resource').filter(entry =>
                new URL(entry.name).pathname === '/api/sessions').length,
            kept: panes.length === 2 && panes.every((pane, i) => pane.isConnected &&
                pane.querySelector('.transcript[data-test-kept]') && boxes[i] &&
                boxes[i] === pane.querySelector('textarea')),
        });
        return window.paneSnapshot();
    `);

    assert.equal(before.kept, true);

    for (const [incoming, outgoing] of [
        [b, a],
        [a, b],
    ] as const) {
        await click(`${pane(incoming)} .session-pane-title`);
        await see(`${pane(incoming)}[data-active] .composer textarea`);
        await new Promise((resolve) => setTimeout(resolve, 600));
        assert.deepEqual(await ui.inPage("return window.paneSnapshot();"), before);
        assert.deepEqual(await ui.inPage("return JSON.stringify(window.paneHandoffs.splice(0));"), [
            ["/api/focus", incoming, true],
            ["/api/watch", outgoing, true],
        ]);
    }

    const aRun = work(a, "Still running in Atlas");
    const bGate = Promise.withResolvers<void>();

    held.set("Still scoped to Boreal", bGate);

    try {
        await see(stop(a));
        await ui.page.type({ selector: box(b) }, "Still scoped to Boreal");
        await click(`${pane(b)} button[aria-label="Send"]`);
        await see(stop(b));
        await click(stop(b));
        await until(
            () => ui.inPage(`return JSON.stringify(!document.querySelector('${stop(b)}'));`),
            "Boreal stopped",
        );
        await see(stop(a));
    } finally {
        aRun.release();
        bGate.resolve();
        await aRun.done;
        held.delete("Still scoped to Boreal");
    }
});

test("activating a pane moves keyboard focus and scopes starters", real, async () => {
    const [a, b] = ids;

    assert.ok(a && b);
    await openAtlas();
    await openFromRow(b);
    await see(box(b));
    await ui.page.evaluate(`document.querySelector('${box(a)}').focus()`);
    await tap(`${pane(b)} .session-pane-title`);
    await see(`${pane(b)}[data-active] .composer textarea`);
    assert.equal(
        await ui.inPage<boolean>(
            `return JSON.stringify(document.activeElement === document.querySelector('${box(b)}'))`,
        ),
        true,
        "activating B moves focus from A's textarea to B's textarea",
    );
    await ui.page.type({ selector: box(b) }, "Keep Boreal draft");
    await ui.page.evaluate(
        `document.dispatchEvent(new CustomEvent("nadi:compose", { detail: { id: ${Number(a)}, text: "Start a session to " } }))`,
    );
    assert.deepEqual(
        await ui.inPage<[string, string]>(
            `return JSON.stringify([document.querySelector('${box(b)}').value, document.querySelector('${box(a)}').value])`,
        ),
        ["Keep Boreal draft", "Start a session to "],
    );
});

async function launchBeside(shortcut: string, query: string, enter: string) {
    await ui.page.press(shortcut);
    await see(".launcher input:focus");
    const prefix = shortcut === "Control+Shift+O" ? "@" : "";

    assert.equal(await ui.page.evaluate('document.querySelector(".launcher input").value'), prefix);
    await ui.page.type({ selector: ".launcher input" }, `@${query}`);
    await ui.page.press(enter);
}

async function dropBeside(id: ConversationId) {
    await see(row(id));
    await ui.page.evaluate(`
        const source = document.querySelector('${row(id)} .session');
        const target = document.querySelector('.pane-mosaic, .pane > .scroller');
        const dataTransfer = new DataTransfer();
        source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }));
        target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer }));
        window.finishPaneDrag = () => {
            target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
            source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
            delete window.finishPaneDrag;
        };
    `);
    await see(".pane-drop-zone");
    await ui.page.evaluate("window.finishPaneDrag();");
}

async function captureThemes(width: number) {
    const path = process.env.NADI_PANE_CAPTURES;

    if (!path) {
        return;
    }

    for (const theme of ["violet", "flexoki-light"]) {
        await ui.page.evaluate(
            `(await import('/appearance/theme.js')).setPrefs({ theme: '${theme}' })`,
        );
        await see(`html[data-colors="${theme}"]`);
        const shot = await ui.page.screenshot();

        writeFileSync(join(path, `${theme}-${width}.jpg`), Buffer.from(shot.data, "base64"));
    }
}

test(
    "four ordered panes restore, refuse a fifth, and switch to tabs when too narrow",
    real,
    async () => {
        const [a, b, c, d, e] = ids;

        assert.ok(a && b && c && d && e);
        await openAtlas();
        await dropBeside(b);
        await see(box(b));
        await launchBeside("Control+K", "Cirrus", "Control+Enter");
        await see(box(c));
        await launchBeside("Control+Shift+O", "Delta", "Enter");
        await see(box(d));
        await openFromRow(e);
        assert.ok(await ui.page.waitFor({ text: "You can open up to 4 panes." }));
        assert.deepEqual(await stored(), [a, b, c, d]);
        await ui.page.evaluate(
            `localStorage.removeItem('nadi.panes.v2'); localStorage.setItem('nadi.panes.v1', '${JSON.stringify([a, b, c, 99999, d])}')`,
        );

        await ui.page.navigate(`${ui.base}/s/${a}`);
        await see(box(d));
        assert.deepEqual(await stored(), [a, b, c, d]);
        assert.deepEqual(
            await ui.inPage<number[]>(
                'return JSON.stringify([...document.querySelectorAll(".session-pane")].map((pane) => Number(pane.dataset.id)));',
            ),
            [a, b, c, d],
        );

        if (process.env.NADI_PANE_CAPTURES) {
            await ui.page.type({ selector: box(a) }, "Review the next milestone");
            await ui.page.type({ selector: box(b) }, "Draft a summary");
        }

        await captureThemes(wide.width);

        await ui.page.setViewport(narrow);
        await see(`${tabs} [aria-selected="true"]`);
        assert.equal(
            await ui.page.evaluate(
                `getComputedStyle(document.querySelector('${pane(b)}')).display`,
            ),
            "none",
        );
        await click(`${tabs} #session-panes-tab-${b}`);
        await see(`${pane(b)}[data-active] .composer textarea`);
        await captureThemes(narrow.width);

        await ui.page.setViewport(VIEWPORTS.mobile);
        await see('nav[aria-label="Open chats"]');
        assert.equal(await ui.page.evaluate(`document.querySelectorAll('${tabs}').length`), "0");
    },
);

test("voice shortcuts, recording and Send stay with their composer", real, async (t) => {
    const [a, b] = ids;

    assert.ok(a && b);
    const service = createServer(async (req, res) => {
        for await (const _ of req) {
            // Consume the fake microphone payload.
        }

        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ text: "Dictated in Boreal" }));
    });

    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    t.after(() => {
        service.closeAllConnections();
        service.close();
    });
    const { port } = service.address() as { port: number };

    await ui.app.setFunctionModel(
        owner(ui.app),
        "transcriptionBaseUrl",
        `http://127.0.0.1:${port}/v1`,
    );
    await openAtlas();
    await openFromRow(b);
    await see(box(b));
    await ui.page.evaluate("document.activeElement.blur()");
    await ui.page.press("Alt+V");
    await see(`${pane(a)} .mic-button.listening`);
    await ui.page.type({ selector: box(b) }, "Plain Boreal message");
    await ui.page.press("Escape");
    await click(`${pane(b)} button[aria-label="Send"]`);
    assert.ok(await ui.page.waitFor({ text: "echo: Plain Boreal message" }));
    await see(`${pane(a)} .mic-button.listening`);
    await tap(`${pane(a)} button[aria-label="Discard recording"]`);

    await ui.page.evaluate(`document.querySelector('${box(b)}').focus()`);
    await ui.page.press("Alt+V");
    await see(`${pane(b)} .mic-button.listening`);
    await until(
        () =>
            ui.inPage<boolean>(
                `return JSON.stringify(Number(document.querySelector('${pane(b)} .voice-timer').textContent.split(':').at(-1)) >= 2);`,
            ),
        "two seconds of fake audio",
    );
    await click(`${pane(b)} button[aria-label="Send"]`);
    assert.ok(await ui.page.waitFor({ text: "echo: Dictated in Boreal" }));
    assert.match((await modelTexts(ui.app, b)).join(" "), /Dictated in Boreal/);
    assert.doesNotMatch(
        (await modelTexts(ui.app, a)).join(" "),
        /Dictated in Boreal|Plain Boreal message/,
    );
});

test("inactive @ suggestions come from that pane's folder", real, async () => {
    const a = ids[0];
    const folder = join(fixtureFolder, "..", "pane-mentions-b");

    assert.ok(a);
    mkdirSync(folder);
    writeFileSync(join(fixtureFolder, "pane-scope-atlas.txt"), "");
    writeFileSync(join(folder, "pane-scope-boreal.txt"), "");
    const b = await newSession(ui.app, folder);

    await openAtlas();
    await openFromRow(b);
    await see(box(b));
    await ui.page.type({ selector: box(b) }, "@pane-scope");
    const names = `${pane(b)} .file-option .file-name`;

    await see(names);
    assert.deepEqual(
        await ui.inPage<string[]>(`
        return JSON.stringify([...document.querySelectorAll('${names}')].map((node) => node.textContent.trim()));
    `),
        ["pane-scope-boreal.txt"],
    );
    assert.equal(await ui.page.evaluate("location.pathname"), `/s/${a}`);
});

test("a Group room opens as a route, not a desktop pane", real, async () => {
    const [a, b] = ids;

    assert.ok(a && b);
    const me = owner(ui.app);
    const bot = (name: string) =>
        ui.app.bots.create(me, { name, kind: "host", folder: fixtureFolder });
    const [first, second] = await Promise.all([bot("Group Pane One"), bot("Group Pane Two")]);
    const group = await ui.app.groups.create(me, {
        name: "Pane eligibility",
        members: [first.bot.id, second.bot.id],
    });

    await ui.app.groups.send(me, group.id, {
        text: "Open the group room",
        mentions: [first.bot.id],
    });
    const room = () =>
        Object.entries(ui.app.sessionCatalogue()).find(
            ([, meta]) => meta.groupRoom?.groupId === group.id,
        );

    await until(() => room() !== undefined, "Group room created");
    const id = Number(room()?.[0]) as ConversationId;

    await openAtlas();
    await tap('.sidebar [data-tab="recent"]');
    await tap('.sidebar [data-lens="all"]');
    await openFromRow(b);
    await tap('.sidebar [data-lens="groups"]');
    await see(row(id));
    assert.equal(
        await ui.page.evaluate(
            `!!document.querySelector('${row(id)} :is([aria-label="Open to the side"], [draggable="true"])')`,
        ),
        "false",
    );
    await tap(`${row(id)} .session`);
    await see(".pane > .scroller");
    assert.equal(await ui.page.evaluate("location.pathname"), `/s/${id}`);
    assert.deepEqual(await stored(), [a, b]);
});

test(
    "multi-pane hides topbar, keeps per-pane lineage independent, activates on Menu, and floats Files",
    real,
    async () => {
        const [a, b] = ids;

        assert.ok(a && b);
        const me = owner(ui.app);

        const lastEntry = async (id: ConversationId) =>
            (await ui.app.transcripts.allEntries(id, false)).findLast(
                ({ kind }) => kind === "assistant",
            )!.id;

        await say(ui.app, a, "Atlas lineage root");
        await say(ui.app, b, "Boreal lineage root");
        const forkA = (await ui.app.commands.fork(a, me, { entryId: await lastEntry(a) })).id;
        const forkB = (await ui.app.commands.fork(b, me, { entryId: await lastEntry(b) })).id;

        await ui.app.commands.updateSession(forkA, me, { title: "Atlas branch" });
        await ui.app.commands.updateSession(forkB, me, { title: "Boreal branch" });
        await openAtlas();
        await openFromRow(b);
        await see(`${pane(a)} [data-part="lineage-strip"]`);
        await see(`${pane(b)} [data-part="lineage-strip"]`);
        assert.equal(
            await ui.page.evaluate(`!document.querySelector('.topbar')`),
            "true",
            "global topbar hides in multi-pane mode",
        );
        assert.equal(
            await ui.page.evaluate(
                `Boolean(document.querySelector('${pane(a)} .pane-active-actions')) && !document.querySelector('${pane(b)} .pane-active-actions')`,
            ),
            "true",
            "only the active pane shows action icons",
        );
        await click(`${pane(b)} [data-part="lineage-strip"]`);
        await see(`${pane(b)} [data-part="lineage-popover"]`);
        assert.equal(
            await ui.page.evaluate(
                `!document.querySelector('${pane(a)} [data-part="lineage-popover"]')`,
            ),
            "true",
            "opening B's lineage leaves A's closed",
        );
        await click(`${pane(b)} .session-pane-head button[aria-label="Menu"]`);
        await see(`${pane(b)}[data-active]`);
        await see(".act-menu");
        assert.equal(
            await ui.page.evaluate(
                `document.querySelector('.act-menu .pop-card-name')?.textContent?.trim()`,
            ),
            "Boreal",
            "Menu opened for pane B, not A",
        );
        await ui.page.press("Escape");
        await ui.page.press("Alt+E");
        await see(".layout.multi-pane.filing > .files-tile");
        assert.equal(
            await ui.page.evaluate(`
            const files = getComputedStyle(document.querySelector('.files-tile')).position;
            const visible = [...document.querySelectorAll('.session-pane')].every(
                (el) => getComputedStyle(el).display !== 'none',
            );
            JSON.stringify(files === 'fixed' && visible);
        `),
            "true",
            "Files floats over the right edge without collapsing splits",
        );
        await ui.page.press("Alt+E");
    },
);

async function dragToZone(sourceSelector: string, targetSelector: string, fx: number, fy: number) {
    await ui.page.evaluate(`
        const source = document.querySelector(${JSON.stringify(sourceSelector)});
        const target = document.querySelector(${JSON.stringify(targetSelector)});
        const rect = target.getBoundingClientRect();
        const clientX = rect.left + rect.width * ${fx};
        const clientY = rect.top + rect.height * ${fy};
        const dataTransfer = new DataTransfer();
        source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }));
        target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX, clientY, dataTransfer }));
        target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientX, clientY, dataTransfer }));
        source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
    `);
}

test(
    "Herdr split tree: edge split, pointer gutter resize, and center swap preserve live rooms",
    real,
    async () => {
        const [a, b, c] = ids;

        assert.ok(a && b && c);
        await openAtlas();
        await dragToZone(`${row(b)} .session`, ".pane", 0.5, 0.9);
        await see(box(b));
        await see('.pane-split[data-axis="col"]');

        await openAtlas();
        await openFromRow(b);
        await see(box(b));
        const dragCheck = await ui.inPage<{ count: number; pill: string; tabDisplay: string }>(`
            const source = document.querySelector('${pane(b)} .pane-head-tab');
            const target = document.querySelector('${pane(a)}');
            const rect = target.getBoundingClientRect();
            const clientX = rect.left + rect.width * 0.5;
            const clientY = rect.top + rect.height * 0.5;
            const dataTransfer = new DataTransfer();
            source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }));
            target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX, clientY, dataTransfer }));
            await new Promise((r) => requestAnimationFrame(r));
            const zones = [...document.querySelectorAll('.pane-drop-zone')].filter((el) => getComputedStyle(el).display !== 'none');
            const pill = zones[0]?.querySelector('.pane-drop-pill')?.textContent?.trim() ?? '';
            source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer }));
            const tabDisplay = getComputedStyle(document.querySelector('[data-part="pane-tabs"] .pane-tab')).display;
            return JSON.stringify({ count: zones.length, pill, tabDisplay });
        `);

        assert.deepEqual(dragCheck, { count: 1, pill: "Swap panes", tabDisplay: "grid" });
        await dragToZone(`${row(c)} .session`, pane(b), 0.5, 0.9);
        await see(box(c));
        await see('.pane-split[data-axis="col"]');
        await see('[role="separator"][aria-label="Resize panes vertically"]');
        await see('[role="separator"][aria-label="Resize panes horizontally"]');

        const gutterHeight = await ui.inPage<number>(
            `return JSON.stringify(document.querySelector('.pane-gutter[data-axis="row"]').getBoundingClientRect().height);`,
        );

        assert.ok(gutterHeight > 100, `row gutter stretches vertically (${gutterHeight}px)`);
        await ui.page.evaluate(`
            const gutter = document.querySelector('.pane-gutter[data-axis="row"]');
            const rect = gutter.getBoundingClientRect();
            const midX = rect.left + rect.width / 2;
            const midY = rect.top + rect.height / 2;
            gutter.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: midX, clientY: midY }));
            window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, buttons: 1, pointerId: 1, clientX: midX + 90, clientY: midY }));
            window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, buttons: 0, pointerId: 1, clientX: midX + 90, clientY: midY }));
        `);
        const v2AfterResize = await ui.inPage<{ version: number; root: { ratio: number } }>(
            'return localStorage.getItem("nadi.panes.v2");',
        );

        assert.equal(v2AfterResize.version, 2);
        assert.ok(v2AfterResize.root.ratio > 0.53, "pointer drag widened left branch");
        await ui.page.evaluate(
            `document.querySelector('.pane-gutter[data-axis="row"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`,
        );
        const v2Reset = await ui.inPage<{ root: { ratio: number } }>(
            'return localStorage.getItem("nadi.panes.v2");',
        );

        assert.equal(v2Reset.root.ratio, 0.5, "double-click resets gutter to 50/50");
        await dragToZone(`${pane(b)} .pane-head-tab`, pane(a), 0.5, 0.5);
        await until(async () => {
            const now = await ui.inPage<number[]>(
                `return JSON.stringify([...document.querySelectorAll('.session-pane')].map((el) => Number(el.dataset.id)))`,
            );

            return now[0] === b && now[1] === a;
        }, "center drop swapped B and A");
        await see(box(a));
        await see(box(b));
        await say(ui.app, b, "Live after swap");
        assert.ok(
            await ui.page.waitFor({ text: "echo: Live after swap" }),
            "inactive swapped pane B still receives live messages without focusing",
        );
    },
);

test(
    "Herdr multi-tabs: center drop activates, Alt+1/2 isolate drafts, and middle-click closes",
    real,
    async () => {
        const [a, b, d] = [ids[0], ids[1], ids[3]];

        assert.ok(a && b && d);
        await openAtlas();
        await openFromRow(b);
        await see(box(b));
        await ui.page.type({ selector: box(a) }, "Atlas tab draft");
        await dragToZone(`${row(d)} .session`, pane(a), 0.5, 0.5);
        await see(`${pane(d)}[data-active] .composer textarea`);
        await see(`${pane(d)} button[aria-label="Close pane: Delta"]`);
        await see(`${pane(d)} button[aria-label="Close tab: Atlas"]`);
        assert.equal(await ui.page.evaluate("location.pathname"), `/s/${d}`);
        assert.equal(await ui.page.evaluate(`document.querySelector('${box(d)}').value`), "");
        assert.equal(
            await ui.page.evaluate(`document.querySelectorAll('${pane(d)} .pane-tab-item').length`),
            "2",
            "pane has 2 tabs after center drop",
        );
        await ui.page.press("Alt+1");
        await see(`${pane(a)}[data-active]`);
        assert.equal(
            await ui.page.evaluate(`document.querySelector('${box(a)}').value`),
            "Atlas tab draft",
            "switching tabs in place keeps drafts isolated by session key",
        );
        await ui.page.evaluate(`
            document.querySelector('${pane(a)} .pane-tab-item[data-tab-id="${d}"]')
                .dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 }));
        `);
        await until(
            async () =>
                (await ui.page.evaluate(
                    `document.querySelectorAll('${pane(a)} .pane-tab-item').length === 1`,
                )) === "true",
            "middle-click closed inactive tab D",
        );
    },
);
