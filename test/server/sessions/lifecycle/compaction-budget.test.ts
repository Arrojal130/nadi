// A summary gets room to be written: with no reserve in Pi's settings, each model keeps enough free context that Pi
// Durable's summary budget (0.8 × reserveTokens) holds a long session's summary (src/server/sessions/lifecycle/compaction.ts).
import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    until,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { DEFAULT_COMPACTION_POLICY } from "@earendil-works/pi-durable";
import {
    compactionReader,
    policyFor,
    summaryBackground,
    summaryReserve,
} from "../../../../src/server/sessions/lifecycle/compaction.ts";
import type { PushMessage } from "../../../../src/server/triggers/push.ts";

let app: App | undefined;

after(async () => {
    await app?.close();
    cleanUp();
});

const model = (id: string, contextWindow: number, maxTokens: number) => ({
    provider: "cliproxy",
    id,
    contextWindow,
    maxTokens,
});

test("each model keeps room for its summary, within a quarter of its window and 32,768", () => {
    // The model of the session that could no longer compact: 13,107 tokens was too few, 26,214 is enough.
    assert.equal(summaryReserve(model("claude-opus-5-5", 200_000, 32_768)), 32_768);
    assert.equal(summaryReserve(model("claude-sonnet-4", 128_000, 16_384)), 20_480);
    assert.equal(summaryReserve(model("gpt-6-sol", 272_000, 128_000)), 32_768);
    // A small window keeps most of itself for the conversation, and never less than Pi Durable's default.
    assert.equal(summaryReserve(model("small", 80_000, 32_768)), 20_000);
    assert.equal(
        summaryReserve(model("tiny", 32_000, 8_192)),
        DEFAULT_COMPACTION_POLICY.reserveTokens,
    );
    assert.equal(summaryReserve(model("unknown", 0, 0)), DEFAULT_COMPACTION_POLICY.reserveTokens);
});

test("a reserve the owner set in Pi's settings wins over the room for a summary", () => {
    const models = () => [model("a", 200_000, 32_768), model("b", 200_000, 32_768)];
    const none = compactionReader(SettingsManager.inMemory({}), () => {}, models)();

    // Pi's own default stands for the models Nadi does not know.
    assert.equal(none.reserveTokens, 16_384);
    assert.deepEqual(none.modelOverrides, {
        "cliproxy/a": { reserveTokens: 32_768 },
        "cliproxy/b": { reserveTokens: 32_768 },
    });

    // An override with only its own keepRecentTokens still gets the room.
    const own = compactionReader(
        SettingsManager.inMemory({
            compaction: {
                modelOverrides: {
                    "cliproxy/a": { reserveTokens: 50_000 },
                    "cliproxy/b": { keepRecentTokens: 9_000 },
                },
            },
        }),
        () => {},
        models,
    )();

    assert.deepEqual(own.modelOverrides, {
        "cliproxy/a": { reserveTokens: 50_000, keepRecentTokens: 20_000 },
        "cliproxy/b": { reserveTokens: 32_768, keepRecentTokens: 9_000 },
    });

    // A general reserve is the owner's choice for every model.
    const general = compactionReader(
        SettingsManager.inMemory({ compaction: { reserveTokens: 16_384 } }),
        () => {},
        models,
    )();

    assert.equal(general.reserveTokens, 16_384);
    assert.equal(general.modelOverrides, undefined);

    // The rooms are reused for a second, then a model Pi learned of since gets its own.
    let clock = 0;
    const known = [model("a", 200_000, 32_768)];
    const read = compactionReader(
        SettingsManager.inMemory({}),
        () => {},
        () => known,
        () => clock,
    );

    assert.deepEqual(Object.keys(read().modelOverrides ?? {}), ["cliproxy/a"]);
    known.push(model("c", 80_000, 32_768));
    clock = 999;
    assert.deepEqual(Object.keys(read().modelOverrides ?? {}), ["cliproxy/a"]);
    clock = 1000;
    assert.deepEqual(read().modelOverrides?.["cliproxy/c"], {
        reserveTokens: 20_000,
        backgroundTokens: 14_000,
    });
});

