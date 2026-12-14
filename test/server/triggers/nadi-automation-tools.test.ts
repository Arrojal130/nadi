// B1b: Bot automation tools (`gate`, `routine`, `webhook`) — direct private owner turn provenance,
// Host gate fs safety, webhook credential containment, opt-in default isolation, and isolated ref checks.
import {
    cleanUp,
    context,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type Message, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { HooksDoc } from "../../../src/server/storage/docs.ts";
import { readGateScript, writeGateScript } from "../../../src/server/access/gates.ts";
import { startProfileSession } from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import { createRoutine } from "../../../src/server/triggers/routines.ts";
import { ownRequest, requestFor } from "../../../src/server/sessions/submissions/requests.ts";

after(cleanUp);

const SAMPLE_GATE = `#!/usr/bin/env node
const fs = require("node:fs");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const wake = input.event?.payload?.wake !== false;
process.stdout.write(JSON.stringify({ wake, context: wake ? "ok" : undefined, state: { seen: true } }));
`;

const toolCall = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
    fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

function toolResults(messages: readonly Message[]): ToolResultMessage[] {
    return messages.filter((m): m is ToolResultMessage => m.role === "toolResult");
}

function resultText(result: ToolResultMessage | undefined): string {
    return (result?.content ?? [])
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n");
}

async function setFauxModel(app: Awaited<ReturnType<typeof openApp>>, id: ConversationId) {
    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
}

test("direct private owner turn discovers tools via tool_search, manages gates/routines/webhooks, and never leaks credentials", async () => {
    const dataDir = mkdtempSync(join(root, "b1b-happy-"));
    const results: Record<string, { text: string; isError: boolean }> = {};
    let step = 0;
    let createdSession = 0;
    let createdSchedule = "";
    let genericHookId = "";
    let signedHookId = "";

    const app = await openApp(
        scriptedModel((req) => {
            const last = toolResults(req.messages).at(-1);

            if (last !== undefined) {
                results[`step${String(step)}`] = {
                    text: resultText(last),
                    isError: last.isError === true,
                };
            }

            step += 1;

            if (step === 1) {
                return toolCall("tool_search", { query: "gate routine webhook" });
            }

            if (step === 2) {
                return toolCall("codemode", {
                    code: `return await tools.gate({ action: "write", name: "smoke-bot", content: ${JSON.stringify(SAMPLE_GATE)} });`,
                });
            }

            if (step === 3) {
                return toolCall("codemode", {
                    code: `return await tools.gate({ action: "read", name: "smoke-bot" });`,
                });
            }

            if (step === 4) {
                return toolCall("codemode", {
                    code: `return await tools.gate({ action: "test", name: "smoke-bot", eventKind: "webhook", payload: { wake: false } });`,
                });
            }

            if (step === 5) {
                return toolCall("codemode", {
                    code: `return await tools.routine({ action: "create", bot: "Scout", title: "Bot Routine", when: "every day 9:00", prompt: "Check status.", gate: "smoke-bot", budgetUnit: "cost", budgetLimit: 0.25 });`,
                });
            }

            if (step === 6) {
                const match = /\/s\/(\d+), schedule ([^)]+)/.exec(results.step5?.text ?? "");

                createdSession = Number(match?.[1] ?? 0);
                createdSchedule = match?.[2] ?? "";

                return toolCall("codemode", {
                    code: `return await tools.webhook({ action: "add", name: "Bot Hook", instructions: "Handle alert.", target: "", signed: false, gate: " " });`,
                });
            }

            if (step === 7) {
                const match = /\(([^)]+)\) targeting/.exec(results.step6?.text ?? "");

                genericHookId = match?.[1] ?? "";

                return toolCall("codemode", {
                    code: `return await tools.webhook({ action: "set_gate", id: ${JSON.stringify(genericHookId)}, gate: "smoke-bot" });`,
                });
            }

            if (step === 8) {
                return toolCall("codemode", {
                    code: `return await tools.webhook({ action: "add", name: "Signed Hook", instructions: "PR.", target: ${String(createdSession)}, signed: true });`,
                });
            }

            if (step === 9) {
                const match = /\(([^)]+)\) targeting/.exec(results.step8?.text ?? "");

                signedHookId = match?.[1] ?? "";

                return toolCall("codemode", {
                    code: `return await tools.webhook({ action: "rotate", id: ${JSON.stringify(signedHookId)} });`,
                });
            }

            if (step === 10) {
                return toolCall("codemode", {
                    code: `return await tools.routine({ action: "list" });`,
                });
            }

            if (step === 11) {
                return toolCall("codemode", {
                    code: `return await tools.routine({ action: "cancel", session: ${String(createdSession)}, scheduleId: ${JSON.stringify(createdSchedule)} });`,
                });
            }

            if (step === 12) {
                return toolCall("codemode", {
                    code: `return await tools.webhook({ action: "remove", id: ${JSON.stringify(genericHookId)} });`,
                });
            }

            if (step === 13) {
                return toolCall("codemode", {
                    code: `return await tools.gate({ action: "delete", name: "smoke-bot" });`,
                });
            }

            return fauxAssistantMessage([fauxText("all done")]);
        }),
        dataDir,
    );

    try {
        const me = owner(app);

        await app.bots.create(me, {
            name: "Scout",
            instructions: "Scout.",
            kind: "host",
            folder: work,
        });
        const bot = await app.bots.create(me, {
            name: "Operator",
            instructions: "Automate.",
            kind: "host",
            folder: work,
        });

        await setFauxModel(app, bot.id);
        await app.toolPolicies.save(me, bot.id, {
            toolGroups: ["nadi-scheduling-tools", "nadi-tool-helpers"],
        });
        await say(app, bot.id, "Discover and exercise automation tools.");

        assert.equal(results.step1?.isError, false, results.step1?.text ?? "");
        assert.match(results.step1?.text ?? "", /\bgate\b/);
        assert.match(results.step1?.text ?? "", /\broutine\b/);
        assert.match(results.step1?.text ?? "", /\bwebhook\b/);
        assert.equal(results.step2?.isError, false, results.step2?.text ?? "");
        assert.match(results.step2?.text ?? "", /Saved runnable gate “smoke-bot”/);
        assert.equal(results.step3?.isError, false, results.step3?.text ?? "");
        assert.match(results.step3?.text ?? "", /#\!\/usr\/bin\/env node/);
        assert.equal(results.step4?.isError, false, results.step4?.text ?? "");
        assert.match(results.step4?.text ?? "", /"outcome": "skipped"/);
        assert.equal(results.step5?.isError, false, results.step5?.text ?? "");
        assert.ok(createdSession > 0 && createdSchedule !== "", results.step5?.text ?? "");

        // Verify actual stored hook secrets never appear in any tool result.
        const storedHooks = await app.harness.snapshot(HooksDoc, context);
        const signedRecord = storedHooks?.items[signedHookId];

        assert.ok(signedRecord?.secret, "signed hook stored with secret");
        assert.equal(signedRecord.target, createdSession);
        assert.match(results.step6?.text ?? "", new RegExp(`targeting /s/${String(bot.id)} \\(`));

        for (const key of ["step6", "step7", "step8", "step9", "step10"]) {
            const text = results[key]?.text ?? "";

            assert.equal(results[key]?.isError, false, `${key}: ${text}`);
            assert.doesNotMatch(text, /\/hook\//, `${key} leaked hook path`);
            assert.ok(!text.includes(signedRecord.secret), `${key} leaked signed secret`);
        }

        // routine list includes `next ...`.
        assert.match(results.step10?.text ?? "", /Bot Routine/);
        assert.match(results.step10?.text ?? "", /next /);
        assert.equal(results.step11?.isError, false, results.step11?.text ?? "");
        assert.equal(results.step12?.isError, false, results.step12?.text ?? "");
        assert.equal(results.step13?.isError, false, results.step13?.text ?? "");
        assert.match(results.step13?.text ?? "", /Deleted gate “smoke-bot”/);
    } finally {
        await app.close();
    }
});

