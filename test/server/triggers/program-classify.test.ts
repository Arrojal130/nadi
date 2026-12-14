import * as fx from "../../helpers.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import {
    fakeClassifier,
    modelId,
    source,
    usage,
    paid,
    free,
} from "./program-classifier-fixture.ts";
import { ScheduleDoc, type Schedule } from "../../../src/server/storage/docs.ts";
import { CLASSIFY_LIMITS } from "../../../src/server/nadi/function-models/classify.ts";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { UsageDoc, type ConversationId } from "@earendil-works/pi-durable";

async function configure(app: fx.App, chat: ConversationId, paidScope: boolean) {
    const submission = fx.say(app, chat, "configure");

    await fx.until(() => app.approvals.all().length > 0, "owner program setup card", 2500);
    const [card] = app.approvals.all();

    assert.ok(card?.ownerOnly);

    if (paidScope) {
        assert.match(card.form?.text ?? "", /provider and incur charges/);
    }

    await app.answerApproval(card.id, true, fx.owner(app), false, { decision: "Allow" });
    await submission;
}

const fileAction = { id: "file", tool: "write", args: { path: "review.csv", content: "reviewed" } };

async function setup(t: TestContext, logic: string, optIn = true, actions = false) {
    const program = { source: logic, reads: [], ...(actions ? { actions: [fileAction] } : {}) };
    let action: Parameters<typeof fauxToolCall>[1] = {
        action: "create",
        bot: "Classifier fixture",
        title: t.name,
        when: "every 1h",
        program: optIn ? { ...program, classify: true } : program,
    };
    const model = fx.scriptedModel((messages) =>
        fx.lastText(messages).text === "configure"
            ? fauxAssistantMessage([fauxToolCall("routine", action)], { stopReason: "toolUse" })
            : fauxAssistantMessage([fauxText("done")]),
    );
    const data = mkdtempSync(join(fx.root, "rp4-"));
    const { fake, provider } = fakeClassifier();
    const reopen = () =>
        fx.openApp(model, data, undefined, {
            configureModels: (models) => models.registerNativeProvider(provider),
        });
    let app = await reopen();
    const user = fx.owner(app);

    t.after(() => app.close());
    await app.setFunctionModel(user, "classifyModel", `${modelId}/local-fake`);
    const { id: anchor } = await app.bots.create(user, {
        name: "Classifier fixture",
        kind: "host",
        folder: fx.work,
    });
    const access = (allow: boolean) =>
        app.toolPolicies.save(fx.owner(app), anchor, {
            tools: allow ? ["codemode", "classify", "write"] : ["codemode"],
        });

    await access(true);
    const chat = await fx.newSession(app);

    await fx.loadTools(app, chat, "routine");
    await configure(app, chat, optIn);
    const [key, meta] = Object.entries(app.sessionCatalogue()).find(
        ([, m]) => m.routine && !m.routineRun,
    )!;
    const home = Number(key) as ConversationId;
    const id = meta.routine!;
    const current = async () => (await app.schedules.list(home))[0]!;

    return {
        get app() {
            return app;
        },
        home,
        id,
        current,
        fake,
        access,
        budget: (amount: number | null) => app.spend.setSessionBudget(user, home, amount),
        used: async () =>
            (await app.harness.snapshot(UsageDoc, home, fx.context))?.models[
                `${modelId}/local-fake`
            ],
        restart: async () => {
            await app.close();
            app = await reopen();
        },
        enqueue: (attempt: string) => app.schedules.runNow(home, id, { owner: true, attempt }),
        row: async (n: number) => {
            await fx.until(async () => (await current()).history?.length === n, "settled run");

            return (await current()).history!.at(-1)!;
        },
        simulate: (revision: number, fixtures: string[]) =>
            app.testProgram(home, id, { revision, fixtures }),
        enable: async () => {
            action = {
                action: "set_program",
                session: Number(home),
                scheduleId: id,
                revision: 1,
                program: { ...program, classify: true },
            };
            await configure(app, chat, true);
        },
    };
}

for (const [branch, addition] of [
    ["yes", 'actions:["file"]'],
    ["no", 'operation:"request"'],
]) {
    test("reject action metadata in classifier " + branch + " before dispatch", async (t) => {
        const logic = source.replace(branch + ": {", branch + ": {" + addition + ",");
        const f = await setup(t, logic, true, true);

        await f.enqueue("forbidden");
        const row = await f.row(1);

        assert.deepEqual(f.fake.calls, []);
        assert.equal(row.program?.decision, "error");
        assert.equal(row.classifier, undefined);
        await assert.rejects(f.simulate(1, ['{"priority":1}']), /invalid/i);
        assert.deepEqual(f.fake.calls, []);
    });
}

test("classifier fixture is required only for ambiguity and never changes the routine", async (t) => {
    const f = await setup(t, source, false);

    await f.enqueue("before-opt-in");
    assert.equal((await f.row(1)).program?.decision, "error");
    await f.enable();
    const snapshot = await f.current();

    await assert.rejects(f.simulate(2, []), /classifier fixture/i);
    assert.equal((await f.simulate(2, ['{"priority":0.5}'])).kind, "report");
    assert.equal((await f.simulate(2, ['{"priority":0.49}'])).kind, "skip");
    assert.deepEqual(await f.current(), snapshot);
    assert.deepEqual(f.fake.calls, []);
});

