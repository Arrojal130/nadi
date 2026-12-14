// Persistent stream focus switching (`NadiApp.focus`, `POST /api/focus`): switches rooms without reconnecting SSE/poll,
// enforces user & `canSee` boundaries before and after opening a room, and drops out-of-order focus requests.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../../../src/server/http.ts";
import { fingerprint } from "../../../../web/text-hash.js";
import {
    cleanUp,
    fakeTab,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "../../../helpers.ts";

after(cleanUp);

const eventsOf = (tab: ReturnType<typeof fakeTab>, name: string) =>
    tab.events.filter((e) => e.event === name).map((e) => e.data);

test("focus switches A -> B -> null without re-sending hello/sessions and honors have delta", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "focus-switch-basic"));

    t.after(() => app.close());
    const me = owner(app);
    const a = await newSession(app);
    const b = await newSession(app);

    await say(app, a, "alpha message");
    await say(app, b, "beta message");

    const tab = fakeTab(a, me, 6);

    await app.attach(tab.client);
    const hellosBefore = eventsOf(tab, "hello").length;
    const sessionsBefore = eventsOf(tab, "sessions").length;
    const firstView = tab.last("view")!;
    const roomA = await app.room(a);

    assert.ok(roomA.clients.has(tab.client), "tab starts in room A");

    // Switch A -> B via focus.
    const resB = await app.focus(me, tab.client.connection, b, undefined, 1);

    assert.deepEqual(resB, { ok: true });
    await until(() => !roomA.clients.has(tab.client), "tab left room A");
    const roomB = await app.room(b);

    assert.ok(roomB.clients.has(tab.client), "tab joined room B");
    assert.equal(eventsOf(tab, "hello").length, hellosBefore, "hello not re-sent on focus switch");
    assert.equal(
        (tab.last("view")!.conversation as { id: number }).id,
        Number(b),
        "full view for B delivered",
    );
    assert.equal(tab.last("chat")!.conversationId, Number(b), "chat for B delivered");

    // New message in A while away, then switch back B -> A with `have`.
    await say(app, a, "alpha while away");
    const orderA = firstView.order as number[];
    const haveA = {
        from: 0,
        count: orderA.length,
        key: fingerprint(orderA.join(",")),
        build: app.build,
    };
    const resA = await app.focus(me, tab.client.connection, a, haveA, 2);

    assert.deepEqual(resA, { ok: true });
    const viewBack = tab.last("view")!;

    assert.equal((viewBack.conversation as { id: number }).id, Number(a));
    assert.equal(viewBack.orderFrom, orderA.length, "delta continues from kept order");
    assert.ok(
        (viewBack.entries as { text?: string }[]).some((e) => e.text === "alpha while away"),
        "only new entries delivered",
    );
    assert.ok(
        !(viewBack.entries as { text?: string }[]).some((e) => e.text === "alpha message"),
        "kept entries omitted",
    );
    assert.equal(eventsOf(tab, "hello").length, hellosBefore, "still single hello");
    assert.ok(eventsOf(tab, "sessions").length >= sessionsBefore);

    // Switch A -> null (home): leaves room A cleanly.
    const resNull = await app.focus(me, tab.client.connection, undefined, undefined, 3);

    assert.deepEqual(resNull, { ok: true });
    await until(() => !roomA.clients.has(tab.client), "tab left room A on null focus");
    assert.equal(tab.client.conversationId, undefined);
    app.detach(tab.client);
});