test("routine drops an all-placeholder budget but rejects partial and zero spend caps", async (t) => {
    const budgets = [
        { budgetUnit: "", budgetLimit: 0 },
        { budgetUnit: "", budgetLimit: 5 },
        { budgetUnit: "cost", budgetLimit: 0 },
    ];
    const app = await openApp(
        scriptedModel((req) => {
            const budget = budgets[toolResults(req.messages).length];

            return budget === undefined
                ? fauxAssistantMessage([fauxText("done")])
                : toolCall("routine", {
                      action: "create",
                      bot: "Scout",
                      when: "every day 9:00",
                      prompt: "Check status.",
                      ...budget,
                  });
        }),
        mkdtempSync(join(root, "b1b-budget-")),
    );

    t.after(() => app.close());
    await app.bots.create(owner(app), {
        name: "Scout",
        instructions: "Scout.",
        kind: "host",
        folder: work,
    });
    const id = await newSession(app);

    await loadTools(app, id, "routine");
    await say(app, id, "Create a routine.");
    const { messages } = await (await app.conversation(id)).context(context);
    const [created, partial, zero] = toolResults(messages);

    assert.equal(created?.isError, false, resultText(created));
    assert.match(resultText(created), /Created routine/);
    assert.equal(partial?.isError, true);
    assert.match(resultText(partial), /budget\.?unit/i);
    assert.equal(zero?.isError, true);
    assert.match(resultText(zero), /positive dollar amount/);
});

