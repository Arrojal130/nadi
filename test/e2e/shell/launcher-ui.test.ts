// Focus regressions include #62, reported by @arunsathiya: reopening must focus the native search input, and an
// action's new sheet must keep its focus when the old launcher finishes leaving.
import { newSession, owner, until, work } from "../../helpers.ts";
import { real, setMotion, signInAs, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { before, beforeEach, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { type Viewport, VIEWPORTS } from "../../../src/server/browser/viewport.ts";

const INPUT = ".launcher input";
const TITLES = ["Alpha notes", "Alpha release"];

const ui = uiFixture();
const sessions: ConversationId[] = [];
let { app, base, page } = ui;

const inPage = async <T>(script: string): Promise<T> =>
    JSON.parse(await page.evaluate(script)) as T;

const see = (script: string, what: string) =>
    until(async () => await inPage<boolean>(script), what);
const focused = () =>
    inPage<boolean>(
        `return JSON.stringify(document.activeElement === document.querySelector(${JSON.stringify(INPUT)}))`,
    );
const value = () =>
    inPage<string>(`return JSON.stringify(document.querySelector(${JSON.stringify(INPUT)}).value)`);

const settle = () =>
    page.evaluate(`
        await Promise.all(document.getAnimations()
            .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
            .map((animation) => animation.finished.catch(() => {})));
        for (let frame = 0; frame < 3; frame++) {
            await new Promise((resolve) => requestAnimationFrame(resolve));
        }
    `);

async function home(viewport: Viewport = VIEWPORTS.desktop, session = false): Promise<void> {
    await page.setViewport(viewport);
    await page.navigate(`${base}/${session ? `s/${sessions[0]}` : ""}`);
    await see(
        `
        const { store } = await import("/sessions/stream/store.js");

        return JSON.stringify(store.state.sessions.length === ${TITLES.length} &&
            ( ${session} ? document.querySelector(".composer textarea") !== null :
                document.querySelector(".home-list") !== null));
    `,
        "the isolated session list",
    );
    await settle();
}

async function open(): Promise<void> {
    await page.press("Control+K");
    await until(focused, "the launcher's native input focused");
    await settle();
}

/** Use an input event for replacement, not key aliases which the launcher intentionally intercepts. */
async function search(text: string): Promise<void> {
    await page.evaluate(`
        const input = document.querySelector(${JSON.stringify(INPUT)});

        input.value = ${JSON.stringify(text)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
    `);
    await see(
        `return JSON.stringify(document.querySelector(${JSON.stringify(INPUT)}).value === ${JSON.stringify(text)})`,
        "the new query rendered",
    );
    await settle();
}

async function closed(): Promise<void> {
    await see(
        `return JSON.stringify(document.querySelector(".launcher") === null)`,
        "the launcher removed",
    );
}

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    ({ app, page, base } = ui);

    for (const [index, title] of TITLES.entries()) {
        const cwd = join(work, `project-${index}`);

        mkdirSync(cwd);
        const id = await newSession(app, cwd);

        sessions.push(id);
        await app.commands.updateSession(id, owner(app), {
            title,
        });
    }
});

// Reduced motion, the fixture's default, closes a layer at once: the tests of what a closing layer leaves behind turn
// its leaving on just before the close.
beforeEach(() => setMotion(ui.page, false));

test("open resets query and focus", real, async () => {
    await home(VIEWPORTS.desktop, true);
    await page.evaluate(`document.querySelector('.composer textarea').focus()`);
    await open();

    await search("@ alpha");
    await page.press("ArrowDown");
    // Opening and searching need no motion; the launcher's leaving, which this reopens in, does.
    await setMotion(ui.page, true);
    await page.evaluate(`
        const { store } = await import('/sessions/stream/store.js');

        // Observe the inert leaving node and reopen within the page, not over two CDP round trips. Not in an awaited
        // evaluation either: on a loaded machine Chromium can drop one pending across the history step closing makes.
        window.reopenedWhileLeaving = false;
        const observer = new MutationObserver(() => {
            if (document.querySelector('.launcher-overlay')?.inert === true) {
                observer.disconnect();
                store.set({ launcher: true });
                window.reopenedWhileLeaving = true;
            }
        });

        observer.observe(document.body, { subtree: true, childList: true, attributes: true });
        store.set({ launcher: false });
    `);
    await see(
        `return JSON.stringify(window.reopenedWhileLeaving)`,
        "the leaving state observed and the launcher reopened",
    );

    await until(focused, "reopened launcher focused");
    await settle();
    assert.equal(await value(), "", "leaving reopen resets query");
    assert.equal(
        await inPage<boolean>(
            `return JSON.stringify(document.querySelector('.launcher-overlay').inert)`,
        ),
        false,
    );

    await page.press("Escape");
    await closed();
    await see(
        `return JSON.stringify(document.activeElement === document.querySelector('.composer textarea'))`,
        "Escape restores composer focus after launcher cleanup",
    );
});

