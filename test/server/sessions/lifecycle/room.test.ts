// A room follows its conversation's view: it keeps the active transcript from the view's window, and one that fails to
// open follows nothing, so retries do not pile up watches.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { join } from "node:path";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../../../src/server/app.ts";
import { Room } from "../../../../src/server/sessions/room.ts";
import { NOTE_ENTRY } from "../../../../src/server/sessions/records/entry-format.ts";
import {
    cleanUp,
    context,
    fakeTab,
    newSession,
    openApp,
    owner,
    recordCost,
    root,
    scriptedModel,
    until,
} from "../../../helpers.ts";

after(cleanUp);

test("room pushes reuse unchanged stats and keep diagnostics out of guest projections", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "room-projection"));

    t.after(() => app.close());
    const id = await newSession(app);
    const me = owner(app);
    const guest = app.config.addUser("Guest", "guest").user;
    const chat = await app.conversation(id);
    const note = (text: string) =>
        chat.submit(
            {
                type: "write",
                entry: {
                    kind: NOTE_ENTRY,
                    data: {
                        name: "Runner",
                        text,
                        gateOutput: { stdout: "private output", stderr: "" },
                    },
                },
                requestId: crypto.randomUUID(),
            },
            context,
        );

    await note("first");
    await recordCost(app, id, 0.5);
    const head = t.mock.method(app.workspace, "head");
    const room = await app.room(id);
    const ownerTab = fakeTab(id, me, 6);
    const guestTab = fakeTab(id, guest, 6);

    room.push(ownerTab.client, true);
    room.push(guestTab.client, true);
    assert.match(JSON.stringify(ownerTab.last("view")!.entries), /private output/);
    assert.doesNotMatch(JSON.stringify(guestTab.last("view")!.entries), /private output/);
    const { order, stats } = guestTab.last("view")!;

    assert.deepEqual(ownerTab.last("view")!.order, order);
    assert.deepEqual(stats, { cost: 0.5 });
    room.push(guestTab.client, false);
    assert.deepEqual(guestTab.last("view")!.entries, []);
    assert.equal(guestTab.last("view")!.order, undefined);
    assert.equal(guestTab.last("view")!.stats, stats);
    assert.equal(head.mock.callCount(), 1, "only the room's opening read, not one per push");

    const length = room.value!.entries.length;

    await note("appended");
    await until(() => room.value!.entries.length > length, "the room follows the append");
    room.push(ownerTab.client, false);
    room.push(guestTab.client, false);
    assert.equal(guestTab.last("view")!.orderFrom, (order as number[]).length);
    assert.deepEqual(guestTab.last("view")!.order, ownerTab.last("view")!.order);
    assert.match(JSON.stringify(guestTab.last("view")!.entries), /appended/);
    assert.doesNotMatch(JSON.stringify(guestTab.last("view")!.entries), /private output/);
});

test("the branch poll does not ask an awake Computer for a cold room's HEAD", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "room-computer-branch"));

    t.after(() => app.close());
    const id = await newSession(app);
    const onHost = app.onHost.bind(app);
    let awake = false;

    t.mock.method(app, "onHost", (each: ConversationId) => each !== id && onHost(each));
    t.mock.getter(app.computer, "awake", () => awake);
    const remote = t.mock.method(app, "envFor", () => {
        throw new Error("unexpected branch lookup");
    });

    t.mock.timers.enable({ apis: ["setInterval"] });
    await app.room(id);
    awake = true;
    t.mock.timers.tick(3000);
    assert.equal(remote.mock.callCount(), 0);
});

test("a room that fails to open stops following its view (pi-pocket ca9fe5ac)", async () => {
    let following = 0;
    // Pi Durable 1.5's watch: started, it follows the view until stopped.
    const conversation = {
        watch: async () => {
            following++;

            return {
                value: { conversation: {}, docs: {}, entries: [] },
                start: () => {},
                stop: async () => {
                    following--;
                },
            };
        },
        context: async () => ({ entries: [] }),
    } as unknown as Conversation;
    // A storage read that fails after the view is followed.
    const app = {
        harness: {
            snapshot: async () => {
                throw new Error("the disk is gone");
            },
        },
    } as unknown as NadiApp;
    const room = new Room(app, 1 as unknown as ConversationId);

    await assert.rejects(room.open(conversation), /the disk is gone/);
    await assert.rejects(room.open(conversation), /the disk is gone/);
    assert.equal(following, 0, "nothing follows the view after the failed opens");
});

/** An entry of the active transcript; `head` marks a compaction that heads at that entry. */
const entry = (id: number, head?: number) => ({ id, ...(head === undefined ? {} : { head }) });

test("a room follows appends, and reads the transcript again on a gap or a compaction", async () => {
    let listener: ((call: unknown) => Promise<void>) | undefined;
    let active = [entry(1), entry(2), entry(3)];
    let reads = 0;
    const conversation = {
        watch: async () => ({
            value: { conversation: {}, docs: {}, entries: active },
            start: (started: typeof listener) => {
                listener = started;
            },
            stop: async () => {},
        }),
        context: async () => {
            reads++;

            return { entries: active };
        },
    } as unknown as Conversation;
    const app = {
        harness: { snapshot: async () => undefined },
        rootOf: () => 1,
        log: () => {},
    } as unknown as NadiApp;
    const room = new Room(app, 1 as unknown as ConversationId);
    /** The view's window: its newest entries, after entry `before`. */
    const view = (entries: ReturnType<typeof entry>[], before: number) =>
        listener!({ kind: "value", value: { conversation: {}, docs: {}, entries, before } });
    const ids = () => room.value!.entries.map((each) => each.id);

    room.schedule = () => {};

    await room.open(conversation).catch(() => {});
    assert.ok(listener);

    // An append: the window overlaps what the room has.
    await view([entry(2), entry(3), entry(4)], 1);
    assert.deepEqual(ids(), [1, 2, 3, 4]);

    // A gap: the window starts after what the room has, so it reads the transcript again.
    active = [entry(1), entry(2), entry(3), entry(4), entry(5), entry(6), entry(7)];
    await view([entry(6), entry(7)], 5);
    assert.deepEqual(ids(), [1, 2, 3, 4, 5, 6, 7]);

    // A compaction: entry 8 heads at 6, so the active transcript starts over from it.
    active = [entry(8, 6), entry(6), entry(7)];
    await view([entry(7), entry(8, 6)], 6);
    assert.deepEqual(ids(), [8, 6, 7]);

    // Then an append after it.
    await view([entry(7), entry(8, 6), entry(9)], 6);
    assert.deepEqual(ids(), [8, 6, 7, 9]);
    assert.equal(reads, 3, "the open, the gap, and the compaction");
});
