// Session history: a bot reads its own other chats (Om: everyone's) through session_read, only in a turn the owner
// wrote in its own chat, never managing them; who owns a chat is what is stored; old modes keep their old admission.
import {
    type App,
    cleanUp,
    context,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    work,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ToolCall } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { BotPoliciesDoc, SessionsDoc } from "../../../../src/server/storage/docs.ts";
import { startProfileSession } from "../../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import { trialRecall } from "../../../../src/server/extensions/nadi-evals/trial-recall.ts";
import {
    assignBotHomeFolder,
    mutateBotHomeFolder,
} from "../../../../src/server/nadi/bots/bot-home.ts";

const data = join(root, "nadi-session-history-data");
const outputs = new Map<string, ToolCall[]>();
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const calls = role === "user" ? outputs.get(text.replace(/^\[[^\]]+\] /, "")) : undefined;

    return calls
        ? fauxAssistantMessage(calls, { stopReason: "toolUse" })
        : fauxAssistantMessage("done");
});
const MARK = "[history starts at the last reset; earlier messages are not read]";
let app: App;
let om: ConversationId;
let turn = 0;

before(async () => {
    app = await openApp(model, data, undefined, { mainBot: true });
    app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    om = app.sessionTools.mainBotSession()!;
    await faux(om);
});

after(async () => {
    await app?.close();
    cleanUp();
});

async function faux(id: ConversationId) {
    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
}

async function bot(name: string, system?: Record<string, boolean>) {
    const { id, bot } = await app.bots.create(
        owner(app),
        { name, role: "Helps", kind: "host", folder: work },
        undefined,
        system === undefined ? undefined : { tools: ["read"], system },
    );

    await faux(id);

    return { id, botId: bot.id };
}

async function result(id: ConversationId, name: string) {
    const entry = (await app.transcripts.allEntries(id, true)).findLast(
        (each) => each.kind === "toolResult" && each.name === name,
    );

    assert.equal(entry?.kind, "toolResult", `no ${name} result`);

    const details = entry.details as { sessionHistory?: boolean } | undefined;

    return { error: entry.isError, text: entry.text, details };
}

/** The model calls `name` with `args` in a turn the owner wrote in `id`. */
async function call(id: ConversationId, args: object, name = "session_read") {
    const text = `history call ${turn++}`;

    outputs.set(text, [fauxToolCall(name, args as never)]);
    await say(app, id, text);

    return result(id, name);
}

function parse(text: string) {
    const match = /<session-output>\n(.+)\n<\/session-output>$/s.exec(text);

    assert.ok(match, text.slice(0, 300));

    return JSON.parse(match[1]!);
}

async function ok(id: ConversationId, args: object) {
    const { error, text } = await call(id, args);

    assert.equal(error, false, text.slice(0, 300));

    return parse(text);
}

async function refused(id: ConversationId, args: object, why: RegExp) {
    const { error, text } = await call(id, args);

    assert.equal(error, true, text.slice(0, 300));
    assert.match(text, why);
}

async function write(id: ConversationId, ...texts: string[]) {
    await app.harness.commit(async (tx) => {
        for (const content of texts) {
            await tx.appendEntry(id, {
                kind: "pi.user",
                model: [{ role: "user", content, timestamp: Date.now() }],
            });
        }
    }, context);
}

async function meta(id: ConversationId, change: object) {
    await app.harness.commit(async (tx) => {
        Object.assign((await tx.doc(SessionsDoc)).items[String(id)]!, change);
    }, context);
}

async function forkOf(id: ConversationId) {
    await say(app, id, "fork point");
    const entryId = (await app.transcripts.allEntries(id, false)).findLast(
        (entry) => entry.kind === "assistant",
    )!.id;

    return (await app.commands.fork(id, owner(app), { entryId })).id;
}

const ids = (rows: { id: number }[]) => rows.map(({ id }) => id);

let routines = 0;

/** The model calls `name` with `args` in a routine (automation) turn in `id`. */
async function routine(id: ConversationId, args: object, name: string) {
    routines++;
    const added = await app.schedules.add(id, {
        when: `in ${40 + routines}m`,
        text: `routine probe ${routines}`,
        by: owner(app),
    });

    outputs.set(added.content.replace(/^\[[^\]]+\] /, ""), [fauxToolCall(name, args as never)]);
    await app.schedules.runNow(id, added.id);
    await (await app.conversation(id)).waitForIdle(context);

    return result(id, name);
}