test(
    "New session opens the folder sheet and its final focus is not stolen by launcher cleanup",
    real,
    async () => {
        await home(VIEWPORTS.desktop, true);
        await page.evaluate(`document.querySelector('.composer textarea').focus()`);
        await open();
        await search("> new session");
        // The launcher leaves with its motion as the sheet comes in: what the focus must survive.
        await setMotion(ui.page, true);
        await page.press("Enter");
        await see(
            `return JSON.stringify((await import('/sessions/stream/store.js')).store.state.sheet?.type === 'cwd' && document.querySelector('.sheet-host:not(.leaving) .sheet') !== null)`,
            "the New session folder sheet",
        );
        await closed();
        await settle();
        assert.equal(
            await inPage<boolean>(`
        const sheet = document.querySelector('.sheet-host:not(.leaving) .sheet');

        return JSON.stringify(sheet === document.activeElement || sheet.contains(document.activeElement));
    `),
            true,
            "the folder sheet retains focus after the leaving launcher unmounts",
        );
        await page.evaluate(`(await import('/sessions/stream/store.js')).closeSheet()`);
        await settle();
    },
);

// Last: it starts a session, and home() counts them. PR #92 by @elithecho.
test(
    "a favorite folder shows while the launcher is open and starts a session there",
    real,
    async () => {
        const folder = join(work, "project-1");

        await home();
        await open();
        await search("> project-1");
        await page.evaluate(
            `(await import('/sessions/stream/store.js')).api('folder-favorites', { path: ${JSON.stringify(folder)}, starred: true })`,
        );
        await see(
            `return JSON.stringify(!!document.querySelector('.launcher-item.on')?.textContent.includes('project-1'))`,
            "the favorite's action",
        );
        await page.press("Enter");
        await see(
            `const { store } = await import('/sessions/stream/store.js');

        return JSON.stringify(store.state.view.agent?.cwd === ${JSON.stringify(folder)} && !store.state.sheet);`,
            "a session in the favorite, without the folder picker",
        );
    },
);

// Last too: it starts a session. Issue #96, reported by @poncardasm: New never used the folder you were in.
test("New session here starts in the open session's folder", real, async () => {
    const folder = join(work, "project-0");

    await page.navigate(`${base}/s/${sessions[0]}`);
    await see(
        `const { store } = await import('/sessions/stream/store.js');

        return JSON.stringify(store.state.view.agent?.cwd === ${JSON.stringify(folder)} && !store.state.sheet);`,
        "the session in project-0",
    );
    await settle();

    // New itself opens the picker there, with no walking to the folder.
    await page.press("Alt+n");
    // The picker shows a folder under the home folder as ~/… (shortPath): a test folder can be there too.
    await see(
        `const { store } = await import('/sessions/stream/store.js');
        const shown = document.querySelector('.fp-target .mono')?.textContent;
        const folder = ${JSON.stringify(folder)};
        const home = store.state.server?.home;

        return JSON.stringify(
            shown === folder ||
                (home !== undefined && folder.startsWith(home + "/") && shown === "~" + folder.slice(home.length)),
        );`,
        "the New session picker at the session's folder",
    );
    await page.evaluate(`(await import('/sessions/stream/store.js')).closeSheet()`);
    await settle();

    // And the launcher starts there, without the picker.
    await open();
    await search("> new session here");
    await page.press("Enter");
    await see(
        `const { store } = await import('/sessions/stream/store.js');

        return JSON.stringify(store.state.view.agent?.cwd === ${JSON.stringify(folder)} &&
            store.state.sessions.filter((session) => session.cwd === ${JSON.stringify(folder)}).length === 2 &&
            !store.state.sheet);`,
        "a session in the same folder, without the folder picker",
    );
});

