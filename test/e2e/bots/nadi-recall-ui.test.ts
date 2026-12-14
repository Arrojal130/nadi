import { lastText, owner, say, scriptedModel, until, work } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import { Chromium } from "../../../src/server/browser/cdp.ts";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";

const launch = mock.method(Chromium, "launch");
const file = join(work, "report.txt");
const sibling = join(work, "draft.txt");
let notes = "";
const model = scriptedModel(
    (request) => {
        const { text } = lastText(request as never);

        if (text.startsWith("<conversation>")) {
            return fauxAssistantMessage(notes);
        }

        if (text === "Compare the two reports.") {
            return fauxAssistantMessage(
                [fauxToolCall("read", { path: sibling }), fauxToolCall("read", { path: file })],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage("Noted.");
    },
    { pace: false },
);
const ui = uiFixture({ model });

async function compactTwice(name = "Palette") {
    const { app } = ui;

    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 50 } });
    const me = owner(app);
    const { id } = await app.bots.create(me, { name, kind: "host", folder: work });

    await app.commands.configure(id, me, { model: { provider: "faux", modelId: "faux-1" } });
    writeFileSync(
        file,
        "Color check\n" +
            "Report line\n".repeat(800) +
            "E_SYNTH_742\n" +
            "Final line\n".repeat(800),
    );
    writeFileSync(sibling, "Wrong report");
    await say(app, id, "Correction: #FF5035");
    await say(app, id, "Compare the two reports.");
    const rows = await app.transcripts.allEntries(id, true);
    const user = rows.find((row) => row.kind === "user")!;
    const result = rows.find(
        (row) => row.kind === "toolResult" && row.text.includes("E_SYNTH_742"),
    )!;

    notes = [
        "## Key decisions",
        "The corrected coral is the final color.",
        `Source #${user.id} user: #FF5035`,
        `Source #${result.id} toolResult: read returned`,
        `Source #${user.id} user: wrong color`,
        "Source #12345678 user: invented",
    ].join("\n");

    for (const count of [1, 2]) {
        await say(app, id, "Review the next palette. ".repeat(70));
        await app.commands.compact(id, me, undefined);
        await until(
            async () =>
                (await app.transcripts.allEntries(id, false)).filter((e) => e.kind === "compaction")
                    .length === count,
            "placed notes",
        );
    }

    return { id, user, result };
}

const wait = (condition: string) =>
    until(async () => (await ui.page.evaluate(condition)) === "true", condition);

async function capture(name: string) {
    if (process.env.NADI_RECALL_SHOTS) {
        const shot = await ui.page.screenshot();

        writeFileSync(
            join(process.env.NADI_RECALL_SHOTS, name + ".jpg"),
            Buffer.from(shot.data, "base64"),
        );
    }
}

async function viewport(width: number, height: number, mobile: boolean) {
    const { page } = ui;
    const { connection } = (await launch.mock.calls[0]!.result)!;
    const { sessionId } = await connection.send("Target.attachToTarget", {
        targetId: page.targetId,
        flatten: true,
    });
    const cdp = String(sessionId);

    await page.setViewport({ width, height, mobile, scale: 1 });
    await connection.send(
        "Emulation.setSafeAreaInsetsOverride",
        {
            insets: mobile ? { top: 44, bottom: 34 } : {},
        },
        cdp,
    );

    return async (selector: string) => {
        const { x, y } = await page.locate({ selector });

        if (mobile) {
            await connection.send(
                "Input.dispatchTouchEvent",
                { type: "touchStart", touchPoints: [{ x, y }] },
                cdp,
            );
            await connection.send(
                "Input.dispatchTouchEvent",
                { type: "touchEnd", touchPoints: [] },
                cdp,
            );
        } else {
            await page.click({ x, y });
        }
    };
}

// The active fork shares the original result, but only the inactive pane requested it.
async function inactivePane({ id, result }: Awaited<ReturnType<typeof compactTwice>>) {
    const { app, page, base } = ui;
    const rows = await app.transcripts.allEntries(id, false);
    const cut = rows.find((row) => row.kind === "compaction")!;
    const reply = rows.findLast((row) => row.kind === "assistant" && row.id < cut.id)!;
    const { id: fork } = await app.commands.fork(id, owner(app), { entryId: reply.id });
    const active = `.session-pane[data-id="${fork}"][data-active]`;
    const other = `.session-pane[data-id="${id}"]:not([data-active])`;
    const button = `${other} .transcript > .divider .summary-source:last-of-type`;
    const position = () => page.evaluate(`document.querySelector('${active} .scroller').scrollTop`);

    await page.setViewport({ width: 1440, height: 900, mobile: false, scale: 1 });
    await page.navigate(`${base}/s/${fork}`);
    assert.ok(await page.waitFor({ selector: ".activity:not(.open)" }));
    await page.evaluate(`(await import('/sessions/panes/panes.js')).openBeside(${id})`);
    const toggle = `${other} .divider > .link[aria-expanded]`;

    assert.ok(await page.waitFor({ selector: toggle }));
    await page.click({ selector: toggle });
    assert.ok(await page.waitFor({ selector: button }));
    await page.evaluate(`document.querySelector('${active} .scroller').scrollTop = 90`);
    const before = await position();

    assert.ok(Number(before) > 0, "the active fork was scrolled");
    await capture("panes-summary");
    const source = `document.querySelector('${button}')`;
    const top = Number(await page.evaluate(`${source}.getBoundingClientRect().top`));

    await page.click({ selector: button });
    const found = `document.querySelector('${other} .activity.open .run.open .step.open#entry-${result.id}.flash')`;

    await wait(`${found}?.textContent.includes('E_SYNTH_742')`);
    await wait(
        `${found}.getBoundingClientRect().top >= ${found}.closest('.scroller').getBoundingClientRect().top - 1 && ${found}.getBoundingClientRect().top < ${found}.closest('.scroller').getBoundingClientRect().bottom`,
    );
    assert.equal(await position(), before);
    assert.equal(
        await page.evaluate(`!!document.querySelector('${active} .activity.open')`),
        "false",
    );
    await capture("panes-tool");
    await wait("history.state.pocket.layers === 1");
    await page.evaluate("history.back()");
    await wait(
        `document.activeElement === ${source} && Math.abs(${source}.getBoundingClientRect().top - ${top}) < 2`,
    );
    assert.equal(await position(), before);
    console.log("inactive return", top, "active scroll", before);
    await capture("panes-return");
}

