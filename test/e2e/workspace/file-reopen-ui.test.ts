// Opening a file that is already shown reads it again, in the sheet and in the Files tile (issue 187): the text on screen
// is the file's current text, not the text of the first read.
import { newSession, owner, root, scriptedModel, until, work } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";

const notes = join(work, "reopen-notes.txt");

const ui = uiFixture({ model: scriptedModel(() => fauxAssistantMessage([fauxText("ok")])) });
const { inPage } = ui;

/** Wait until a script in the page returns true. */
const see = (script: string, what: string, timeoutMs = 10_000) =>
    until(async () => (await inPage<boolean>(script)) === true, what, timeoutMs);

/** Wait until the open viewer's lines say `text`. */
const shows = (text: string) =>
    see(
        `return JSON.stringify(document.querySelector(".file-view")?.textContent.includes(${JSON.stringify(text)}) === true)`,
        `the viewer to show ${text}`,
    );

/** A session page at the given size. */
async function opened(viewport: (typeof VIEWPORTS)[keyof typeof VIEWPORTS]) {
    const { app, base, page } = ui;
    const id = await newSession(app);

    await page.setViewport(viewport);
    await page.navigate(`${base}/s/${id}`);
    await see(
        `return JSON.stringify(document.querySelector(".composer textarea") !== null)`,
        "the session",
    );
}

const click = (selector: string, text?: string) =>
    see(
        `const button = [...document.querySelectorAll(${JSON.stringify(selector)})].find(
            (each) => !each.disabled && !each.closest('.leaving, [inert]') &&
                (${text === undefined} || each.textContent.trim() === ${JSON.stringify(text)})
        );
        button?.click();
        return JSON.stringify(Boolean(button));`,
        text ?? selector,
    );

const activeBotSheet = ".sheet-host:not(.leaving):not([inert]) .bot-sheet";

async function saveWorkspaceDraft(path: string) {
    await see(
        `const input = document.querySelector(${JSON.stringify(`${activeBotSheet} [aria-label="Workspace path"]`)});
        if (!input) { return "false"; }
        input.value = ${JSON.stringify(path)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return "true";`,
        "edit the workspace through its form",
    );
    await click(`${activeBotSheet} .sheet-actions button`, "Save");
}

async function waitForBotSheetClosed() {
    await see(
        `const { store } = await import('/sessions/stream/store.js');
        return JSON.stringify(store.state.sheet === null && !document.querySelector('.sheet-host .bot-sheet'));`,
        "the bot sheet to close and unmount",
    );
}

const inspectWorkspace = `const { store, viewSynced } = await import('/sessions/stream/store.js');
const snapshot = () => {
    const { sheet, conversationId, view, filesOpen, filesTab, filesTarget } = store.state;
    const panel = document.querySelector('[data-part="files-panel"]');
    const viewer = panel?.querySelector('.ft-view:not(.ft-empty)');
    return {
        sheet: sheet && { type: sheet.type, id: sheet.id }, conversationId, viewId: view.conversation?.id,
        route: location.pathname, sheetHost: document.querySelector('.sheet-host')?.className ?? null,
        synced: viewSynced(conversationId), onHost: view.agent?.onHost ?? null,
        filesOpen, filesTab, filesTarget,
        panel: panel && { className: panel.className, inert: panel.inert, root: panel.querySelector('.files-root')?.title },
        viewer: viewer ? { path: viewer.querySelector('.ft-view-name')?.title, inert: viewer.inert } : null,
    };
};`;

