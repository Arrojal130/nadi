import { until } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const ui = uiFixture();
const inStore = (code: string) =>
    ui.page.evaluate(`const s = await import("/sessions/stream/store.js"); ${code}`);

test(
    "Settings lists the regrouped tree, and Chats & sidebar saves a moved preference",
    real,
    async () => {
        await ui.ready;
        await ui.page.navigate(`${ui.base}/`);
        await inStore(`s.openSettings("chats")`);
        assert.ok(await ui.page.waitFor({ selector: '.settings-page[data-page="chats"]' }));

        const nav = await ui.inPage<string[][]>(
            `return JSON.stringify([...document.querySelectorAll(".settings-nav-section")].map((section) => [section.querySelector(".settings-nav-group").textContent, ...[...section.querySelectorAll(".settings-nav-item")].map((item) => item.dataset.page)]))`,
        );
        const titles = nav.map(([title]) => title);

        assert.deepEqual(titles.slice(0, 3), ["You", "Models", "Usage"]);
        assert.deepEqual(nav[0]!.slice(1, 3), ["appearance", "chats"]);
        assert.equal(
            nav
                .flat()
                .some((id) => id === "running" || id === "shortcuts" || id === "function-models"),
            false,
        );

        // Reasoning is a draft: nothing is sent until Save.
        await ui.page.evaluate(
            `document.querySelector('[data-setting="showThinking"] button[role="switch"]')?.click()`,
        );
        assert.ok(await ui.page.waitFor({ selector: ".settings-savebar" }));
        assert.notEqual(ui.app.config.uiPrefs?.showThinking, true);
        await ui.page.evaluate(
            `document.querySelector(".settings-savebar .button.primary").click()`,
        );
        await until(() => ui.app.config.uiPrefs?.showThinking === true, "the saved preference");
        // Settings keeps the page while its save is still settling in the browser.
        await until(
            () =>
                ui.inPage<boolean>(
                    `!document.querySelector('.settings-savebar:not([data-state="saved"])')`,
                ),
            "the save settled",
        );

        // A page that moved still opens from its old id.
        await inStore(`s.openSettings("title-model")`);
        assert.ok(await ui.page.waitFor({ selector: '.settings-page[data-page="task-models"]' }));
    },
);