test("focus enforces user ownership, canSee before/after room open, and monotonic seq", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "focus-switch-auth"));

    t.after(() => app.close());
    const me = owner(app);
    const guest = app.config.addUser("Guest", "guest").user;
    const allowed = await newSession(app);
    const secret = await newSession(app);

    app.setAccess(me, guest.id, { sessions: [allowed] });
    await say(app, allowed, "shared note");
    await say(app, secret, "private secret");

    const ownerTab = fakeTab(secret, me, 6);
    const guestTab = fakeTab(allowed, guest, 6);

    await app.attach(ownerTab.client);
    await app.attach(guestTab.client);

    // Guest cannot hijack owner's connection id.
    const hijack = await app.focus(guest, ownerTab.client.connection, allowed, undefined, 1);

    assert.deepEqual(hijack, { ok: false });
    assert.equal(ownerTab.client.conversationId, secret, "owner focus untouched");

    // Guest cannot focus an unauthorized session (pre-open canSee denial).
    const denied = await app.focus(guest, guestTab.client.connection, secret, undefined, 1);

    assert.deepEqual(denied, { ok: true });
    assert.equal(guestTab.client.conversationId, undefined);
    assert.equal(guestTab.last("missing")!.conversationId, Number(secret));
    assert.ok(
        !eventsOf(guestTab, "view").some(
            (v) => (v.conversation as { id: number }).id === Number(secret),
        ),
        "no secret view leaked",
    );

    // Access revoked while room() is awaiting: post-await canSee catches it.
    const third = await newSession(app);

    app.setAccess(me, guest.id, { sessions: [allowed, third] });
    const origRoom = app.room.bind(app);
    let releaseRoomOpen!: () => void;
    const gate = new Promise<void>((resolve) => {
        releaseRoomOpen = resolve;
    });

    app.room = async (id: ConversationId) => {
        const room = await origRoom(id);

        if (id === third) {
            await gate;
        }

        return room;
    };

    const pendingFocus = app.focus(guest, guestTab.client.connection, third, undefined, 2);

    // Revoke access before room open completes.
    app.setAccess(me, guest.id, { sessions: [allowed] });
    releaseRoomOpen();
    await pendingFocus;
    app.room = origRoom;
    assert.equal(guestTab.client.conversationId, undefined, "post-await denial cleared focus");
    assert.equal(guestTab.last("missing")!.conversationId, Number(third));
    assert.ok(
        !eventsOf(guestTab, "view").some(
            (v) => (v.conversation as { id: number }).id === Number(third),
        ),
    );

    // Stale seq is dropped without overriding a newer focus.
    const fresh = await app.focus(guest, guestTab.client.connection, allowed, undefined, 5);

    assert.deepEqual(fresh, { ok: true });
    const stale = await app.focus(guest, guestTab.client.connection, undefined, undefined, 3);

    assert.deepEqual(stale, { ok: true, stale: true });
    assert.equal(guestTab.client.conversationId, allowed, "newer focus preserved");

    // Rapid A -> null -> A does not evict client when #leaveRoom resolves.
    const leavePromise = app.focus(me, ownerTab.client.connection, undefined, undefined, 10);
    const reenterPromise = app.focus(me, ownerTab.client.connection, secret, undefined, 11);

    await Promise.all([leavePromise, reenterPromise]);
    const secretRoom = await app.room(secret);

    assert.ok(secretRoom.clients.has(ownerTab.client), "rapid re-entry stays in room");

    app.detach(ownerTab.client);
    app.detach(guestTab.client);
});

test("POST /api/focus works over long-poll (/api/poll) without re-sending hello", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "focus-switch-poll"));
    const handle = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const server = createServer((req, res) => void handle(req, res));

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
        server.closeAllConnections();
        server.close();
        await app.close();
    });

    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const auth = {
        Authorization: `Bearer ${app.config.ownerToken}`,
        "X-Nadi": "1",
    };
    const a = await newSession(app);
    const b = await newSession(app);

    await say(app, a, "poll session A");
    await say(app, b, "poll session B");

    const first = (await (
        await fetch(`${base}/api/poll?tab=poll-focus&p=6&c=${a}`, { headers: auth })
    ).json()) as {
        session: string;
        events: { seq: number; event: string; data: Record<string, unknown> }[];
    };
    const hello = first.events.find((e) => e.event === "hello")!;
    const connection = String(hello.data.connection);
    const lastSeq = first.events.at(-1)!.seq;

    assert.equal((hello.data.server as { focus?: boolean }).focus, true);

    // Start long-poll waiting for next events, then trigger POST /api/focus to B.
    const nextPoll = fetch(
        `${base}/api/poll?tab=poll-focus&p=6&c=${b}&session=${first.session}&ack=${lastSeq}`,
        { headers: auth },
    );
    const focusRes = await fetch(`${base}/api/focus`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ connection, conversationId: Number(b), seq: 1 }),
    });

    assert.equal(focusRes.status, 200);
    assert.deepEqual(await focusRes.json(), { ok: true });

    const second = (await (await nextPoll).json()) as {
        session: string;
        events: { seq: number; event: string; data: Record<string, unknown> }[];
    };

    assert.equal(second.session, first.session, "same poll session reused");
    assert.ok(!second.events.some((e) => e.event === "hello"), "no second hello on poll focus");
    const viewB = second.events.find((e) => e.event === "view");

    assert.ok(viewB, "view event delivered over existing poll");
    assert.equal((viewB.data.conversation as { id: number }).id, Number(b));

    await fetch(`${base}/api/poll?session=${first.session}&close=1`, { headers: auth });
});