test("a bot's reminder runs once and drops; the same title again and past its limit are refused", async (t) => {
    const calls: Record<string, string | number>[] = [
        { action: "create", title: "Water plants", when: "tomorrow 9:00", times: 1 },
        { action: "create", title: "water plants ", when: "every day 9:00" },
        { action: "list" },
        { action: "create", title: "Stretch", when: "every day 10:00" },
    ];
    const app = await openApp(
        scriptedModel((req) => {
            const call = calls[toolResults(req.messages).length];

            return call === undefined
                ? fauxAssistantMessage([fauxText("done")])
                : toolCall("routine", { bot: "Scout", prompt: "Remind me.", ...call });
        }),
        mkdtempSync(join(root, "routine-clutter-")),
    );

    t.after(() => app.close());
    await app.bots.create(owner(app), {
        name: "Scout",
        instructions: "Scout.",
        kind: "host",
        folder: work,
    });
    const limit = app.config.limit.bind(app.config);

    t.mock.method(app.config, "limit", (key: Parameters<typeof limit>[0]) =>
        key === "botRoutines" ? 1 : limit(key),
    );
    const id = await newSession(app);

    await loadTools(app, id, "routine");
    await say(app, id, "Remind me.");
    const { messages } = await (await app.conversation(id)).context(context);
    const [created, again, list, over] = toolResults(messages);

    assert.match(resultText(created), /once, .*removed from Routines when done/);
    assert.equal(again?.isError, true, resultText(again));
    assert.match(resultText(again), /already exists for this bot/);
    assert.match(resultText(list), /1 run left, then removed/);
    assert.equal(over?.isError, true, resultText(over));
    assert.match(resultText(over), /already made 1 routines/);
    const made = Object.values(app.sessionCatalogue()).filter((meta) => meta.routineMadeBy);

    assert.equal(made.length, 1);
});