async function openWorkspaceFolder(edit: string, id: number, folder: string) {
    let lastClick: unknown;

    try {
        await click(edit);
        await until(async () => {
            const attempt = await inPage<{ clicked: boolean; queued: boolean }>(`${inspectWorkspace}
                const before = snapshot();
                const buttons = [...document.querySelectorAll('.bot-sheet button')].filter(
                    (each) => each.textContent.trim() === 'Open workspace in Files'
                );
                const button = buttons.find((each) => each.closest(${JSON.stringify(activeBotSheet)}) &&
                    !each.disabled && !each.closest('.leaving, [inert]'));
                const match = button ?? buttons[0];
                const node = match && { tag: match.tagName, label: match.textContent.trim(), disabled: match.disabled,
                    host: match.closest('.sheet-host')?.className, inert: Boolean(match.closest('[inert]')) };
                const clicked = Boolean(button && before.sheet?.type === 'bot' && before.sheet.id === ${id} &&
                    before.conversationId === ${id});
                if (clicked) { button.click(); }
                const target = store.state.filesTarget;
                const queued = target?.workspace === true && target.path === ${JSON.stringify(folder)};
                return JSON.stringify({ clicked, queued, node, before, target });`);

            lastClick = attempt;

            if (attempt.clicked) {
                assert.equal(attempt.queued, true, "workspace click must queue the exact folder");
            }

            return attempt.clicked;
        }, "the active bot sheet's Open workspace in Files button");
        await see(
            `${inspectWorkspace} const state = snapshot();
            return JSON.stringify(state.filesOpen && state.conversationId === ${id} && !state.panel?.inert &&
                state.filesTarget === null && !state.viewer?.inert && state.viewer?.path === ${JSON.stringify(folder)});`,
            "the workspace folder in Files",
        );
    } catch (error) {
        const end = await inPage(`${inspectWorkspace} return JSON.stringify(snapshot());`).catch(
            (failure: unknown) => String(failure),
        );

        throw new Error(`${String(error)}; workspace open: ${JSON.stringify({ lastClick, end })}`, {
            cause: error,
        });
    }
}

async function hideFiles() {
    await inPage(`(await import("/files/files-panel.js")).setFilesOpen(false); return "null";`);
    await see(
        `return JSON.stringify(!document.querySelector('[data-part="files-panel"]'))`,
        "Files fully unmounted",
    );
}