test("Om lists every chat, filters markers and size, and pages past ten under a bound cursor", async function omListsFiltersAndPages() {
    const y = await bot("Yarrow");
    const pis: ConversationId[] = [];

    for (let index = 0; index < 12; index++) {
        pis.push(await newSession(app));
    }

    await meta(pis[3]!, { naming: { body: "Plan", status: "later", effort: "🔴" } });
    await meta(pis[4]!, { naming: { body: "Done", status: "close", effort: "🟢" } });

    const seen: number[] = [];
    let cursor: string | undefined;

    do {
        const page = await ok(om, {
            mode: "list",
            type: "pi",
            limit: 5,
            ...(cursor ? { cursor } : {}),
        });

        assert.ok(page.sessions.length <= 5);
        seen.push(...ids(page.sessions));
        cursor = page.nextCursor;
    } while (cursor);

    assert.equal(new Set(seen).size, seen.length, "no row twice");
    assert.ok(
        pis.every((id) => seen.includes(Number(id))),
        "all twelve, across pages",
    );
    assert.deepEqual(ids((await ok(om, { mode: "list", marker: "later" })).sessions), [
        Number(pis[3]),
    ]);
    assert.deepEqual(ids((await ok(om, { mode: "list", size: "S" })).sessions), [Number(pis[4])]);
    assert.ok(
        ids((await ok(om, { mode: "list", profile: "yarrow" })).sessions).includes(Number(y.id)),
    );

    // A cursor is bound to its filters and its caller.
    const first = await ok(om, { mode: "list", type: "pi", limit: 2 });

    await refused(om, { mode: "list", type: "fork", cursor: first.nextCursor }, /expired cursor/);
});

test("Om reads a chat after its last reset: head_tail, page from either end, whole long message, history search", async function omReadsAfterReset() {
    const y = await bot("Yucca");

    // Y's chat: three old messages, a reset, then forty, one long and multibyte.
    const long = "ñandú 🐦 ".repeat(900);

    await write(y.id, "before reset one", "before reset two", "before reset three");
    await app.commands.reset(y.id, owner(app), undefined);
    await write(y.id, ...Array.from({ length: 39 }, (_, index) => `after reset ${index}`), long);

    const ends = await ok(om, { mode: "head_tail", session: Number(y.id) });

    assert.equal(ends.note, MARK);
    assert.equal(ends.head[0].text, "after reset 0");
    assert.equal(ends.head.length, 5);
    assert.equal(ends.tail.length, 5);
    assert.equal(ends.between, 30);
    assert.doesNotMatch(JSON.stringify(ends), /before reset/);

    const start = await ok(om, { mode: "page", session: Number(y.id), limit: 15 });
    const next = await ok(om, {
        mode: "page",
        session: Number(y.id),
        limit: 15,
        cursor: start.nextCursor,
    });

    assert.equal(start.messages[0].text, "after reset 0");
    assert.equal(next.messages[0].text, "after reset 15");

    const end = await ok(om, { mode: "page", session: Number(y.id), from: "end", limit: 1 });
    const cut = end.messages[0];

    assert.equal(cut.clipped, true);

    // The whole long message, read on by offset: nothing lost, no surrogate split.
    let whole = "";
    let offset: number | undefined = 0;

    while (offset !== undefined && offset !== null) {
        const part = await ok(om, {
            mode: "read",
            scope: "history",
            session: Number(y.id),
            entryId: cut.entryId,
            offset,
        });

        whole += part.chunk?.text ?? part.text;
        offset = part.nextOffset;
    }

    assert.equal(whole, long);

    const hits: { sessionId: number }[] = [];
    let more: string | undefined;

    do {
        const found = await ok(om, {
            mode: "search",
            scope: "history",
            query: "after reset 7",
            ...(more ? { cursor: more } : {}),
        });

        hits.push(...found.hits);
        more = found.nextCursor ?? undefined;
    } while (more);

    assert.ok(hits.some((hit) => hit.sessionId === Number(y.id)));
    assert.equal((await result(om, "session_read")).details?.sessionHistory, true, "tagged");
});