test("external webhooks and shared targets are blocked, while delegations, bot-mail, requested-result, and routines work", async () => {
    const dataDir = mkdtempSync(join(root, "b1b-sec-"));
    const events: { call: number; isError: boolean; text: string }[] = [];
    const seenIds = new Set<string>();
    let calls = 0;
    let finished = false;

    const app = await openApp(
        scriptedModel((req) => {
            const last = toolResults(req.messages).at(-1);

            if (last !== undefined && !seenIds.has(last.toolCallId)) {
                seenIds.add(last.toolCallId);
                events.push({
                    call: calls,
                    isError: last.isError === true,
                    text: resultText(last),
                });
            }

            calls += 1;

            // Turn 1: external webhook (`p:<owner>:hook-ext-1`) — blocked on write, test, list, webhook add.
            if (calls === 1) {
                return toolCall("gate", {
                    action: "write",
                    name: "injected",
                    content: SAMPLE_GATE,
                });
            }

            if (calls === 2) {
                return toolCall("gate", { action: "test", name: "existing" });
            }

            if (calls === 3) {
                return toolCall("gate", { action: "list" });
            }

            if (calls === 4) {
                return toolCall("webhook", {
                    action: "add",
                    name: "Injected",
                    instructions: "pwn",
                });
            }

            if (calls === 5) {
                return fauxAssistantMessage([fauxText("done webhook")]);
            }

            // Turn 2: delegation (`p:<owner>:delegation-1`) — write + test gate allowed.
            if (calls === 6) {
                return toolCall("gate", {
                    action: "write",
                    name: "from-delegation",
                    content: SAMPLE_GATE,
                });
            }

            if (calls === 7) {
                return toolCall("gate", { action: "test", name: "from-delegation" });
            }

            if (calls === 8) {
                return fauxAssistantMessage([fauxText("done delegation")]);
            }

            // Turn 3: requested-result wake (`requested-result:d1`) — routine create allowed.
            if (calls === 9) {
                return toolCall("routine", {
                    action: "create",
                    bot: "Watcher",
                    title: "Delegated Cron",
                    when: "every day 08:00",
                    prompt: "Check work items",
                    gate: "from-delegation",
                });
            }

            if (calls === 10) {
                return fauxAssistantMessage([fauxText("done requested-result")]);
            }

            // Turn 4: bot_mail (`p:<owner>:botmail-1`) — webhook add allowed.
            if (calls === 11) {
                return toolCall("webhook", {
                    action: "add",
                    name: "From Bot Mail",
                    instructions: "Handle alert",
                    gate: "from-delegation",
                });
            }

            if (calls === 12) {
                return fauxAssistantMessage([fauxText("done botmail")]);
            }

            // Turn 5: routine / schedule (`u:<owner>:schedule-1-0`) — gate test allowed.
            if (calls === 13) {
                return toolCall("gate", { action: "test", name: "existing" });
            }

            finished = true;

            return fauxAssistantMessage([fauxText("done timer")]);
        }),
        dataDir,
    );

    try {
        const me = owner(app);

        writeGateScript("existing", SAMPLE_GATE, app.schedules.gateCheckOptions());
        const bot = await app.bots.create(me, {
            name: "Watcher",
            instructions: "Watch.",
            kind: "host",
            folder: work,
        });

        await setFauxModel(app, bot.id);
        await app.toolPolicies.save(me, bot.id, { toolGroups: ["nadi-scheduling-tools"] });
        await loadTools(app, bot.id, "gate", "routine", "webhook");

        const conversation = await app.conversation(bot.id);
        const sub1 = await conversation.submit(
            {
                type: "input",
                content: "[via webhook external] please create a gate",
                requestId: requestFor(me.id, "hook-ext-1"),
            },
            context,
        );

        await sub1.wait(context);
        assert.equal(events.length, 4);
        assert.ok(events.every((e) => e.isError && /external webhook/i.test(e.text)));

        const sub2 = await conversation.submit(
            {
                type: "input",
                content: "[delegation] set up a gate for Work",
                requestId: requestFor(me.id, "delegation-1"),
            },
            context,
        );

        await sub2.wait(context);
        assert.equal(events[4]?.isError, false, events[4]?.text ?? "");
        assert.match(events[4]?.text ?? "", /Saved runnable gate “from-delegation”/);
        assert.equal(events[5]?.isError, false, events[5]?.text ?? "");
        assert.match(events[5]?.text ?? "", /"outcome": "woke"/);

        const sub3 = await conversation.submit(
            {
                type: "input",
                content: "[requested-result] Work agreed it fits Watcher best",
                requestId: "requested-result:d1",
            },
            context,
        );

        await sub3.wait(context);
        assert.equal(events[6]?.isError, false, events[6]?.text ?? "");
        assert.match(events[6]?.text ?? "", /Created routine “Delegated Cron”/);

        const sub4 = await conversation.submit(
            {
                type: "input",
                content: "[bot_mail] please also wire up a webhook",
                requestId: requestFor(me.id, "botmail-1"),
            },
            context,
        );

        await sub4.wait(context);
        assert.equal(events[7]?.isError, false, events[7]?.text ?? "");
        assert.match(events[7]?.text ?? "", /Created webhook “From Bot Mail”/);

        const sub5 = await conversation.submit(
            {
                type: "input",
                content: "[scheduled] verify gate",
                requestId: ownRequest(me.id, "schedule-1-0"),
            },
            context,
        );

        await sub5.wait(context);
        await until(() => finished, "timer turn finished");
        assert.equal(events[8]?.isError, false, events[8]?.text ?? "");
        assert.match(events[8]?.text ?? "", /"outcome": "woke"/);

        // Shared target (active invite) rejected on webhook add.
        const app2Errors: string[] = [];
        let sharedTargetId = 0;
        const app2 = await openApp(
            scriptedModel((req) => {
                const last = toolResults(req.messages).at(-1);

                if (last?.isError) {
                    app2Errors.push(resultText(last));

                    return fauxAssistantMessage([fauxText("denied")]);
                }

                return toolCall("webhook", {
                    action: "add",
                    name: "SharedTarget",
                    instructions: "hi",
                    target: sharedTargetId,
                });
            }),
            mkdtempSync(join(root, "b1b-target-")),
        );

        try {
            const me2 = owner(app2);
            const sharedTarget2 = await newSession(app2);

            sharedTargetId = Number(sharedTarget2);
            app2.config.addInvite("invite-b1b-1", {
                role: "guest",
                session: String(sharedTarget2),
                expiresAt: app2.now() + 3_600_000,
                createdBy: me2.id,
            });
            const privateBot = await app2.bots.create(me2, {
                name: "PrivateBot",
                instructions: "Work.",
                kind: "host",
                folder: work,
            });

            await setFauxModel(app2, privateBot.id);
            await app2.toolPolicies.save(me2, privateBot.id, {
                toolGroups: ["nadi-scheduling-tools"],
            });
            await loadTools(app2, privateBot.id, "webhook");
            await say(app2, privateBot.id, "Add a webhook to that shared session.");
            assert.equal(app2Errors.length, 1);
            assert.match(app2Errors[0] ?? "", /must be a private owner session/i);
        } finally {
            await app2.close();
        }
    } finally {
        await app.close();
    }
});