async function manageGroupMembers(botId: string) {
    const dialog = '[role="dialog"][aria-label="Members"]';
    const events = (text: string) => `return JSON.stringify(
        [...document.querySelectorAll('.group-roster-event')].some((line) => line.textContent === ${JSON.stringify(text)})
    )`;

    await page.evaluate(`document.querySelector(".group-thread-head .group-more-btn").click()`);
    await see(
        `return JSON.stringify(document.querySelector('.group-more-menu') !== null)`,
        "group options menu opened",
    );
    await page.evaluate(`
        [...document.querySelectorAll('.group-more-menu [role="menuitem"]')].find((button) => button.textContent.trim() === 'Members').click();
    `);
    await see(
        `return JSON.stringify(document.querySelector('${dialog} [aria-label="Remove Planner"]')?.disabled)`,
        "removing at two is disabled",
    );
    await page.evaluate(`
        const sheet = document.querySelector('${dialog}');
        const select = sheet.querySelector('select');

        select.value = ${JSON.stringify(botId)};
        select.dispatchEvent(new Event('change', { bubbles: true }));
        [...sheet.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Join with summary').click();
    `);
    await page.evaluate(
        `document.querySelector('${dialog} button[form="group-add-member"]').click()`,
    );
    await see(events("Added Ops (with summary)"), "an add roster status, not a chat bubble");
    await page.evaluate(`document.querySelector('${dialog} [aria-label="Remove Ops"]').click()`);
    await see(events("Removed Ops"), "a remove roster status");
    await page.press("Escape");
    await see(
        `return JSON.stringify(!document.querySelector('${dialog}') &&
        document.activeElement?.getAttribute('aria-label') === 'Group options')`,
        "Members closes and restores focus",
    );
}

test("Groups opens by name for the owner, not a guest", real, async () => {
    const rail = 'button[data-rail="groups"]';
    const tool = '[data-tool="groups"]';
    const back = '.group-thread-head button[aria-label="Back"]';
    const has = (selector: string) =>
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`;
    const tap = (selector: string) =>
        page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const exit = () =>
        see(`return JSON.stringify(!document.querySelector('${tool}'))`, "left Groups");

    for (const name of ["Planner", "Reviewer"]) {
        await app.bots.create(owner(app), { name, kind: "host", folder: work });
    }

    const members = app.bots.list().map(({ bot }) => bot.id);

    await app.groups.create(owner(app), { name: "Planning room", members });
    await app.bots.create(owner(app), { name: "Ops", kind: "host", folder: work });
    const ops = app.bots.list().find(({ bot }) => bot.name === "Ops")!.bot.id;

    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/`);
    await see(has('.home-list [role="tab"][aria-label="Bots"]'), "mobile Bots tab");
    assert.equal(await inPage(has(`.home-list ${rail}`)), false);
    await tap('.home-list [role="tab"][aria-label="Bots"]');
    await see(has('.home-list [data-part="sidebar-group-row"]'), "group listed in unified sidebar");
    await tap('.home-list [data-part="sidebar-group-row"]');
    await see(has(back), "open room");
    await manageGroupMembers(ops);
    await tap(back);
    await exit();
    await see(has('.home-list [data-part="sidebar-group-row"]'), "returned to unified sidebar");
    await tap('.home-list [data-part="sidebar-group-row"]');
    await see(has(back), "reopened room");
    await page.evaluate("history.back()");
    await exit();

    await page.setViewport(VIEWPORTS.desktop);
    await open();
    await search("> groups");
    await page.press("Enter");
    await see(has(`${tool} .group-thread-head`), "desktop group thread opened directly");
    assert.equal(await inPage(has(`${tool} .groups-list-col`)), false);
    await tap(`${tool} button[aria-label="Close"]`);
    await exit();

    const guest = app.config.addUser("Guest", "guest");

    page = await ui.browsers.open(2);
    await signInAs(page, base, guest.token);
    await see(
        has('button[aria-label="You and settings"][title="Guest · guest"]'),
        "signed in as a guest",
    );
    assert.equal(await inPage(has(rail)), false);
    await open();
    await search("> groups");
    assert.equal(
        await inPage(`return JSON.stringify([...document.querySelectorAll('.launcher-title')]
            .some((row) => row.textContent === 'Groups'))`),
        false,
    );
});