test("a bot reads only its own chats; unresolved and left records are nobody's; Other Pi follows Session tools", async function botReadsOnlyItsOwn() {
    const x = await bot("Xenon");
    const y = await bot("Ymir");
    const z = await bot("Zinnia");
    const pi = await newSession(app);
    const fresh = (await startProfileSession(app, owner(app), x.id, "fresh-x")).id;
    const fork = await forkOf(x.id);
    const room = await newSession(app);

    await write(pi, "plain pi witness");
    await meta(fork, { archived: true });
    await meta(room, { groupRoom: { groupId: "left", botId: x.botId } });

    const xs = ids((await ok(x.id, { mode: "list", archived: "include" })).sessions);

    assert.ok(
        xs.includes(Number(fresh)) && xs.includes(Number(fork)),
        "its fresh chat and archived fork",
    );
    assert.ok(xs.includes(Number(pi)), "Other Pi follows Session tools (on)");
    assert.ok(!xs.includes(Number(y.id)) && !xs.includes(Number(om)), "not another bot's chats");
    await refused(x.id, { mode: "page", session: Number(y.id) }, /No such readable session/);
    await refused(y.id, { mode: "head_tail", session: Number(fork) }, /No such readable session/);

    // An unpublished room names no owner it can prove: nobody reads it, Om included.
    assert.ok(
        !ids((await ok(om, { mode: "list", archived: "include" })).sessions).includes(Number(room)),
    );
    await refused(om, { mode: "page", session: Number(room) }, /No such readable session/);

    // Session tools on, Other Pi off: history never shows other Pi; the old search still does.
    await app.toolPolicies.save(owner(app), z.id, { system: { sessionHistoryPi: false } });
    assert.ok(
        !ids((await ok(z.id, { mode: "list", archived: "include" })).sessions).includes(Number(pi)),
    );
    assert.deepEqual(
        (await ok(z.id, { mode: "search", scope: "history", query: "plain pi witness" })).hits,
        [],
    );
    assert.equal((await ok(z.id, { mode: "search", query: "plain pi witness" })).hits.length, 1);

    // History without Session tools: the old modes stay closed, so nothing marks a session as looked at.
    await app.toolPolicies.save(owner(app), z.id, {
        system: { sessionTools: false, sessionHistoryPi: false },
    });
    assert.ok((await ok(z.id, { mode: "list" })).sessions);
    await refused(z.id, { session: Number(pi) }, /Session tools are off here/);
    await refused(
        z.id,
        { mode: "search", query: "plain pi witness" },
        /Session tools are off here/,
    );
    await assert.rejects(app.sessionTools.stop(z.id, Number(pi)), /off here|Check|read/);
});

test("only a turn the owner wrote reads history, and only such a turn reads it back through chat_search", async function onlyOwnerTurnsReadHistory() {
    const y = await bot("Yew");

    await write(y.id, "secret yew plan");
    await loadTools(app, om, "codemode");
    assert.equal(
        (await call(om, { mode: "search", scope: "history", query: "secret yew plan" })).error,
        false,
    );
    const nested = await call(
        om,
        {
            code:
                'return await tools.session_read({mode: "head_tail", session: ' +
                Number(y.id) +
                "});",
        },
        "codemode",
    );

    assert.match(nested.text, /secret yew plan/);
    assert.equal(nested.details?.sessionHistory, true);

    // A routine turn in Om's own chat: no history read, and chat_search skips both earlier results.
    const ask = (text: string, args: object, name: string) =>
        outputs.set(text, [fauxToolCall(name, args as never)]);
    const routine = await app.schedules.add(om, {
        when: "in 30m",
        text: "routine look",
        by: owner(app),
    });

    ask(
        routine.content.replace(/^\[[^\]]+\] /, ""),
        { mode: "search", query: "secret yew plan" },
        "chat_search",
    );
    await app.schedules.runNow(om, routine.id);
    await (await app.conversation(om)).waitForIdle(context);
    assert.doesNotMatch((await result(om, "chat_search")).text, /secret yew plan/);

    const read = await app.schedules.add(om, {
        when: "in 31m",
        text: "routine read",
        by: owner(app),
    });

    ask(read.content.replace(/^\[[^\]]+\] /, ""), { mode: "list" }, "session_read");
    await app.schedules.runNow(om, read.id);
    await (await app.conversation(om)).waitForIdle(context);
    assert.match((await result(om, "session_read")).text, /owner wrote there/);

    // The owner's own turn reads it back.
    assert.match(
        (await call(om, { mode: "search", query: "secret yew plan" }, "chat_search")).text,
        /secret yew plan/,
    );
});