test("summaryBackground scales only for 500k and 1M context windows", () => {
    assert.equal(summaryBackground({ contextWindow: 0 }), undefined);
    assert.equal(summaryBackground({ contextWindow: 499_999 }), undefined);
    assert.equal(summaryBackground({ contextWindow: 500_000 }), 65_536);
    assert.equal(summaryBackground({ contextWindow: 999_999 }), 65_536);
    assert.equal(summaryBackground({ contextWindow: 1_000_000 }), 131_072);
});

test("the reserve in force prefers per-model override, then general reserveTokens, else summaryReserve", () => {
    const opus = model("claude-opus-5-5", 200_000, 32_768);
    const effectiveReserve = (settings: SettingsManager, chosen: typeof opus) =>
        policyFor(
            compactionReader(
                settings,
                () => {},
                () => [chosen],
            )(),
            chosen,
        ).reserveTokens;

    assert.equal(effectiveReserve(SettingsManager.inMemory({}), opus), 32_768);
    assert.equal(
        effectiveReserve(SettingsManager.inMemory({ compaction: { reserveTokens: 16_384 } }), opus),
        16_384,
    );
    assert.equal(
        effectiveReserve(
            SettingsManager.inMemory({
                compaction: {
                    reserveTokens: 16_384,
                    modelOverrides: { "cliproxy/claude-opus-5-5": { reserveTokens: 50_000 } },
                },
            }),
            opus,
        ),
        50_000,
    );
    assert.equal(
        effectiveReserve(SettingsManager.inMemory({ compaction: { reserveTokens: -1 } }), opus),
        32_768,
    );
    assert.equal(
        effectiveReserve(
            SettingsManager.inMemory({
                compaction: {
                    reserveTokens: 16_384,
                    modelOverrides: { "cliproxy/claude-opus-5-5": { reserveTokens: -1 } },
                },
            }),
            opus,
        ),
        16_384,
    );
    assert.equal(
        effectiveReserve(
            SettingsManager.inMemory({
                compaction: { modelOverrides: null } as never,
            }),
            opus,
        ),
        32_768,
    );
    assert.equal(
        effectiveReserve(
            SettingsManager.inMemory({
                compaction: {
                    modelOverrides: {
                        "cliproxy/claude-opus-5-5": {
                            reserveTokens: 16_384,
                            backgroundTokens: -1,
                        } as never,
                    },
                },
            }),
            opus,
        ),
        32_768,
    );
});