test("watched rooms resume independently and archive/removal doesn't evict focus", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "watch-resume"));

    t.after(() => app.close());
    const user = owner(app);
    const a = await newSession(app);
    const b = await newSession(app);

    await say(app, b, "cached B");
    const first = fakeTab(a, user, 6);

    await app.attach(first.client);
    await app.setWatch(user, first.client.connection, [{ conversationId: b }]);
    const full = first.last("view")!;

    assert.equal(full.conversationId, b);
    const order = full.order as number[];
    const have = {
        from: 0,
        count: order.length,
        key: fingerprint(order.join(",")),
        build: app.build,
    };
    const roomB = await app.room(b);

    await say(app, b, "B append while A has focus");
    const appended = () =>
        eventsOf(first, "view").find(
            (v) =>
                v.conversationId === b &&
                JSON.stringify(v.entries).includes("B append while A has focus"),
        );

    await until(() => appended() !== undefined, "watched append");
    assert.equal(appended()!.orderFrom, order.length);
    assert.deepEqual(roomB.presence().people, []);
    app.collab.setTyping(a, user, "pi");
    const roomA = await app.room(a);

    await until(() => roomA.presence().people[0]?.typing === "pi", "typing in focus only");
    assert.deepEqual(roomB.presence().people, []);
    assert.equal(app.watching(user.id, b), false);
    assert.equal(app.watching(user.id, a), true);
    app.detach(first.client);
    const before = eventsOf(first, "view").length;

    await say(app, b, "new B");
    const tab = fakeTab(a, user, 6);

    await app.attach(tab.client);
    await app.setWatch(user, tab.client.connection, [{ conversationId: b, have }]);
    assert.equal(
        eventsOf(first, "view").length,
        before,
        "closed connection receives no room views",
    );
    const resumed = tab.last("view")!;

    assert.equal(resumed.conversationId, b);
    assert.equal(resumed.orderFrom, order.length);
    assert.match(JSON.stringify(resumed.entries), /new B/);
    assert.doesNotMatch(JSON.stringify(resumed.entries), /cached B/);
    await app.commands.updateSession(b, user, { archived: true });
    await app.sessionCleanup.remove(user.id, [Number(b)]);
    await say(app, a, "A still live");
    await until(
        () => JSON.stringify(eventsOf(tab, "view")).includes("A still live"),
        "focused entries",
    );
    assert.deepEqual(eventsOf(tab, "unwatched"), [{ conversationId: b }]);
    assert.ok(
        !tab.events
            .slice(tab.events.findIndex(({ event }) => event === "unwatched") + 1)
            .some(({ event, data }) => event === "view" && data.conversationId === b),
    );
    assert.equal(tab.client.conversationId, a);
    app.detach(tab.client);
});

test("a watch batch restores B when focus visits it and leaves while C opens", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "watch-open-focus"));

    t.after(() => app.close());
    const me = owner(app);
    const a = await newSession(app);
    const b = await newSession(app);
    const c = await newSession(app);
    const tab = fakeTab(a, me, 6);
    const { connection } = tab.client;

    await app.attach(tab.client);
    await app.setWatch(me, connection, [{ conversationId: b }]);
    const open = app.room.bind(app);

    t.mock.method(app, "room", async (id: ConversationId) => {
        if (id === c) {
            await app.focus(me, connection, b, undefined);
            await app.focus(me, connection, a, undefined);
            tab.events.length = 0;
        }

        return open(id);
    });
    assert.deepEqual(
        await app.setWatch(me, connection, [{ conversationId: b }, { conversationId: c }]),
        { ok: true },
    );
    const views = eventsOf(tab, "view").filter((view) => view.full);

    assert.deepEqual(new Set(views.map((view) => view.conversationId)), new Set([b, c]));
    app.detach(tab.client);
});

test("a watch batch losing access during open publishes no partial view", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "watch-open-access"));

    t.after(() => app.close());
    const a = await newSession(app);
    const b = await newSession(app);
    const c = await newSession(app);
    const guest = app.config.addUser("Watch guest", "guest", [a, b, c].map(String)).user;
    const tab = fakeTab(a, guest, 6);

    await app.attach(tab.client);
    assert.deepEqual(
        await app.setWatch(owner(app), tab.client.connection, [{ conversationId: b }]),
        { ok: false },
    );
    const open = app.room.bind(app);

    t.mock.method(app, "room", async (id: ConversationId) => {
        const room = await open(id);

        if (id === c) {
            app.setAccess(owner(app), guest.id, { sessions: [a, b] });
        }

        return room;
    });
    await assert.rejects(
        app.setWatch(guest, tab.client.connection, [{ conversationId: b }, { conversationId: c }]),
        { status: 403 },
    );
    assert.ok(eventsOf(tab, "view").every((view) => view.conversationId === undefined));
    app.detach(tab.client);
});