test("an owner's chat_search copy of history stays owner-only, directly and through Codemode", async function historyCopiesStayOwnerOnly() {
    const y = await bot("Yolk");
    const search = (query: string) => ({ mode: "search", query, kind: "toolResult" });
    const nested = (query: string) => ({
        code: `return await tools.chat_search(${JSON.stringify(search(query))});`,
    });

    await write(y.id, "hidden yolk note");
    await write(om, "plain omelette witness");
    await loadTools(app, om, "codemode");
    await call(om, { mode: "head_tail", session: Number(y.id) });
    await call(om, { mode: "search", query: "plain omelette witness" }, "chat_search");

    // The owner's copies of a history result carry its marker.
    const direct = await call(om, search("hidden yolk note"), "chat_search");

    assert.match(direct.text, /hidden yolk note/);
    assert.equal(direct.details?.sessionHistory, true, "direct copy tagged");
    const copy = (await app.transcripts.allEntries(om, true)).findLast(
        (entry) => entry.kind === "toolResult" && entry.name === "chat_search",
    )!.id;
    const scripted = await call(om, nested("hidden yolk note"), "codemode");

    assert.match(scripted.text, /hidden yolk note/);
    assert.equal(scripted.details?.sessionHistory, true, "Codemode copy tagged");

    // A routine turn in the same chat recovers no copy: search, read by id, or Codemode.
    const hidden = /hidden yolk note/;

    assert.doesNotMatch(
        (await routine(om, search("hidden yolk note"), "chat_search")).text,
        hidden,
    );
    assert.doesNotMatch(
        (await routine(om, { mode: "read", entryId: copy }, "chat_search")).text,
        hidden,
    );
    const scriptedRoutine = await routine(om, nested("hidden yolk note"), "codemode");

    assert.equal(scriptedRoutine.error, false, scriptedRoutine.text.slice(0, 300));
    assert.doesNotMatch(scriptedRoutine.text, hidden);

    // Ordinary results stay readable to the routine; the owner still reads the copies.
    assert.match(
        (await routine(om, search("plain omelette witness"), "chat_search")).text,
        /plain omelette witness/,
    );
    assert.match(
        (await routine(om, nested("plain omelette witness"), "codemode")).text,
        /plain omelette witness/,
    );
    assert.match((await call(om, search("hidden yolk note"), "chat_search")).text, hidden);
});

test("Session history's default reads the file and a partial override key by key", async function historyDefaultMergesKeys() {
    const x = await bot("Kale");
    const file = {
        tools: ["read"],
        system: {
            mail: false,
            chatSearch: false,
            botSettings: false,
            sessionTools: false,
            desktop: false,
        },
    };
    const stored = (override: object) =>
        app.harness.commit(async (tx) => {
            (await tx.doc(BotPoliciesDoc)).bots[x.botId] = { file, override } as never;
        }, context);

    // The file turns every group off; an override that sets one key leaves the rest as the file says.
    await stored({ system: { sessionTools: false } });
    await refused(x.id, { mode: "list" }, /session_read is off|not available/);
    await stored({ system: { chatSearch: true } });
    assert.ok(
        (await ok(x.id, { mode: "list" })).sessions,
        "one key on: history follows its default",
    );
});