test("deterministic opt-in stays at zero; an identical answered ambiguity is free from cache", async (t) => {
    const f = await setup(t, source);

    await f.enqueue("paid-answer");
    const first = await f.row(1);

    assert.equal(first.program?.delivery, "delivered");
    assert.deepEqual(first.classifier, { status: "answered", yes: true, ...paid });
    await f.enqueue("cached-answer");
    assert.deepEqual((await f.row(2)).classifier, { status: "cache", yes: true, ...free });
    assert.deepEqual(f.fake.calls, [["priority"]]);
    assert.deepEqual(await f.used(), usage);
    const path = join(fx.work, fileAction.args.path);
    const logic = 'return {kind:"skip",reason:"ordinary",actions:["file"],operation:"P104"}';

    writeFileSync(path, "initial");
    const deterministic = await setup(t, logic, true, true);

    assert.deepEqual((await deterministic.simulate(1, [])).actions, ["file"]);
    assert.equal(readFileSync(path, "utf8"), "initial");

    await deterministic.enqueue("ordinary-skip");
    const skip = await deterministic.row(1);

    assert.equal(skip.actions?.[0]?.status, "confirmed");
    assert.equal(readFileSync(path, "utf8"), "reviewed");
    assert.equal(skip.classifier, undefined);
    assert.equal(skip.program?.decision, "skip");
    assert.deepEqual(deterministic.fake.calls, []);
});

const two = source.replace(
    'priority: "Is this urgent?"',
    'priority: "Is this urgent?", safe: "Is this safe?"',
);

test("batch refusal accounts for each real dispatch; cap and revocation interrupt the solo split", async (t) => {
    const limits: { callsPerDay: number } = CLASSIFY_LIMITS;

    t.mock.property(limits, "callsPerDay", 6);
    const f = await setup(t, two);

    f.fake.refuse = "safe";
    await f.budget(0.01);
    await f.enqueue("crosses-cap");
    const pending = (reason: string, totals = paid) => ({ status: "pending", reason, ...totals });

    assert.deepEqual((await f.row(1)).classifier, pending("over-cap"));
    await f.budget(null);
    f.fake.before = () => f.access(false);
    await f.enqueue("revoked-in-batch");
    assert.deepEqual((await f.row(2)).classifier, pending("unavailable"));
    f.fake.before = undefined;
    await f.access(true);
    await f.enqueue("split-once");
    const refusal = await f.row(3);

    assert.deepEqual(refusal.classifier, {
        status: "pending",
        reason: "refused",
        dispatches: 3,
        tokens: 33,
        cost: 0.03,
    });
    assert.equal(refusal.program?.delivery, "failed");
    assert.doesNotMatch(JSON.stringify(refusal), /PRIVATE_PROVIDER_TEXT|synthetic/);
    assert.deepEqual(f.fake.calls.slice(-3), [["priority", "safe"], ["priority"], ["safe"]]);
    f.fake.refuse = "";
    f.fake.fail = true;
    await f.enqueue("transport-failure");
    assert.deepEqual((await f.row(4)).classifier, pending("error", { ...free, dispatches: 1 }));
    assert.equal((await f.used())?.totalTokens, 55);
});

for (const status of ["answered", "uncertain"] as const) {
    test(`classifier checkpoint survives restart: ${status}`, async (t) => {
        const f = await setup(t, source);
        const h = f.app.harness;
        const checkpoint = Promise.withResolvers<void>();
        let closing: Promise<void> | undefined;

        const crash = () => {
            closing ??= h.close(fx.context);
            checkpoint.resolve();
        };

        if (status === "uncertain") {
            f.fake.before = async (signal) => {
                const aborted = once(signal, "abort");

                crash();
                await aborted;

                throw new Error("Synthetic process interruption");
            };
        }

        const sub = h.observeCommits({
            advance({ changes }) {
                for (const change of changes) {
                    if (
                        change.type === "document" &&
                        change.kind === "change" &&
                        change.record.kind === ScheduleDoc.definition.kind
                    ) {
                        const item = (change.value.items as Record<string, Schedule>)[f.id];

                        if (item?.programAttempt?.classifier?.status === "answered") {
                            crash();
                        }
                    }
                }
            },
            end() {},
        });
        const enqueue = () => f.enqueue("one-occurrence");

        await enqueue();
        await checkpoint.promise;
        await closing;
        sub.detach();
        f.fake.before = undefined;
        await f.restart();
        const row = await f.row(1);

        assert.equal(row.classifier?.status, status);
        assert.equal(row.program?.delivery, status === "answered" ? "delivered" : "failed");
        assert.equal((await f.used())?.totalTokens, status === "answered" ? 11 : undefined);
        await enqueue();
        assert.equal((await f.current()).programAttempt, undefined);
        assert.deepEqual(f.fake.calls, [["priority"]]);
    });
}
