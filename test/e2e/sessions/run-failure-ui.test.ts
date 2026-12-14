// A run that failed with no answer that says so (its compaction failed) shows a lasting line in the open session,
// until a run starts again. A failed answer says it under itself already: no second line.
import { context, lastText, modelTexts, newSession, owner, say, until } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { VIEWPORTS } from "../../../src/server/browser/viewport.ts";
import { ownRequest } from "../../../src/server/sessions/submissions/requests.ts";

/** Whether a summary is cut off at its limit. */
let failSummary = true;
/** Whether "fail now" fails. */
let failAnswer = true;

const faux = fauxProvider({
    tokensPerSecond: 100_000,
    models: [{ id: "faux-1", contextWindow: 100_000, maxTokens: 32_768 }],
});

faux.setResponses(
    Array.from({ length: 50 }, () => (context) => {
        const system = JSON.stringify(context.messages.filter((each) => each.role === "system"));
        const { text } = lastText(context as never);

        if (system.includes("context summarization assistant")) {
            return failSummary
                ? fauxAssistantMessage([fauxText("## Goal")], { stopReason: "length" })
                : fauxAssistantMessage([fauxText("## Goal\nThe whole summary.")]);
        }

        if (text.endsWith("fail now") && failAnswer) {
            return fauxAssistantMessage([], {
                stopReason: "error",
                errorMessage: "Invalid request: unsupported parameter",
            });
        }

        return fauxAssistantMessage([fauxText(`ok: ${text.length}`)]);
    }),
);
const ui = uiFixture({ model: faux });
const { inPage } = ui;
const failureLine = () =>
    inPage<string | null>(
        `return JSON.stringify(document.querySelector('[data-part="run-failure"]')?.textContent ?? null)`,
    );

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    ui.app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 50 } });
});

test(
    "a failed compaction shows a lasting line in the open session until a run starts",
    real,
    async () => {
        const { app, base, page } = ui;
        const id = await newSession(app);
        const failure = () => app.sessions().find((each) => each.id === Number(id))?.failure;

        failSummary = true;

        for (let turn = 0; turn < 8 && failure() === undefined; turn++) {
            await say(app, id, `turn ${turn} `.repeat(6_000));
        }

        assert.match(failure() ?? "", /Compaction failed/);
        await page.setViewport(VIEWPORTS.desktop);
        await page.navigate(`${base}/s/${id}`);
        await until(async () => (await failureLine()) !== null, "the failure line", 20_000);
        assert.match(
            (await failureLine()) ?? "",
            /Run failed: .*Compaction failed: Summarization hit the token limit/,
        );

        // The next run compacts: the line goes.
        failSummary = false;
        await say(app, id, "again");
        await until(async () => (await failureLine()) === null, "the line to go", 20_000);
    },
);

test("a failed answer shows its own error, not a second line", real, async () => {
    const { app, base, page } = ui;
    const id = await newSession(app);

    await app.commands.submit(id, owner(app), { text: "fail now", requestId: "run-failure-ui" });
    await until(
        () => app.sessions().find((each) => each.id === Number(id))?.failed === true,
        "the run to fail",
    );
    await page.navigate(`${base}/s/${id}`);
    await until(
        async () =>
            await inPage<boolean>(
                `return JSON.stringify(document.querySelector(".error-box") !== null)`,
            ),
        "the answer's error",
        20_000,
    );
    assert.equal(await failureLine(), null);
});

const recoveryButtons = () =>
    inPage<string[] | null>(
        `const row = document.querySelector('[data-part="turn-recovery"]');
            return JSON.stringify(row && [...row.querySelectorAll("button")].map((each) => each.textContent.trim()))`,
    );

test(
    "a failed answer offers Retry, which sends the message again; the buttons go once it runs",
    real,
    async () => {
        const { app, base, page } = ui;
        const id = await newSession(app);

        failAnswer = true;
        await app.commands.submit(id, owner(app), { text: "fail now", requestId: "recover-ui" });
        await until(
            () => app.sessions().find((each) => each.id === Number(id))?.failed === true,
            "the run to fail",
        );
        await page.navigate(`${base}/s/${id}`);
        await until(async () => (await recoveryButtons()) !== null, "the recovery buttons", 20_000);
        assert.deepEqual(await recoveryButtons(), ["Retry", "Switch model"]);

        failAnswer = false;
        await page.evaluate(
            `[...document.querySelectorAll('[data-part="turn-recovery"] button')].find((each) => each.textContent.trim() === "Retry").click()`,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify([...document.querySelectorAll('[data-part="reply"]')].some((each) => each.textContent.includes("ok: 8")))`,
                ),
            "the message sent again to be answered",
            20_000,
        );
        await until(async () => (await recoveryButtons()) === null, "the buttons to go", 20_000);

        const sent = (await modelTexts(app, id)).filter((text) => text.includes("fail now"));

        assert.equal(sent.length, 2, "the same message, sent again");
    },
);

test("a failed scheduled input is not retried as the person who scheduled it", real, async () => {
    const { app, base, page } = ui;
    const id = await newSession(app);

    failAnswer = true;
    await say(app, id, "earlier own message");
    const conversation = (await app.harness.conversation(id, context))!;
    const submission = await conversation.submit(
        {
            type: "input",
            content: "[scheduled] fail now",
            requestId: ownRequest(owner(app).id, "schedule-test-0"),
        },
        context,
    );

    await submission.wait(context);
    await page.navigate(`${base}/s/${id}`);
    await until(async () => (await recoveryButtons()) !== null, "recovery without Retry");
    assert.deepEqual(await recoveryButtons(), ["Switch model"]);
});