test("a persisted Scratch is private even when a guest is scoped to its exact id", async (t) => {
    const data = join(root, "scratch-private");
    const model = scriptedModel();
    const first = await openApp(model, data);
    const main = await newSession(first);

    await say(first, main, "settled main turn");
    const scratch = await first.scratch.open(main, owner(first));

    await say(first, scratch, "scratch-only private text");
    const unscoped = first.config.addUser("Guest", "guest").token;
    const scoped = first.config.addUser("Scoped", "guest", [String(scratch)]).token;

    await first.close();
    const app = await openApp(model, data);
    const handle = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const server = createServer((req, res) => void handle(req, res));

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
        server.closeAllConnections();
        server.close();
        await app.close();
    });
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
    const headers = (token: string) => ({
        authorization: `Bearer ${token}`,
        "X-Nadi": "1",
        "content-type": "application/json",
    });
    const history = `${base}/c/${scratch}/history`;

    assert.equal((await fetch(history, { headers: headers(app.config.ownerToken) })).status, 200);

    for (const token of [unscoped, scoped]) {
        const auth = headers(token);

        assert.equal((await fetch(history, { headers: auth })).status, 404);
        assert.equal(
            (
                await fetch(`${base}/c/${scratch}/submit`, {
                    method: "POST",
                    headers: auth,
                    body: JSON.stringify({ text: "guest send", requestId: "guest" }),
                })
            ).status,
            404,
        );
        await assertScratchMissing(`${base}/events?p=6&c=${scratch}`, auth, scratch);
        const poll = await fetch(`${base}/poll?p=6&c=${scratch}`, { headers: auth });

        assert.equal(poll.status, 200);
        const body = (await poll.json()) as { events: { event: string; data: unknown }[] };

        assert.ok(
            body.events.some(
                ({ event, data }) =>
                    event === "missing" &&
                    (data as { conversationId: number }).conversationId === Number(scratch),
            ),
        );
        assert.ok(
            !body.events.some(({ event }) => ["view", "chat", "notes", "browser"].includes(event)),
        );
        const sessions = body.events.find(({ event }) => event === "sessions")?.data as {
            id: number;
        }[];

        assert.ok(!sessions.some(({ id }) => id === Number(scratch)));
    }
});

test("bot session tools cannot read a Scratch or see or deny its approval", async (t) => {
    const model = scriptedModel((request) => {
        const { text } = lastText(request as never);

        if (text === "request a test secret") {
            return fauxAssistantMessage(
                [fauxToolCall("request_secret", { name: "SCRATCH_FIXTURE", title: "Test only" })],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
    });
    const app = await openApp(model, join(root, "scratch-bot"), undefined, { mainBot: true });

    t.after(() => app.close());
    const user = owner(app);
    const bot = app.sessionTools.mainBotSession()!;
    const main = await newSession(app);

    await say(app, main, "settled main turn");
    const scratch = await app.scratch.open(main, user);

    await loadTools(app, scratch, "request_secret");
    const pending = say(app, scratch, "request a test secret");

    await until(
        () => app.approvals.forConversation(scratch).some(({ tool }) => tool === "request_secret"),
        "Scratch's Secret card is waiting",
    );
    const approvalId = app.approvals.forConversation(scratch)[0]!.id;

    assert.match(await app.sessionTools.read(bot, Number(main)), /settled main turn/);
    assert.equal(app.canSee(user, scratch), true);
    await assert.rejects(app.sessionTools.read(bot, Number(scratch)), /There is no session/);
    assert.ok(!app.sessionTools.approvals(bot).some(({ id }) => id === approvalId));
    assert.equal(await app.sessionTools.deny(bot, approvalId), false);
    assert.equal(await app.answerApproval(approvalId, false, user), true);
    await pending;
    const status = await app.scratch.status(scratch, user);

    assert.ok("effects" in status && status.effects === true);
    await assert.rejects(app.scratch.discard(scratch, user), {
        status: 409,
        message: /Use Return/,
    });
});

test("a command typed in a Scratch is refused, and Discard still works", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "scratch-shell"));

    t.after(() => app.close());
    const user = owner(app);
    const main = await newSession(app);

    await say(app, main, "settled main turn");
    const scratch = await app.scratch.open(main, user);

    await assert.rejects(app.shell.start(scratch, user, { command: "true" }), {
        status: 409,
        message: /main chat/,
    });
    await app.scratch.discard(scratch, user);
});

async function assertScratchMissing(url: string, headers: HeadersInit, scratch: ConversationId) {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(5_000) });

    assert.equal(response.status, 200);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let received = "";

    try {
        while (!received.includes("event: missing\n")) {
            const { done, value } = await reader.read();

            assert.equal(done, false, "expected the stream's missing event");
            received += value;
        }

        assert.match(
            received,
            new RegExp(`event: missing\ndata: \x7b"conversationId":${scratch},`),
        );
        assert.doesNotMatch(
            received,
            /event: (view|chat|notes|browser)\n|scratch-only private text/,
        );
    } finally {
        await reader.cancel();
    }
}
