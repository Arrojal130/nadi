import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error: a browser module, without types.
import * as groupCards from "../../../web/bots/settings/group-cards.js";

const {
    buildGroupTimeline,
    collectRoomArtifacts,
    compactCardSummary,
    isCardFolded,
    startedTasks,
    toolIconName,
} = groupCards;

test("toolIconName maps group tool names to monochrome Nadi SVG icon names (no emojis)", () => {
    assert.equal(toolIconName("read"), "book");
    assert.equal(toolIconName("edit"), "pencil");
    assert.equal(toolIconName("write"), "file-plus");
    assert.equal(toolIconName("bash"), "terminal");
    assert.equal(toolIconName("artifact"), "artifact");
    assert.equal(toolIconName("codemode"), "command");
    assert.equal(toolIconName("mcp.web_search"), "search");
    assert.equal(toolIconName("custom_unknown_tool"), "plug");
});

test("a folded Host card offers review, not quick approval", () => {
    assert.deepEqual(compactCardSummary({ tool: "antigravity" }, "Builder"), {
        who: "Builder",
        detail: "proposes an Antigravity Host launch",
        cta: "Review",
    });
});

test("collectRoomArtifacts aggregates versions per room artifact, newest first", () => {
    const messages = [
        {
            id: "m1",
            at: 100,
            activity: {
                toolCalls: 1,
                tools: [{ name: "artifact", ok: true }],
                artifacts: [{ roomId: 7, id: "plan", version: 1, title: "Plan v1" }],
            },
        },
        {
            id: "m2",
            at: 200,
            activity: {
                toolCalls: 1,
                tools: [{ name: "artifact", ok: true }],
                artifacts: [{ roomId: 8, id: "chart", version: 1, title: "Chart" }],
            },
        },
        {
            id: "m3",
            at: 300,
            activity: {
                toolCalls: 1,
                tools: [{ name: "artifact", ok: true }],
                artifacts: [{ roomId: 7, id: "plan", version: 2, title: "Plan Final" }],
            },
        },
    ];

    const list = collectRoomArtifacts(messages);

    assert.equal(list.length, 2);
    assert.equal(list[0].id, "plan");
    assert.equal(list[0].title, "Plan Final");
    assert.equal(list[0].latestVersion, 2);
    assert.deepEqual(
        list[0].versions.map((v: { version: number }) => v.version),
        [1, 2],
    );
    assert.equal(list[1].id, "chart");
    assert.equal(list[1].latestVersion, 1);
});

test("buildGroupTimeline anchors pending cards inline and tracks later non-roster replies", () => {
    const messages = [
        { id: "m1", from: "owner", at: 100, text: "Start" },
        { id: "m2", from: "bot-a", at: 200, text: "Checking" },
        { id: "r1", kind: "roster", at: 260, text: "Added Ops" },
        { id: "m3", from: "bot-b", at: 300, text: "Other bot replied later" },
        { id: "m4", from: "owner", at: 400, text: "Owner followed up" },
    ];
    const cards = [
        { id: "c1", botId: "bot-a", createdAt: 250, tool: "ask" },
        { id: "c2", botId: "bot-b", createdAt: 450, tool: "request_secret" },
    ];

    const timeline = buildGroupTimeline(messages, cards);

    assert.deepEqual(
        timeline.map(
            (item: {
                kind: string;
                message?: { id: string };
                card?: { id: string };
                laterCount?: number;
            }) =>
                item.kind === "message"
                    ? `m:${item.message!.id}`
                    : `c:${item.card!.id}:${item.laterCount}`,
        ),
        ["m:m1", "m:m2", "m:r1", "c:c1:2", "m:m3", "m:m4", "c:c2:0"],
    );
});

test("isCardFolded implements h2-auto-open: open at bottom, manual toggle, auto-fold on newer reply", () => {
    // Starts open when at the bottom of the thread (laterCount === 0).
    assert.equal(isCardFolded(0, null), false);

    // User manually folds at bottom -> stays folded.
    assert.equal(isCardFolded(0, { expanded: false, atLaterCount: 0 }), true);

    // User manually re-expands at bottom -> open.
    assert.equal(isCardFolded(0, { expanded: true, atLaterCount: 0 }), false);

    // A newer reply arrives (laterCount goes 0 -> 1) -> auto-folds even if previously open!
    assert.equal(isCardFolded(1, null), true);
    assert.equal(isCardFolded(1, { expanded: true, atLaterCount: 0 }), true);

    // User explicitly clicks banner to expand after that reply -> stays open at laterCount === 1.
    assert.equal(isCardFolded(1, { expanded: true, atLaterCount: 1 }), false);

    // Another newer reply arrives (laterCount goes 1 -> 2) -> auto-folds again!
    assert.equal(isCardFolded(2, { expanded: true, atLaterCount: 1 }), true);
});

test("compactCardSummary formats Ask and Secret compact inline banners", () => {
    assert.deepEqual(
        compactCardSummary({ tool: "ask", form: { fields: [{ name: "a" }, { name: "b" }] } }, "Om"),
        { who: "Om", detail: "asks · 2 questions", cta: "Answer" },
    );
    assert.deepEqual(
        compactCardSummary({ tool: "request_secret", secret: { name: "OPENAI_KEY" } }, "Builder"),
        { who: "Builder", detail: "requests secret OPENAI_KEY", cta: "Enter" },
    );
});

test("a task's receipt stays where it was asked, and only the call that started it shows it", () => {
    const messages = [
        { id: "m1", at: 100 },
        { id: "m2", at: 300 },
    ];
    const timeline = buildGroupTimeline(
        messages,
        [],
        [
            { id: "late", at: 400 },
            { id: "t", at: 200 },
        ],
    );

    assert.deepEqual(
        timeline.map(
            (item: { message?: { id: string }; task?: { id: string } }) =>
                (item.message ?? item.task)!.id,
        ),
        ["m1", "t", "m2", "late"],
    );
    const said = "delegation-7: Admitted. New chat: /s/4";

    assert.deepEqual(startedTasks({ name: "bot_delegate", args: { id: "" } }, said), [
        "delegation-7",
    ]);
    assert.deepEqual(
        startedTasks({ name: "bot_delegate", args: { id: "delegation-7" } }, said),
        [],
    );
    assert.deepEqual(startedTasks({ name: "read", args: {} }, said), []);
    assert.deepEqual(startedTasks({ name: "bot_delegate", args: { id: 7 } }, said), [
        "delegation-7",
    ]);
});