async function openBot(id: number) {
    const { base, page } = ui;

    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/s/${id}`);
    await hideFiles();
}

before(async () => {
    await ui.ready;
    mkdirSync(work, { recursive: true });
});

test("opening the file that the sheet shows reads it again", real, async () => {
    writeFileSync(notes, "first text\n");
    await opened(VIEWPORTS.mobile);
    await inPage(
        `(await import("/shell/ui.js")).openFile(${JSON.stringify(notes)}); return "null";`,
    );
    await shows("first text");

    writeFileSync(notes, "second text\n");
    await inPage(
        `(await import("/shell/ui.js")).openFile(${JSON.stringify(notes)}); return "null";`,
    );
    await shows("second text");
});

test("opening the file that the Files tile shows reads it again", real, async () => {
    writeFileSync(notes, "tile first\n");
    await opened(VIEWPORTS.desktop);
    await inPage(
        `(await import("/files/files-panel.js")).setFilesOpen(true, "files"); return "null";`,
    );
    await see(
        `return JSON.stringify(document.querySelector(".ft-view, .files-panel, .ft-row") !== null)`,
        "the tile",
    );
    await inPage(
        `(await import("/shell/ui.js")).openFile(${JSON.stringify(notes)}); return "null";`,
    );
    await shows("tile first");

    writeFileSync(notes, "tile second\n");
    await inPage(
        `(await import("/shell/ui.js")).openFile(${JSON.stringify(notes)}); return "null";`,
    );
    await shows("tile second");
    assert.equal(
        await inPage(`return JSON.stringify(document.querySelectorAll(".file-view").length)`),
        1,
    );
});

test("mobile Files opens the saved bot workspace, not its chat folder", real, async () => {
    const { app } = ui;
    const { id } = await app.bots.create(owner(app), {
        name: "Workspace fixture",
        kind: "host",
        folder: work,
    });
    const folder = join(root, "chosen workspace:42");
    const other = await newSession(app);
    const edit = '[aria-label="Edit Workspace fixture"]';
    const back = '.ft-view:not(.leaving) [aria-label="Back to the files"]';
    const openFiles = () =>
        inPage(
            `(await import("/files/files-panel.js")).setFilesOpen(true, "files"); return "null";`,
        );

    mkdirSync(folder);
    writeFileSync(notes, "remembered chat file");
    writeFileSync(join(folder, "workspace.txt:42"), "workspace fixture content");
    await openBot(Number(id));
    await click(edit);
    await saveWorkspaceDraft(folder);
    await until(() => app.sessionMeta(id)?.bot?.workspacePath === folder, "workspace saved");
    await waitForBotSheetClosed();
    await see(
        `const { store } = await import('/sessions/stream/store.js');
        return JSON.stringify(store.state.sessions.some((session) => session.id === ${id} &&
            session.bot?.workspacePath === ${JSON.stringify(folder)}));`,
        "the saved workspace to reach the browser's bot profile",
    );

    const saved = app.sessionMeta(id)?.bot;

    await click(edit);
    await saveWorkspaceDraft(`${folder} `);
    await see(
        `const { notices, sheet } = (await import("/sessions/stream/store.js")).store.state;
        return JSON.stringify(sheet !== null && notices.some((notice) => notice.level === "error" &&
            notice.message === "A workspace directory name cannot end in whitespace."));`,
        "the bot update's workspace rejection with the edit still open",
    );
    assert.deepEqual(app.sessionMeta(id)?.bot, saved);
    await click(`${activeBotSheet} .sheet-actions button`, "Cancel");
    await waitForBotSheetClosed();

    await openFiles();
    await click(".ft-row.file", "reopen-notes.txt");
    await shows("remembered chat file");

    for (const openChild of [false, true]) {
        await hideFiles();
        await openWorkspaceFolder(edit, Number(id), folder);

        if (openChild) {
            await click(".ft-view button.list-item", "workspace.txt:42");
            await shows("workspace fixture content");
        }

        await click(back);
        await hideFiles();
        await openFiles();
        await shows("remembered chat file");
    }

    await click(back);
    await hideFiles();
    await openWorkspaceFolder(edit, Number(id), folder);
    await click(".ft-view button.list-item", "workspace.txt:42");
    await shows("workspace fixture content");
    assert.equal(app.cwdOf(id), work);
    assert.equal(app.sessionMeta(id)?.cwd, work);

    for (const next of [other, id]) {
        await inPage(
            `(await import("/sessions/stream/store.js")).navigate(${next}); return "null";`,
        );
        await see(
            `const { view, filesTarget } = (await import("/sessions/stream/store.js")).store.state;
            return JSON.stringify(view.conversation?.id === ${next} && !filesTarget &&
                document.querySelector(".files-root")?.title === ${JSON.stringify(work)} &&
                !document.querySelector(".ft-view-name"));`,
            "navigation clears the workspace viewer, including on return",
        );
    }
});

test("mobile Files refuses a host workspace in a computer chat", real, async () => {
    const { app } = ui;
    const { id } = await app.bots.create(owner(app), {
        name: "Workspace backend fixture",
        kind: "host",
        folder: work,
    });

    await app.bots.update(owner(app), id, { workspacePath: root });
    await app.commands.configure(id, owner(app), { cwd: "/home/noid/bots/workspace-fixture" });
    await openBot(Number(id));
    await click('[aria-label="Edit Workspace backend fixture"]');
    await click(".bot-sheet button", "Open workspace in Files");
    await see(
        `const { notices, filesTarget } = (await import("/sessions/stream/store.js")).store.state;
        return JSON.stringify(!filesTarget && !document.querySelector(".ft-view-name") &&
            notices.some((notice) => notice.message.startsWith("Open this workspace from a chat on this machine")));`,
        "the host workspace is refused in the computer context",
    );
});