test(
    "summary citations reveal earlier text and the exact folded tool, Back returns to the citation",
    real,
    async () => {
        const fixture = await compactTwice();
        const { id, user, result } = fixture;
        const { page, base } = ui;

        for (const [width, height, mobile] of [
            [390, 844, true],
            [1280, 800, false],
        ] as const) {
            const tap = await viewport(width, height, mobile);

            for (const theme of ["noid", "noid-light"]) {
                const key = `${width}-${theme}`;

                await page.evaluate(
                    `(await import('/appearance/theme.js')).setPrefs({theme:'${theme}'})`,
                );
                await page.navigate(`${base}/s/${Number(id)}`);
                assert.ok(
                    await page.waitFor({
                        selector: `html[data-colors="${theme}"] .divider > .link[aria-expanded]`,
                    }),
                );
                await tap(".divider > .link[aria-expanded]");
                await wait("document.querySelectorAll('.summary-source').length === 2");
                await page.evaluate("await document.fonts.ready");
                await capture(key + "-summary");

                for (const target of [user, result]) {
                    const tool = target === result;
                    const selector = `.transcript > .divider .summary-source:${tool ? "last" : "first"}-of-type`;

                    await page.locate({ selector });
                    const button = `document.querySelector('${selector}')`;
                    const top = Number(
                        await page.evaluate(`${button}.getBoundingClientRect().top`),
                    );

                    if (tool) {
                        // back.js deliberately ignores a second physical tap during its 280ms layer transition.
                        await page.evaluate(
                            "await new Promise(resolve => setTimeout(resolve, 300))",
                        );
                    }

                    await tap(selector);
                    const found = `document.querySelector('#entry-${target.id}.flash')`;

                    await wait(
                        `${found}?.textContent.includes('${tool ? "E_SYNTH_742" : "#FF5035"}')`,
                    );
                    await wait(
                        `${found}.getBoundingClientRect().top >= document.querySelector('.scroller').getBoundingClientRect().top - 1 && ${found}.getBoundingClientRect().top < document.querySelector('.scroller').getBoundingClientRect().bottom`,
                    );

                    if (tool) {
                        await wait(
                            `Boolean(${found}.closest('.activity.open .run.open .step.open'))`,
                        );
                        await capture(key + "-tool");
                    }

                    await wait("history.state.pocket.layers === 1");
                    await page.evaluate("history.back()");
                    await wait(
                        `document.activeElement === ${button} && Math.abs(${button}.getBoundingClientRect().top - ${top}) < 2`,
                    );
                    console.log(key, target.kind, target.id, "returned at", top);
                }

                await capture(key + "-return");
            }
        }

        await inactivePane(fixture);
    },
);

test("citations page past a cold divider and stop at 25 pages", real, async (t) => {
    const { id, user } = await compactTwice("Long palette");
    const { app, page, base } = ui;
    const cursors: number[] = [];

    await page.navigate(`${base}/s/${id}`);
    const toggle = ".divider > .link[aria-expanded]";

    assert.ok(await page.waitFor({ selector: toggle }));

    const history: typeof app.transcripts.history = async (_id, before) => {
        cursors.push(before);

        if (cursors.length === 1) {
            return [
                { kind: "coldResume", id: before - 1, before: before - 2 },
                { kind: "user", id: before - 2, text: "later", images: 0 },
            ];
        }

        if (cursors.length >= 25) {
            return cursors.length === 25 ? [user] : [];
        }

        return [{ kind: "user", id: before - 1, text: "earlier", images: 0 }];
    };

    t.mock.method(app.transcripts, "history", history);
    await page.click({ selector: toggle });
    assert.ok(await page.waitFor({ selector: ".summary-source" }));
    assert.equal(cursors[1], cursors[0]! - 2);
    assert.equal(cursors.length, 25);
    assert.ok(cursors.at(-1)! > user.id);
});
