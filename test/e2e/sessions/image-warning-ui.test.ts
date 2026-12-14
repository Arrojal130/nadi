// Images sent to a model that cannot see them (rakazo #1996): Send asks first, "Send as files" sends them as files the
// model can open, "Change model" opens the picker, and a model that sees images is not asked about.
import { newSession, scriptedModel, until } from "../../helpers.ts";
import { real, setMotion, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { before, beforeEach, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";

const faux = scriptedModel();
const ui = uiFixture({ model: faux });
const { inPage } = ui;

// faux-2 takes text only, as many models do; faux-vision takes images.
for (const model of faux.models) {
    if (model.id === "faux-2") {
        model.input = ["text"];
    }
}

/** Session `id` open, with a one-pixel PNG dropped into its message box and uploaded. */
async function withImage(id: ConversationId, text: string): Promise<void> {
    const { base, page } = ui;

    await page.navigate(`${base}/s/${Number(id)}`);
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".composer textarea") !== null)`,
            ),
        "the message box",
        20_000,
    );
    await page.type({ selector: ".composer textarea" }, text);
    await page.evaluate(`
        const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
        const data = new DataTransfer();

        data.items.add(new File([png], "dot.png", { type: "image/png" }));
        document.querySelector(".composer").dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
        return "null";
    `);
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".composer .chip") !== null && document.querySelector(".composer .chip .spinner") === null)`,
            ),
        "the image uploaded",
        20_000,
    );
}

/** What the session's messages from the owner say, and how many images went along inline. */
async function userEntries(id: ConversationId) {
    return (await ui.app.transcripts.allEntries(id, true))
        .filter((entry) => entry.kind === "user")
        .map((entry) => {
            const user = entry as unknown as { text: string; images?: number };

            return { text: user.text, images: user.images ?? 0 };
        });
}

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    await ui.page.setViewport(VIEWPORTS.desktop);
});

// Only the picker's leaving needs motion: the next test starts with it reduced again.
beforeEach(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    await setMotion(ui.page, false);
});

test(
    "an image for a model that cannot see it asks first, and goes as a file when told to",
    real,
    async () => {
        const { app, page } = ui;
        const id = await newSession(app);

        await app.commands.configure(id, app.config.users[0]!, {
            model: { provider: "faux", modelId: "faux-2" },
            thinkingLevel: "off",
        });
        await withImage(id, "what is in this picture?");
        await page.click({ selector: '[aria-label="Send"]' });
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".image-warning") !== null)`,
                ),
            "the warning",
        );
        assert.match(
            await inPage<string>(
                `return JSON.stringify(document.querySelector(".image-warning").textContent)`,
            ),
            /faux-2 cannot see images: they go as files it can open, not look at\.\s*Send as filesChange model/,
        );
        assert.deepEqual(await userEntries(id), [], "nothing sent yet");

        // Change model opens the picker; closing it leaves the message as it was. It leaves with its animation here.
        await setMotion(page, true);
        await page.click({ selector: ".image-warning .button" });
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".model-menu") !== null)`,
                ),
            "the model picker",
        );
        await page.press("Escape");
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".model-menu") === null)`,
                ),
            "the picker to close",
        );

        // The picker leaves with an animation, and the box moves back as it goes: Send as files is pressed once it is
        // uncovered and stays where it is.
        let last = "";

        await until(async () => {
            const now = await inPage<string>(`
            const button = document.querySelector(".image-warning .link");
            const box = button.getBoundingClientRect();
            const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === button;

            return JSON.stringify(top ? \`\${box.x},\${box.y}\` : "");
        `);
            const still = now !== "" && now === last;

            last = now;
            await new Promise((resolve) => setTimeout(resolve, 150));

            return still;
        }, "the warning uncovered and still");
        await page.click({ selector: ".image-warning .link" });
        await until(async () => (await userEntries(id)).length === 1, "the message, sent");

        const [sent] = await userEntries(id);

        assert.equal(sent!.images, 0, "no image inline");
        assert.match(
            sent!.text,
            /what is in this picture\?\n\nAttached files \(saved on the server\):\n- .*dot\.png/,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector(".image-warning") === null && document.querySelector(".composer .chip") === null)`,
                ),
            "the box emptied and the warning gone",
        );
    },
);

test("a model that sees images is not asked about", real, async () => {
    const { app, page } = ui;
    const id = await newSession(app);

    await app.commands.configure(id, app.config.users[0]!, {
        model: { provider: "faux", modelId: "faux-vision" },
        thinkingLevel: "off",
    });
    await withImage(id, "and this one?");
    await page.click({ selector: '[aria-label="Send"]' });
    await until(async () => (await userEntries(id)).length === 1, "the message, sent at once");
    assert.equal((await userEntries(id))[0]!.images, 1, "the image went inline");
    assert.equal(
        await inPage<boolean>(
            `return JSON.stringify(document.querySelector(".image-warning") !== null)`,
        ),
        false,
    );
});