test("compactionReader sets backgroundTokens and keepRecentTokens for 500k and 1M models independently of reserveTokens", () => {
    const models = () => [
        model("small", 200_000, 32_768),
        model("mid", 500_000, 32_768),
        model("large", 1_000_000, 32_768),
    ];

    const unset = compactionReader(SettingsManager.inMemory({}), () => {}, models)();

    assert.deepEqual(unset.modelOverrides, {
        "cliproxy/small": { reserveTokens: 32_768 },
        "cliproxy/mid": {
            reserveTokens: 32_768,
            keepRecentTokens: 40_000,
            backgroundTokens: 65_536,
        },
        "cliproxy/large": {
            reserveTokens: 32_768,
            keepRecentTokens: 60_000,
            backgroundTokens: 131_072,
        },
    });

    const explicitReserve = compactionReader(
        SettingsManager.inMemory({ compaction: { reserveTokens: 16_384 } }),
        () => {},
        models,
    )();

    assert.equal(explicitReserve.reserveTokens, 16_384);
    assert.deepEqual(explicitReserve.modelOverrides, {
        "cliproxy/mid": { keepRecentTokens: 40_000, backgroundTokens: 65_536 },
        "cliproxy/large": { keepRecentTokens: 60_000, backgroundTokens: 131_072 },
    });

    const explicitGeneralBackground = compactionReader(
        SettingsManager.inMemory({ compaction: { backgroundTokens: 40_000 } as never }),
        () => {},
        models,
    )();

    assert.equal(explicitGeneralBackground.backgroundTokens, 40_000);
    assert.deepEqual(explicitGeneralBackground.modelOverrides, {
        "cliproxy/small": { reserveTokens: 32_768 },
        "cliproxy/mid": { reserveTokens: 32_768, keepRecentTokens: 40_000 },
        "cliproxy/large": { reserveTokens: 32_768, keepRecentTokens: 60_000 },
    });

    const explicitModelBackground = compactionReader(
        SettingsManager.inMemory({
            compaction: {
                reserveTokens: 16_384,
                modelOverrides: {
                    "cliproxy/mid": { backgroundTokens: 0 } as never,
                    "cliproxy/large": { reserveTokens: 50_000 },
                },
            },
        }),
        () => {},
        models,
    )();

    assert.deepEqual(explicitModelBackground.modelOverrides, {
        "cliproxy/mid": { reserveTokens: 16_384, keepRecentTokens: 40_000, backgroundTokens: 0 },
        "cliproxy/large": {
            reserveTokens: 50_000,
            keepRecentTokens: 60_000,
            backgroundTokens: 131_072,
        },
    });
});

test("a tail-only override leaves enough reserve for a 15,000-token summary", async () => {
    // The summary of a long session: its model writes 15,000 tokens of it (thinking included) and stops at the
    // limit with less room, as claude-opus-5-5 did with Pi Durable's 13,107.
    const NEEDED = 15_000;
    const budgets: number[] = [];
    const faux = fauxProvider({
        tokensPerSecond: 100_000,
        models: [{ id: "faux-1", contextWindow: 100_000, maxTokens: 32_768 }],
    });

    faux.setResponses(
        Array.from({ length: 50 }, () => (context, options) => {
            const system = JSON.stringify(
                context.messages.filter((each) => each.role === "system"),
            );

            if (system.includes("context summarization assistant")) {
                budgets.push(options?.maxTokens ?? 0);

                return (options?.maxTokens ?? 0) < NEEDED
                    ? fauxAssistantMessage([fauxText("## Goal\n(cut off)")], {
                          stopReason: "length",
                      })
                    : fauxAssistantMessage([fauxText("## Goal\nThe whole summary.")]);
            }

            return fauxAssistantMessage([
                fauxText(`ok: ${lastText(context as never).text.length}`),
            ]);
        }),
    );
    app = await openApp(faux as never, join(root, "compaction-budget"));
    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 50 } });
    await app.setLimits(owner(app), { compactionKeepRecentTokens: 70_000 });

    const id = await newSession(app);

    // The automatic 25k reserve should survive the tail-only override. Keep enough turns for a cut.
    for (const word of [
        "first",
        "second",
        "third",
        "fourth",
        "fifth",
        "sixth",
        "seventh",
        "eighth",
        "ninth",
        "tenth",
    ]) {
        await say(app, id, `${word} message `.repeat(5_000));
    }

    await until(() => budgets.length > 0, "a summary request", 20_000);
    await until(
        async () =>
            (await app!.transcripts.allEntries(id, true)).some(
                (entry) => entry.kind === "compaction",
            ),
        `a compaction (summary budgets ${budgets.join(", ")})`,
        20_000,
    );
    assert.ok(
        budgets.every((budget) => budget >= NEEDED),
        budgets.join(", "),
    );
    assert.equal(
        app.sessions().find((each) => each.id === Number(id))?.failed,
        undefined,
        "no run failed",
    );
});