test("startup keeps a Codemode-only session_read hidden yet usable, and still repairs a missing grant", async function codemodeHideSurvivesStartup() {
    const x = await bot("Quince");

    const hidden = async (id = x.id) => {
        const filter = (await app.agentState(id))?.modelTools;

        return !Array.isArray(filter) && filter?.remove?.includes("session_read") === true;
    };

    const usable = async (id: ConversationId) => {
        const code = 'return await tools.session_read({mode: "list"});';
        const { error, text } = await call(id, { code }, "codemode");

        assert.equal(error, false, text.slice(0, 300));
        assert.match(text, /"sessions":\s*\[/);
    };

    await app.toolPolicies.save(owner(app), x.id, { codemodeTools: ["session_read"] });
    assert.ok(await hidden(), "hidden from direct tools");
    await app.toolPolicies.resyncDeclarations();
    assert.ok(await hidden(), "stays hidden after startup");
    await usable(x.id);

    // An owner fork keeps its bot's placement through startup too.
    const fork = await forkOf(x.id);

    await faux(fork);
    assert.ok(await hidden(fork), "fork hidden");
    await app.toolPolicies.resyncDeclarations();
    assert.ok(await hidden(fork), "fork stays hidden after startup");
    await usable(fork);

    // A chat that lost the grant gets it back, still only through Codemode.
    await app.harness.commit(async (tx) => {
        const state = await tx.doc(AgentDoc, x.id);

        state.tools = Array.isArray(state.tools)
            ? state.tools.filter((name) => name !== "session_read")
            : { remove: [...(state.tools?.remove ?? []), "session_read"] };
    }, context);
    await app.toolPolicies.resyncDeclarations();
    const tools = (await app.agentState(x.id))?.tools;

    assert.ok(
        Array.isArray(tools)
            ? tools.includes("session_read")
            : !tools?.remove?.includes("session_read"),
        "grant repaired",
    );
    assert.ok(await hidden(), "still hidden");
    await usable(x.id);
});

test("a bot's fork alone shows its sidebar folder; another bot's filter finds nothing", async function forkFolders() {
    const x = await bot("Fennel");
    const y = await bot("Gorse");
    const fork = await forkOf(x.id);
    const { folders } = await mutateBotHomeFolder(app, owner(app), x.id, {
        action: "create",
        name: "Fennel lab",
    });

    await assignBotHomeFolder(app, owner(app), x.id, {
        sessionId: Number(fork),
        folderId: folders[0]!.id,
    });
    assert.deepEqual(ids((await ok(x.id, { mode: "list", organization: "fennel lab" })).sessions), [
        Number(fork),
    ]);
    assert.deepEqual(ids((await ok(om, { mode: "list", organization: "fennel lab" })).sessions), [
        Number(fork),
    ]);
    assert.deepEqual((await ok(y.id, { mode: "list", organization: "fennel lab" })).sessions, []);
});

test("defaults, opt-out at call time, Read-only kits, frozen chats after a restart, and no per-turn grant", async function defaultsOptOutAndRestart() {
    const readOnly = await bot("Rook", {
        mail: false,
        chatSearch: false,
        botSettings: false,
        sessionTools: false,
        desktop: false,
    });
    const settingsOff = await bot("Sage", { botSettings: false });
    const x = await bot("Xylem");
    const fork = await forkOf(x.id);
    const fresh = (await startProfileSession(app, owner(app), x.id, "fresh-frozen")).id;

    await faux(fork);
    await faux(fresh);
    await refused(readOnly.id, { mode: "list" }, /not available/);
    await app.toolPolicies.save(owner(app), readOnly.id, { system: { sessionHistory: true } });
    assert.ok((await ok(readOnly.id, { mode: "list" })).sessions);
    assert.ok(
        (await ok(settingsOff.id, { mode: "list" })).sessions,
        "only botSettings off: history on",
    );
    assert.ok((await ok(fork, { mode: "list" })).sessions, "owner fork");

    // A chat frozen before Session history, with no session_read stored: startup gives it the reader, once.
    await app.harness.commit(async (tx) => {
        const state = await tx.doc(AgentDoc, fresh);

        state.tools = Array.isArray(state.tools)
            ? state.tools.filter((name) => name !== "session_read")
            : { remove: [...(state.tools?.remove ?? []), "session_read"] };
    }, context);
    await app.close();
    app = await openApp(model, data, undefined, { mainBot: true });
    om = app.sessionTools.mainBotSession()!;
    const stored = (await app.agentState(fresh))?.tools;

    assert.ok(
        Array.isArray(stored)
            ? stored.includes("session_read")
            : !stored?.remove?.includes("session_read"),
    );

    let writes = 0;
    const commit = app.harness.commit.bind(app.harness);

    app.harness.commit = ((...args: Parameters<typeof commit>) => {
        writes++;

        return commit(...args);
    }) as typeof commit;
    await app.toolPolicies.reconcileHistoryExposure();
    app.harness.commit = commit;
    assert.equal(writes, 0, "a second pass writes nothing");
    assert.ok((await ok(fresh, { mode: "list" })).sessions, "frozen fresh chat");

    // Opt-out reaches the open frozen chat at its next call.
    await app.toolPolicies.save(owner(app), x.id, { system: { sessionHistory: false } });
    await refused(fresh, { mode: "list" }, /owner wrote there|not available|off/);

    // Session history is set in settings, never granted per turn; eval trials keep the synthetic stub.
    await loadTools(app, x.id, "request_capability");
    const asked = await call(
        x.id,
        { kind: "system", name: "sessionHistory", reason: "read" },
        "request_capability",
    );

    assert.match(asked.text, /Unknown system capability "sessionHistory"/);
    assert.throws(() => trialRecall("session_read", { mode: "list" }), /search or read/);
});