test("gate delete blocks isolated hook ref with triggers off and archived schedule ref", async () => {
    const dataDir = mkdtempSync(join(root, "b1b-refs-"));
    const errors: string[] = [];
    let step = 0;

    const app = await openApp(
        scriptedModel((req) => {
            const last = toolResults(req.messages).at(-1);

            if (last?.isError) {
                errors.push(resultText(last));
            }

            step += 1;

            if (step === 1) {
                return toolCall("gate", { action: "delete", name: "hook-only" });
            }

            if (step === 2) {
                return toolCall("gate", { action: "delete", name: "arch-only" });
            }

            return fauxAssistantMessage([fauxText("done")]);
        }),
        dataDir,
    );

    try {
        const me = owner(app);

        writeGateScript("hook-only", SAMPLE_GATE, app.schedules.gateCheckOptions());
        writeGateScript("arch-only", SAMPLE_GATE, app.schedules.gateCheckOptions());
        const target = await newSession(app);

        await app.hooks.add(me, target, {
            name: "OffHook",
            instructions: "hi",
            signed: false,
            gate: "hook-only",
        });
        await app.setExtensionEnabled(me, "triggers.ts", false);

        const scout = await app.bots.create(me, {
            name: "ScoutRef",
            instructions: "Scout.",
            kind: "host",
            folder: work,
        });
        const created = await createRoutine(app, me, {
            attemptId: "arch-ref-1",
            bot: scout.bot.id,
            title: "Archived Routine",
            text: "Check.",
            when: "every day 9:00",
            zone: "Europe/Madrid",
            gate: "arch-only",
        });

        await app.commands.updateSession(created.sessionId as unknown as ConversationId, me, {
            archived: true,
        });

        const bot = await app.bots.create(me, {
            name: "Cleaner",
            instructions: "Clean.",
            kind: "host",
            folder: work,
        });

        await setFauxModel(app, bot.id);
        await app.toolPolicies.save(me, bot.id, { toolGroups: ["nadi-scheduling-tools"] });
        await loadTools(app, bot.id, "gate");
        await say(app, bot.id, "Delete both gates.");

        assert.equal(errors.length, 2, JSON.stringify(errors));
        assert.match(errors[0] ?? "", /webhook “OffHook”/);
        assert.match(errors[1] ?? "", /Archived Routine/);
    } finally {
        await app.close();
    }
});

