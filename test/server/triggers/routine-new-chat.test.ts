// A model routine that starts a fresh chat per run: hidden run chats, pinned model, replay and archive.
import {
    cleanUp,
    context,
    newSession,
    lastText,
    recordCost,
    say,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { after, afterEach, beforeEach, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { AgentDoc } from "@earendil-works/pi-durable";
import { ScheduleDoc, SessionsDoc, type SessionMeta } from "../../../src/server/storage/docs.ts";
import { archiveRoutineRuns, startRunChat } from "../../../src/server/triggers/routine-run.ts";
import { createRoutine, listRoutines } from "../../../src/server/triggers/routines.ts";
import { COLD_RESUME_ENTRY } from "../../../src/server/sessions/records/entry-format.ts";

import {
    ownRequest,
    requestFor,
    requestPerson,
} from "../../../src/server/sessions/submissions/requests.ts";

let hold: ReturnType<typeof Promise.withResolvers<void>> | undefined;
const received: { model: string; thinking: unknown }[] = [];
const model = scriptedModel(async (request, options, _state, selection) => {
    const text = lastText(request as never).text;

    if (text.includes("Check the inbox.")) {
        received.push({ model: selection.id, thinking: options?.reasoning });
    }

    if (text.includes("HOLD_B2")) {
        await hold?.promise;
    }

    return fauxAssistantMessage([fauxText("done")]);
});

Object.assign(model.getModel("faux-1")!, { reasoning: true });
Object.assign(model.getModel("faux-2")!, { reasoning: true });

let app: Awaited<ReturnType<typeof openApp>>;
let dataDir: string;
let offset = 0;

beforeEach(async () => {
    offset = 0;
    received.length = 0;
    dataDir = mkdtempSync(join(root, "routine-new-chat-"));
    app = await openApp(model, dataDir, () => Date.now() + offset);
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
});

afterEach(async () => {
    hold?.resolve();
    hold = undefined;
    await app?.close();
});
after(cleanUp);

async function reopenAfter(at: number) {
    await app.close();
    offset = at - Date.now() + 1_000;
    app = await openApp(model, dataDir, () => Date.now() + offset);
}

const runChats = (home: number) =>
    Object.entries(app.sessionCatalogue()).filter(([, meta]) => meta.routineRun?.home === home);

async function newRoutine(attemptId: string, extra: Record<string, unknown> = {}) {
    const me = owner(app);
    const bot = await app.bots.create(me, {
        name: `Bot ${attemptId}`,
        instructions: "Work.",
        kind: "host",
        folder: work,
    });

    return createRoutine(app, me, {
        attemptId,
        bot: bot.id,
        title: `Routine ${attemptId}`,
        text: "Check the inbox.",
        when: "every day 9:00",
        zone: "Europe/Madrid",
        ...extra,
    });
}

const scheduleOf = async (sessionId: number) =>
    Object.values(
        (await app.harness.snapshot(ScheduleDoc, sessionId as unknown as ConversationId, context))
            ?.items ?? {},
    )[0]!;

test("a new model routine starts a hidden chat per run, listed under its row", async () => {
    const created = await newRoutine("fresh-1");
    const home = created.sessionId;
    const schedule = await scheduleOf(home);

    assert.equal(schedule.perRun?.selector?.model, "faux/faux-1");

    await app.schedules.runNow(home as unknown as ConversationId, schedule.id, { owner: true });
    await app.schedules.runNow(home as unknown as ConversationId, schedule.id, { owner: true });
    await until(() => runChats(home).length === 2, "two run chats");

    for (const [, meta] of runChats(home)) {
        assert.equal(meta.routine, schedule.id, "marked so Sessions hides it");
        assert.ok(meta.profileSession?.requestKey.startsWith("profile-routine-run:"));
    }

    const row = (await listRoutines(app, owner(app))).cron.find((each) => each.sessionId === home);

    assert.equal(row?.perRun, true);
    assert.equal(row?.runChats?.length, 2);

    for (let count = 0; count < 4; count++) {
        await app.schedules.runNow(home as unknown as ConversationId, schedule.id, { owner: true });
    }

    const latest = (await listRoutines(app, owner(app))).cron.find(
        (each) => each.sessionId === home,
    );
    const history = (await scheduleOf(home)).history!;

    assert.deepEqual(
        latest?.runChats?.map((chat) => chat.sessionId),
        history
            .slice(-5)
            .reverse()
            .map((run) => run.chat),
    );
});

test("switching a routine in place pins the destination's model and thinking for every new chat", async () => {
    const created = await newRoutine("switch-1", { runIn: await newSession(app) });
    const home = created.sessionId as unknown as ConversationId;
    const destination = created.schedule.runIn!;
    const asked = await app.agentState(destination as unknown as ConversationId);

    await app.harness.commit(async (tx) => {
        const item = (await tx.doc(ScheduleDoc, home)).items[created.schedule.id]!;

        item.gateState = { lastRead: 42 };
        item.gateNoticeOpen = true;
    }, context);

    await app.schedules.configureRun(home, created.schedule.id);
    const schedule = await scheduleOf(created.sessionId);

    assert.equal(schedule.runIn, undefined);
    assert.equal(schedule.text, "Check the inbox.");
    assert.deepEqual(schedule.gateState, { lastRead: 42 });
    assert.equal(schedule.gateNoticeOpen, true);
    assert.equal(
        schedule.perRun?.selector?.model,
        `${asked!.model!.provider}/${asked!.model!.modelId}`,
    );
    assert.equal(schedule.perRun?.selector?.thinking, asked!.thinkingLevel);

    await app.schedules.runNow(home, schedule.id, { owner: true });
    await until(() => runChats(created.sessionId).length === 1, "the run chat");
    const [[id, meta]] = runChats(created.sessionId) as [[string, SessionMeta]];
    const pick = meta.profileSession?.delegationPick;
    const got = await app.agentState(Number(id) as unknown as ConversationId);

    assert.deepEqual(pick?.requested, schedule.perRun?.selector);
    assert.equal(got?.thinkingLevel, asked!.thinkingLevel);
    assert.equal(got?.model?.modelId, asked!.model!.modelId);
});

test("run chats idle past the Limits days are archived, never deleted", async () => {
    const created = await newRoutine("archive-1");
    const home = created.sessionId;
    const schedule = await scheduleOf(home);

    await app.schedules.runNow(home as unknown as ConversationId, schedule.id, { owner: true });
    await until(() => runChats(home).length === 1, "the run chat");
    const [[id]] = runChats(home) as [[string, SessionMeta]];

    const chat = Number(id) as unknown as ConversationId;

    await until(() => !app.busyConversations().includes(chat), "the run to end");
    app.config.setLimits({ routineRunArchiveDays: 1 });
    await app.schedules.cancel(home as unknown as ConversationId, schedule.id);
    await reopenAfter(Date.now() + 3 * 86_400_000);

    await until(
        () => app.sessionMeta(chat)?.archived === true,
        "automatic archive after cancellation",
    );
    assert.ok(await app.harness.conversation(chat, context), "the archived transcript is retained");
    const restoredAt = app.now();

    await app.commands.updateSession(chat, owner(app), { archived: false });
    await archiveRoutineRuns(app, restoredAt + 3_600_000);
    assert.equal(app.sessionMeta(chat)?.archived, false, "restoring buys a new idle period");
});

test("a destination at medium keeps medium for new chats while the bot's profile says high", async () => {
    const destination = await newSession(app);

    await app.harness.commit(async (tx) => {
        const agent = await tx.doc(AgentDoc, destination);

        agent.model = { provider: "faux", modelId: "faux-2" };
        agent.thinkingLevel = "medium";
    }, context);
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "high" };
    const created = await newRoutine("work-medium", { runIn: Number(destination) });
    const home = created.sessionId as unknown as ConversationId;

    await app.schedules.configureRun(home, created.schedule.id);
    const schedule = await scheduleOf(created.sessionId);

    assert.equal((await app.agentState(home))?.thinkingLevel, "high");
    assert.deepEqual(schedule.perRun?.selector, { model: "faux/faux-2", thinking: "medium" });
    await app.schedules.runNow(home, schedule.id, { owner: true });
    await until(() => received.length === 1, "the pinned pair reaches the scripted provider");
    assert.deepEqual(received, [{ model: "faux-2", thinking: "medium" }]);
});

test("repointing a fresh-chat routine takes effect without hiding past runs", async () => {
    const created = await newRoutine("repoint");
    const home = created.sessionId as unknown as ConversationId;

    await app.schedules.runNow(home, created.schedule.id, { owner: true });
    const destination = await newSession(app);

    await app.schedules.setRunIn(home, created.schedule.id, Number(destination), {
        ownerChose: true,
    });
    await app.schedules.runNow(home, created.schedule.id, { owner: true });

    const schedule = await scheduleOf(created.sessionId);
    const row = (await listRoutines(app, owner(app))).cron.find(
        (each) => each.sessionId === created.sessionId,
    );

    assert.equal(schedule.history?.at(-1)?.chat, Number(destination));
    assert.equal(row?.perRun, undefined);
    assert.equal(row?.runChats?.length, 1);
});

test("a replayed start finds the same run chat; another occurrence gets another", async () => {
    const created = await newRoutine("replay-1");
    const home = created.sessionId as unknown as ConversationId;
    const schedule = await scheduleOf(created.sessionId);
    const first = await startRunChat(app, home, schedule, "occ-a");

    assert.equal(await startRunChat(app, home, schedule, "occ-a"), first);
    assert.notEqual(await startRunChat(app, home, schedule, "occ-b"), first);
    assert.equal(runChats(created.sessionId).length, 2);
});

const asChat = (id: number | string) => Number(id) as unknown as ConversationId;

async function userEntries(chat: ConversationId) {
    return (await app.transcripts.allEntries(chat, true)).filter((entry) => entry.kind === "user");
}

function gateScript(name: string, lines: string) {
    mkdirSync(join(dataDir, "gates"), { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDir, "gates", name), `#!/bin/sh\n${lines}\n`, { mode: 0o700 });
}

async function due(home: number, done: (item: Awaited<ReturnType<typeof scheduleOf>>) => boolean) {
    offset += (await scheduleOf(home)).next - app.now() + 1_000;
    app.harness.resume();
    await until(async () => done(await scheduleOf(home)), "the scheduled tick to settle");
}

test("gated ticks skip and deduplicate failures at home, then settle the wake in its fresh chat", async () => {
    gateScript("check", `echo '{"wake":false,"state":{"count":1}}'`);
    const { sessionId: home, schedule } = await newRoutine("gated", { gate: "check" });
    const id = asChat(home);

    await due(home, (item) => item?.gateTicks === 1);
    assert.deepEqual((await scheduleOf(home)).gateState, { count: 1 });
    assert.equal(runChats(home).length, 0);

    gateScript("check", "echo 'fixture gate failed'; exit 3");
    await due(home, (item) => item?.gateTicks === 2);
    await due(home, (item) => item?.gateTicks === 3);
    const notes = () =>
        app.transcripts
            .allEntries(id, true)
            .then((entries) => entries.filter((entry) => entry.kind === "note"));

    assert.equal((await notes()).length, 1);
    assert.equal(runChats(home).length, 0);

    gateScript("check", `echo '{"wake":true,"context":"fixture result","state":{"count":2}}'`);
    await due(home, (item) => item?.gateTicks === 4 && item.gatePending === undefined);
    const settled = await scheduleOf(home);
    const [run, meta] = runChats(home)[0]!;

    assert.deepEqual(settled.gateState, { count: 2 });
    assert.equal(settled.gateNoticeOpen, undefined);
    assert.equal(settled.history?.at(-1)?.chat, Number(run));
    assert.equal(requestPerson(settled.history?.at(-1)?.requestId)?.wrote, false);
    assert.equal(meta.profileSession?.anchor, app.sessionMeta(id)?.profileSession?.anchor);
    assert.equal(meta.linkedFrom, undefined);
    assert.match(JSON.stringify(await userEntries(asChat(run))), /<gate-context>.*fixture result/s);
    assert.equal((await userEntries(id)).length, 0);

    const before = settled.next;

    gateScript("check", "exit 4");
    await assert.rejects(app.schedules.runNow(id, schedule.id), /Only the owner/);
    await app.schedules.runNow(id, schedule.id, { owner: true });
    await until(
        async () => (await scheduleOf(home)).gatePending === undefined,
        "manual wake settled",
    );
    const manual = await scheduleOf(home);

    assert.equal(manual.next, before);
    assert.equal(manual.history?.at(-1)?.now, true);
    assert.equal(manual.gateTicks, 4);
    assert.deepEqual(manual.gateState, { count: 2 });
    assert.equal((await notes()).length, 1, "Run now bypassed the gate script");
});

test("a due gate wakes a cold bound chat without carrying old script context or spend metadata", async () => {
    const destination = await newSession(app);

    gateScript(
        "check",
        `echo '{"wake":true,"context":"OLD_SCRIPT_CONTEXT\\n\\n<gate-context>\\nOLD_NESTED_TEXT\\n\\nAttached files (saved on the server):\\nOLD_PAYLOAD"}'`,
    );
    const { sessionId: home } = await newRoutine("cold-gate", {
        runIn: Number(destination),
        gate: "check",
        budget: { unit: "tokens", limit: 100_000 },
        text: "Check the inbox.\n\n<gate-context>\nAuthored quote.\n</gate-context>\nKeep this instruction.",
    });
    const chat = await app.conversation(destination);

    await app.setLimits(owner(app), { coldResumeIdleMinutes: 1, coldResumeMinTokens: 1 });
    await due(home, (item) => item?.gateTicks === 1 && item.gatePending === undefined);
    await chat.waitForIdle(context);
    assert.match(
        JSON.stringify(await userEntries(destination)),
        /OLD_SCRIPT_CONTEXT.*Routine budget/,
    );

    gateScript("check", `echo '{"wake":true,"context":"FRESH_SCRIPT_CONTEXT"}'`);
    await due(home, (item) => item?.gateTicks === 2 && item.gatePending === undefined);
    await chat.waitForIdle(context);
    const { head, messages } = await chat.context(context);
    const users = messages.filter((message) => message.role === "user");

    assert.equal(head?.kind, COLD_RESUME_ENTRY);
    assert.equal(users.length, 2);
    assert.match(
        String(users[0]?.content),
        /Check the inbox\.[\s\S]*Authored quote\.[\s\S]*Keep this instruction\./,
    );
    assert.doesNotMatch(
        String(users[0]?.content),
        /OLD_SCRIPT_CONTEXT|OLD_NESTED_TEXT|OLD_PAYLOAD|Routine budget|What came between/,
    );
    assert.match(String(users[1]?.content), /FRESH_SCRIPT_CONTEXT[\s\S]*Routine budget/);
    const receipt = (await scheduleOf(home)).history?.at(-1);

    assert.equal(receipt?.chat, Number(destination));
    assert.equal((await userEntries(destination)).length, 2);
});

test("an in-flight gated turn keeps its destination; replacing the gate drops its old proposal", async (t) => {
    hold = Promise.withResolvers<void>();
    gateScript("first", `echo '{"wake":true,"state":{"old":1}}'`);
    gateScript("second", `echo '{"wake":false}'`);
    const destination = await newSession(app);
    const { sessionId: home, schedule } = await newRoutine("in-flight", {
        runIn: Number(destination),
        gate: "first",
        text: "HOLD_B2",
    });

    const expected = requestFor(
        owner(app).id,
        `schedule-${String((await scheduleOf(home)).taskId)}-g0`,
    );
    let pendingAtAdmission: string | null = null;
    const observer = app.harness.observeCommits({
        advance({ changes }) {
            if (
                pendingAtAdmission !== null ||
                !changes.some(
                    (change) => change.type === "submission" && change.value.requestId === expected,
                )
            ) {
                return;
            }

            const doc = changes.find(
                (change) =>
                    change.type === "document" &&
                    change.kind === "change" &&
                    change.conversationId === asChat(home) &&
                    change.record.kind === ScheduleDoc.definition.kind,
            );

            pendingAtAdmission =
                doc?.type === "document" && doc.kind === "change"
                    ? ((
                          doc.value as {
                              items: Record<string, Awaited<ReturnType<typeof scheduleOf>>>;
                          }
                      ).items[schedule.id]?.gatePending?.requestId ?? "missing")
                    : "missing";
        },
        end() {},
    });

    t.after(() => observer.detach());

    await due(home, (item) => item?.gatePending?.chat === Number(destination));
    assert.equal(
        pendingAtAdmission,
        expected,
        "the first native admission committed its gate pending together",
    );
    const pending = await scheduleOf(home);

    await app.schedules.configureRun(asChat(home), schedule.id);
    const switched = await scheduleOf(home);

    assert.equal(switched.next, pending.next);
    assert.equal(switched.content, pending.content);
    assert.deepEqual(switched.every, pending.every);
    assert.deepEqual(switched.gatePending, pending.gatePending);
    await app.schedules.setGate(asChat(home), schedule.id, "second");
    hold.resolve();
    await until(
        async () => (await scheduleOf(home)).gatePending === undefined,
        "old destination settled",
    );

    assert.equal((await userEntries(destination)).length, 1);
    assert.equal(runChats(home).length, 0);
    assert.equal((await scheduleOf(home)).gateState, undefined);
});

test("a changed inherited pin invalidates a due reservation before chat creation", async () => {
    const { sessionId: home, schedule } = await newRoutine("changed-pin");
    const item = await scheduleOf(home);
    const other = await newSession(app);

    await app.commands.configure(other, owner(app), { thinkingLevel: "medium" });
    await app.schedules.setRunIn(asChat(home), schedule.id, Number(other));
    await app.schedules.configureRun(asChat(home), schedule.id);
    assert.notDeepEqual((await scheduleOf(home)).perRun, item.perRun);
    await assert.rejects(startRunChat(app, asChat(home), item, "stale", true), /changed before/);
    assert.equal((await scheduleOf(home)).runAllocation, undefined);
    assert.equal(runChats(home).length, 0);
});

test("scheduled replay after chat creation uses the same destination even after re-pointing", async () => {
    const { sessionId: home, schedule } = await newRoutine("create-replay");
    const item = await scheduleOf(home);
    const req = ownRequest(owner(app).id, `schedule-${String(item.taskId)}-0`);
    const fresh = await startRunChat(app, asChat(home), item, req, true);
    const other = await newSession(app);

    await app.schedules.setRunIn(asChat(home), schedule.id, Number(other));
    await reopenAfter(item.next);
    await until(async () => (await scheduleOf(home))?.runs === 1, "first tick after restart");
    await until(
        async () => (await userEntries(fresh)).length === 1,
        "the allocated chat got the input",
    );
    assert.equal((await scheduleOf(home)).history?.at(-1)?.chat, Number(fresh));
    assert.equal((await userEntries(other)).length, 0);
    assert.equal((await userEntries(asChat(home))).length, 0);
    assert.equal(runChats(home).length, 1);
});

test("an allocated chat that becomes shared is refused on replay, never replaced or sent home", async () => {
    const { sessionId: home } = await newRoutine("private-replay");
    const item = await scheduleOf(home);
    const req = ownRequest(owner(app).id, `schedule-${String(item.taskId)}-0`);
    const allocated = await startRunChat(app, asChat(home), item, req, true);

    app.config.addUser("Read only fixture", "guest", [String(allocated)]);
    await reopenAfter(item.next);
    await until(
        async () => (await scheduleOf(home))?.admissionError !== undefined,
        "private admission refused",
    );
    assert.match((await scheduleOf(home)).admissionError!, /no longer available and private/);
    assert.equal((await userEntries(allocated)).length, 0);
    assert.equal((await userEntries(asChat(home))).length, 0);
    assert.equal(runChats(home).length, 1);
});

test("gated replay after admission wins over Run now, a crossed cap, and a detached gate", async () => {
    hold = Promise.withResolvers<void>();
    gateScript("once", "exit 9");
    const { sessionId: home, schedule } = await newRoutine("admit-replay", {
        gate: "once",
        text: "Check the inbox. HOLD_B2",
        budget: { unit: "cost", limit: 1 },
    });
    const original = await scheduleOf(home);
    const req = requestFor(owner(app).id, `schedule-${String(original.taskId)}-g0`);
    const fresh = await startRunChat(app, asChat(home), original, req, true);
    const conversation = await app.conversation(fresh);

    // Persist the scheduler's crash checkpoint with the actual native admission in the same commit.
    await app.harness.commit(async (tx) => {
        const item = (await tx.doc(ScheduleDoc, asChat(home))).items[schedule.id]!;

        item.sent = { requestId: req, chat: Number(fresh), provider: "faux" };
        item.gateDecision = {
            key: "0",
            requestId: req,
            phase: "decided",
            outcome: "wake",
            at: app.now(),
            proposedState: { stale: true },
        };
        await conversation.admit(tx, {
            type: "input",
            content: item.content,
            whenBusy: "followUp",
            requestId: req,
        });
    }, context);
    await until(() => received.length === 1, "the admitted wake started before finalization");
    await assert.rejects(
        app.schedules.runNow(asChat(home), schedule.id, { owner: true }),
        /already running/,
    );
    assert.equal(runChats(home).length, 1);
    hold.resolve();
    await until(() => !app.isBusy(fresh), "native turn settled before scheduler finalization");
    await recordCost(app, fresh, 2);
    assert.ok(
        app.spend.routineHeldBack(asChat(home)),
        "the new-send policy would refuse this tick",
    );
    await app.schedules.setGate(asChat(home), schedule.id, null);
    await reopenAfter(original.next);
    await until(
        async () => (await scheduleOf(home))?.runs === 1,
        "receipt finalized despite new policy",
    );
    const item = await scheduleOf(home);

    assert.equal(item.history?.length, 1);
    assert.equal(item.history?.[0]?.requestId, req);
    assert.equal(item.history?.[0]?.chat, Number(fresh));
    assert.equal(item.gateState, undefined);
    assert.equal(item.gateLog?.filter((entry) => entry.outcome === "woke").length, 1);
    assert.equal((await userEntries(fresh)).length, 1);
    assert.equal((await userEntries(asChat(home))).length, 0);
    assert.equal(received.length, 1);
});

for (const gated of [false, true]) {
    test(`a deleted allocation refuses only the ${gated ? "gated" : "ungated"} occurrence`, async () => {
        gateScript("deletion", `echo '{"wake":true,"state":{"count":2}}'`);
        const { sessionId: home, schedule } = await newRoutine(
            `deleted-${gated}`,
            gated ? { gate: "deletion" } : {},
        );
        const item = await scheduleOf(home);
        const requestId = gated
            ? requestFor(owner(app).id, `schedule-${String(item.taskId)}-g0`)
            : ownRequest(owner(app).id, `schedule-${String(item.taskId)}-0`);
        const chat = await startRunChat(app, asChat(home), item, requestId, true);

        await app.harness.commit(async (tx) => {
            (await tx.doc(SessionsDoc)).items[String(chat)]!.archived = true;
        }, context);
        await app.sessionCleanup.remove(owner(app).id, [Number(chat)]);
        assert.equal(
            app.isDeleted(chat),
            true,
            "the allocation was deleted through session cleanup",
        );

        if (gated) {
            await app.harness.commit(async (tx) => {
                (await tx.doc(ScheduleDoc, asChat(home))).items[schedule.id]!.gateState = {
                    count: 1,
                };
            }, context);
        }

        await reopenAfter(item.next);
        await until(async () => {
            const current = await scheduleOf(home);

            return current === undefined || current.next > item.next;
        }, "the unavailable occurrence resolved");
        const next = await scheduleOf(home);

        assert.equal(next?.id, schedule.id, "the repeating routine survives");
        assert.match(next.admissionError ?? "", /removed|gone/);
        assert.deepEqual(next.gateState, gated ? { count: 1 } : undefined);
        assert.equal(next.runAllocation, undefined);
        assert.equal(received.length, 0);
        assert.equal((await userEntries(asChat(home))).length, 0);
    });
}

test("a reserved chat with a prior direct input cannot receive the scheduled first turn", async () => {
    const { sessionId: home } = await newRoutine("not-pristine");
    const item = await scheduleOf(home);
    const requestId = ownRequest(owner(app).id, `schedule-${String(item.taskId)}-0`);
    const chat = await startRunChat(app, asChat(home), item, requestId, true);
    const listed = app.sessions(owner(app)).some((row) => row.id === Number(chat));

    assert.equal(
        app.canSee(owner(app), chat),
        false,
        "the direct link is not usable before admission",
    );
    // Even an internal native submit that does not go through the public visibility check cannot pollute the routine.
    await (
        await app.conversation(chat)
    ).submit({ type: "input", content: "Earlier native work" }, context);
    await until(
        async () => (await userEntries(chat)).length === 1 && !app.isBusy(chat),
        "direct input settled",
    );
    await reopenAfter(item.next);
    await until(
        async () => (await scheduleOf(home)).next > item.next,
        "scheduled attempt resolved",
    );
    assert.match((await scheduleOf(home)).admissionError ?? "", /already has work/);
    assert.equal(listed, false, "the unadmitted chat was not offered in standard pickers");
    assert.equal((await userEntries(chat)).length, 1);
    assert.equal(app.sessionMeta(chat)?.routineRun?.admitted, undefined);
    assert.equal(received.length, 0);
});

test("an allocated model that lost pinned thinking support is refused without calling it", async (t) => {
    const { sessionId: home, schedule } = await newRoutine("lost-thinking", { runIn: null });

    await app.harness.commit(async (tx) => {
        const agent = await tx.doc(AgentDoc, asChat(home));

        agent.model = { provider: "faux", modelId: "faux-2" };
        agent.thinkingLevel = "medium";
    }, context);
    await app.schedules.configureRun(asChat(home), schedule.id);
    const item = await scheduleOf(home);
    const req = ownRequest(owner(app).id, `schedule-${String(item.taskId)}-0`);
    const chat = await startRunChat(app, asChat(home), item, req, true);
    const available = app.models
        .getAvailableSnapshot()
        .map((entry) =>
            entry.provider === "faux" && entry.id === "faux-2"
                ? { ...entry, reasoning: false }
                : entry,
        );

    assert.equal((await app.agentState(chat))?.thinkingLevel, "medium");
    t.mock.method(app.models, "getAvailableSnapshot", () => available);
    await due(home, (next) => next.next > item.next);
    assert.match(
        (await scheduleOf(home)).admissionError ?? "",
        /does not support thinking level medium/,
    );
    assert.equal((await userEntries(chat)).length, 0);
    assert.equal((await userEntries(asChat(home))).length, 0);
    assert.equal(received.length, 0);
});

test("a run whose exact model vanished is refused without falling back or spending", async (t) => {
    const { sessionId: home } = await newRoutine("unavailable");
    const available = app.models.getAvailableSnapshot().filter((model) => model.id !== "faux-1");

    t.mock.method(app.models, "getAvailableSnapshot", () => available);

    await due(home, (item) => item?.admissionError !== undefined);
    assert.match((await scheduleOf(home)).admissionError ?? "", /faux\/faux-1 is unavailable/);
    assert.equal((await userEntries(asChat(home))).length, 0);
    assert.equal(runChats(home).length, 0);
});

test("B1 spend adds across fresh runs but not the owner's continuation", async () => {
    const { sessionId: home, schedule } = await newRoutine("spend", {
        budget: { unit: "cost", limit: 1 },
    });
    const id = asChat(home);

    await due(home, (item) => item?.runs === 1);
    const first = asChat((await scheduleOf(home)).history![0]!.chat!);

    await until(() => !app.isBusy(first), "first run done");
    await recordCost(app, first, 0.6);
    await say(app, first, "Continue as owner");
    await until(
        async () => (await userEntries(first)).length === 2 && !app.isBusy(first),
        "owner continuation done",
    );
    await recordCost(app, first, 5);
    assert.equal(app.spend.routineHeldBack(id), undefined);

    await due(home, (item) => item?.runs === 2);
    const second = asChat((await scheduleOf(home)).history![1]!.chat!);

    assert.notEqual(first, second);
    await until(() => !app.isBusy(second), "second run done");
    await recordCost(app, second, 0.6);
    await assert.rejects(
        app.schedules.runNow(id, schedule.id, { owner: true }),
        /spend|budget|cap/i,
    );
    assert.equal(runChats(home).length, 2);
});

test("observer retention purges only idle, unadmitted chats strictly older than a day", async () => {
    const { sessionId } = await newRoutine("observers");
    const home = asChat(sessionId);
    const schedule = await scheduleOf(sessionId);
    const reserve = (key: string) => startRunChat(app, home, schedule, key);
    const old = await reserve("old");
    const archived = await reserve("archived");
    const young = await reserve("young");
    const boundary = await reserve("boundary");
    const working = await reserve("working");
    const sleeping = await reserve("sleeping");
    const admitted = await reserve("admitted");

    hold = Promise.withResolvers<void>();
    await (await app.conversation(working)).submit({ type: "input", content: "HOLD_B2" }, context);
    await until(() => app.isBusy(working), "observer has a live run");
    await app.schedules.add(sleeping, { when: "in 1h pending work", by: owner(app) });
    const now = app.now();
    const cutoff = now - 86_400_000;

    app.config.setLimits({ routineRunArchiveDays: 7 });
    await app.harness.commit(async (tx) => {
        const { items } = await tx.doc(SessionsDoc);

        for (const id of [old, archived, working, sleeping, admitted]) {
            items[String(id)]!.updatedAt = cutoff - 1;
        }

        items[String(boundary)]!.updatedAt = cutoff;
        items[String(archived)]!.archived = true;
        items[String(admitted)]!.routineRun!.admitted = true;
    }, context);
    await archiveRoutineRuns(app, now);
    const { items } = (await app.harness.snapshot(SessionsDoc, context))!;

    for (const id of [old, archived]) {
        assert.equal(items[String(id)], undefined);
        assert.ok(app.deletedSession(id), "tombstone protects the removed chat");
    }

    for (const id of [young, boundary, working, sleeping, admitted]) {
        assert.ok(items[String(id)]);
        assert.notEqual(items[String(id)]!.archived, true);
    }
});

test("retrying a script attempt returns its recorded outcome without running the script again", async () => {
    gateScript("digest", `echo '{"wake":true,"context":"first result"}'`);
    const { sessionId, schedule } = await newRoutine("retry-script", {
        gate: "digest",
        script: true,
    });
    const run = () =>
        app.schedules.runNow(asChat(sessionId), schedule.id, {
            owner: true,
            attempt: "retry-script-1",
        });

    assert.deepEqual((await run())?.ran, { outcome: "delivered" });
    gateScript("digest", "exit 3");
    assert.deepEqual((await run())?.ran, { outcome: "delivered" });
    assert.equal((await scheduleOf(sessionId)).history?.length, 1);
    assert.equal(runChats(sessionId).length, 1);
});

test("archive rechecks old chats that are actually busy, fresh, or deleted", async (t) => {
    hold = Promise.withResolvers<void>();
    const { sessionId: home, schedule } = await newRoutine("archive-active", { text: "HOLD_B2" });

    await app.schedules.runNow(asChat(home), schedule.id, { owner: true });
    const busy = asChat((await scheduleOf(home)).history![0]!.chat!);

    await until(() => app.isBusy(busy), "the run is active");
    const idle = await startRunChat(app, asChat(home), await scheduleOf(home), "idle");
    const gone = await startRunChat(app, asChat(home), await scheduleOf(home), "gone");
    const old = Date.now() - 3 * 86_400_000;
    const stale = JSON.parse(JSON.stringify(app.sessionCatalogue())) as Record<string, SessionMeta>;

    for (const id of [busy, idle, gone]) {
        stale[String(id)]!.updatedAt = old;
    }

    await app.harness.commit(async (tx) => {
        const { items } = await tx.doc(SessionsDoc);

        items[String(busy)]!.updatedAt = old;
        delete items[String(gone)];
    }, context);
    app.config.setLimits({ routineRunArchiveDays: 1 });
    const scan = t.mock.method(app, "sessionCatalogue", () => stale);

    await archiveRoutineRuns(app);
    scan.mock.restore();
    assert.equal(app.sessionMeta(busy)?.archived, undefined);
    assert.equal(app.sessionMeta(idle)?.archived, undefined);
    assert.equal(app.sessionMeta(gone), undefined);
    hold.resolve();
});