async function openCompactionFailureFixture(shouldFail: () => boolean) {
    const faux = fauxProvider({
        tokensPerSecond: 100_000,
        models: [{ id: "faux-1", contextWindow: 100_000, maxTokens: 32_768 }],
    });

    faux.setResponses(
        Array.from({ length: 50 }, () => (context) => {
            const system = JSON.stringify(
                context.messages.filter((each) => each.role === "system"),
            );

            if (system.includes("context summarization assistant")) {
                return shouldFail()
                    ? fauxAssistantMessage([fauxText("## Goal")], { stopReason: "length" })
                    : fauxAssistantMessage([fauxText("## Goal\nThe whole summary.")]);
            }

            return fauxAssistantMessage([
                fauxText(`ok: ${lastText(context as never).text.length}`),
            ]);
        }),
    );

    // Include the main bot, which follows the session (adapted from Pi Pocket's PiP in be7d9853).
    return openApp(faux as never, join(root, "compaction-failure"), undefined, {
        mainBot: true,
    });
}

test("a run whose compaction fails says so: on the session, and in a notification, not Pi finished", async () => {
    await app?.close();
    let fail = true;

    app = await openCompactionFailureFixture(() => fail);
    app.settings.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 50 } });

    const id = await newSession(app);
    // the push store stands in for a phone (no embedders here), as in nadi-routines.test.ts.
    const store = app.pushStore!;
    const { notify, subscriptions } = store;
    const pushed: (PushMessage & { urgency: string | undefined })[] = [];

    store.notify = async (_userId, message, options) => {
        pushed.push({ ...message, urgency: options?.urgency });

        return 1;
    };

    store.subscriptions = () => [{ endpoint: "https://push.example.net/1" }] as never;
    const sent = () => pushed.filter((each) => each.tag === `done-${String(id)}`);
    const failure = () => app!.sessions().find((each) => each.id === Number(id))?.failure;

    try {
        // Past the threshold: the summary is cut off at its limit, so the compaction fails, and with it the run.
        for (let turn = 0; turn < 8 && failure() === undefined; turn++) {
            await say(app, id, `turn ${turn} `.repeat(6_000));
        }

        assert.match(failure() ?? "", /Compaction failed: Summarization hit the token limit/);
        await until(
            () => sent().some((each) => each.title.startsWith("Pi stopped with an error")),
            "the failure notification",
            15_000,
        );

        const message = sent().findLast((each) => each.title.startsWith("Pi stopped"))!;

        assert.match(message.body, /Compaction failed: Summarization hit the token limit/);
        assert.equal(message.urgency, "high");

        // Om, asked now what came of the session, says the failure, not the answer before it.
        const main = app.sessionTools.mainBotSession()!;

        await app.commands.configure(main, owner(app), {
            model: { provider: "faux", modelId: "faux-1" },
            thinkingLevel: "off",
        });
        await app.sessionTools.read(main, Number(id));
        const { now } = await app.sessionTools.follow(main, Number(id), undefined, "follow-failed");

        assert.match(
            now ?? "",
            /stopped with an error: .*Compaction failed: Summarization hit the token limit/,
        );
        assert.doesNotMatch(now ?? "", /last answer/);

        // Followed while it runs, the next run that fails the same way reports the failure to Om when it ends.
        const { submissionId } = await app.commands.submit(id, owner(app), {
            text: "once more",
            requestId: crypto.randomUUID(),
        });

        await until(() => app!.isBusy(id), "the run to start");
        await app.sessionTools.follow(main, Number(id), undefined, "follow-running");
        await (await app.harness.submission(submissionId, context))!.wait(context);

        const report = async () =>
            (await app!.transcripts.allEntries(main, true)).findLast(
                (entry) => entry.kind === "user" && entry.text.includes("stopped with an error"),
            );

        await until(async () => (await report()) !== undefined, "Om's report", 15_000);

        // A run that compacts clears it.
        fail = false;
        await say(app, id, "again");
        await until(() => failure() === undefined, "the failure to clear");
    } finally {
        store.notify = notify;
        store.subscriptions = subscriptions;
    }
});