test("gate filesystem helpers reject invalid names, leading-space/missing shebang, >64KiB, symlinks, and workspace dir", () => {
    const dataDir = mkdtempSync(join(root, "b1b-fs-"));
    const opts = { dataDir, forbiddenRoots: [join(dataDir, "bot-ws")] };

    assert.throws(() => writeGateScript("../escape", SAMPLE_GATE, opts), /1–40 lowercase/);
    assert.throws(() => writeGateScript("no-shebang", "console.log(1)\n", opts), /shebang/);
    assert.throws(
        () => writeGateScript("space-shebang", " #!/usr/bin/env node\n", opts),
        /shebang/,
    );
    assert.throws(
        () => writeGateScript("too-big", `#!/usr/bin/env node\n// ${"a".repeat(70_000)}\n`, opts),
        /limited to/,
    );

    const gatesDir = join(dataDir, "gates");

    mkdirSync(gatesDir, { recursive: true, mode: 0o700 });
    chmodSync(gatesDir, 0o700);
    const outside = join(dataDir, "secret.txt");

    writeFileSync(outside, "#!/usr/bin/env node\n", { mode: 0o700 });
    symlinkSync(outside, join(gatesDir, "link-gate"));
    assert.throws(() => readGateScript("link-gate", opts), /symlink/);
    assert.throws(() => writeGateScript("link-gate", SAMPLE_GATE, opts), /symlink/);

    assert.throws(
        () =>
            writeGateScript("bad-dir", SAMPLE_GATE, {
                dataDir: join(dataDir, "bot-ws"),
                forbiddenRoots: [join(dataDir, "bot-ws")],
            }),
        /inside a bot workspace/,
    );
});

test("opt-in policy isolation: default & frozen non-main bots exclude automation tools; Host Om & group followers include them", async () => {
    const dataDir = mkdtempSync(join(root, "b1b-groups-"));
    const app = await openApp(
        scriptedModel(() => fauxAssistantMessage([fauxText("ok")])),
        dataDir,
        undefined,
        { mainBot: true },
    );

    try {
        assert.ok(app.config.deferredTools.includes("gate"));
        assert.ok(app.config.deferredTools.includes("routine"));
        assert.ok(app.config.deferredTools.includes("webhook"));

        const me = owner(app);

        // 1. Default-policy non-main bot & its frozen fresh chat must NOT implicitly receive gate/routine/webhook.
        const defaultBot = await app.bots.create(me, {
            name: "DefaultBot",
            instructions: "Work.",
            kind: "host",
            folder: work,
        });
        const frozenFresh = await startProfileSession(app, me, defaultBot.id, "fresh-default-1");
        const defaultAllowed = await app.toolPolicies.allows(defaultBot.id, context);
        const frozenAllowed = await app.toolPolicies.allows(frozenFresh.id, context);

        assert.equal(defaultAllowed("gate"), false);
        assert.equal(defaultAllowed("routine"), false);
        assert.equal(defaultAllowed("webhook"), false);
        assert.equal(frozenAllowed("gate"), false);
        assert.equal(frozenAllowed("routine"), false);
        assert.equal(frozenAllowed("webhook"), false);

        // 2. Main Om (bot.main === true) DOES receive gate/routine/webhook by default.
        const mainBotId = app.sessionTools.mainBotSession();

        assert.ok(mainBotId !== undefined, "main bot exists");
        const mainAllowed = await app.toolPolicies.allows(mainBotId, context);

        assert.equal(mainAllowed("gate"), true);
        assert.equal(mainAllowed("routine"), true);
        assert.equal(mainAllowed("webhook"), true);

        // 3. Restricted profile stays isolated.
        const restricted = await app.bots.create(me, {
            name: "Restricted",
            instructions: "Read only.",
            kind: "host",
            folder: work,
        });

        await app.toolPolicies.save(me, restricted.id, { tools: ["read"], toolGroups: [] });
        const restrictedAllowed = await app.toolPolicies.allows(restricted.id, context);

        assert.equal(restrictedAllowed("gate"), false);
        assert.equal(restrictedAllowed("routine"), false);
        assert.equal(restrictedAllowed("webhook"), false);
        assert.equal(restrictedAllowed("read"), true);
    } finally {
        await app.close();
    }
});
