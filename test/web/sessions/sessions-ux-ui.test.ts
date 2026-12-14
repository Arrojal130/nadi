// Unit tests for PR 2 Sessions UX helpers: monochrome SVG kind, clean title stripping, fork grouping, and rename parsing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BUILT_IN_COMMANDS } from "../../../src/server/extension-runtime/extension-web.ts";
import {
    buildRenamePatch,
    compareSessionRecency,
    compareTreeSiblings,
    displaySessionTitle,
    forkBranch,
    forkBranchState,
    groupDirectForks,
    isActiveSession,
    ownerBotOf,
    parseTagCommand,
    parseTitleNaming,
    planTagCommand,
    resolveSessionNaming,
    sessionKind,
    sessionNamingPresentation,
    sessionTitleStatusClass,
    sessionVisualState,
    sheenDelayStyle,
    stripLeadingTitleMarker,
    workingSheenClass,
    // @ts-expect-error: a browser module, without types.
} from "../../../web/sessions/list/session-kind.js";

test("sessionKind derives monochrome SVG icons from structured metadata", () => {
    assert.equal(sessionKind({ bot: { id: "om" } }).icon, "infinity");
    assert.equal(sessionKind({ routine: "s1", routineKind: "recurring" }).icon, "repeat");
    assert.equal(sessionKind({ routine: "s1", routineKind: "oneshot" }).icon, "calendar");
    assert.equal(sessionKind({ routine: "s1", routineKind: "script" }).icon, "bolt");
    assert.equal(sessionKind({ routine: "s1" }).icon, "repeat");
    assert.equal(sessionKind({ forkedFrom: { id: 1 } }).icon, "fork");
    assert.equal(sessionKind({ linkedFrom: { id: 2 } }).icon, "bot");
    assert.equal(sessionKind({ id: 3, title: "Plain chat" }).icon, "chat");
});

test("stripLeadingTitleMarker and parseTitleNaming handle auto-title markers without mangling plain titles", () => {
    assert.equal(stripLeadingTitleMarker("🟠 Refactor OAuth refresh"), "Refactor OAuth refresh");
    assert.equal(stripLeadingTitleMarker("🤖 Investigate CI flake"), "Investigate CI flake");
    assert.equal(stripLeadingTitleMarker("Plain title"), "Plain title");
    assert.equal(stripLeadingTitleMarker("🟠"), "🟠");
    assert.equal(displaySessionTitle({ title: "✅ Shipped release" }), "Shipped release");
    assert.equal(displaySessionTitle({}), "New session");

    assert.deepEqual(parseTitleNaming("🔴 Deep migration"), {
        body: "Deep migration",
        status: "open",
        effort: "large",
    });
    assert.deepEqual(parseTitleNaming("⏸️ Deferred work"), {
        body: "Deferred work",
        status: "later",
        effort: null,
    });
    assert.deepEqual(parseTitleNaming("Ordinary note"), {
        body: "Ordinary note",
        status: "open",
        effort: null,
    });
});

test("sessionVisualState maps waiting, working, failed, unread, and idle cleanly", () => {
    assert.deepEqual(sessionVisualState({ shape: "waiting" }, { steers: true }), {
        state: "waiting",
        working: false,
        waiting: true,
        failed: false,
        unread: false,
        badge: "Approve",
    });
    assert.equal(sessionVisualState({ shape: "waiting" }, { steers: false }).badge, "Waiting");
    assert.equal(sessionVisualState({ shape: "working" }).working, true);
    assert.equal(sessionVisualState({ shape: "failed seen" }).badge, "Failed");
    assert.equal(sessionVisualState({ shape: "fresh" }).unread, true);
    assert.equal(sessionVisualState({ shape: "seen" }).state, "idle");
    assert.match(sheenDelayStyle(42), /^--sheen-delay:-\d+\.\d{2}s$/);
});

test("siblings sort the way to the current one first, then active, then history, newest first in each", () => {
    type Row = { id: number; updatedAt?: number; on?: boolean; busy?: boolean };
    const rows: Row[] = [
        { id: 1, updatedAt: 10 },
        { id: 2, updatedAt: 30 },
        { id: 3, updatedAt: 30 },
        { id: 4, updatedAt: 5, busy: true },
        { id: 5, updatedAt: 1, on: true },
    ];
    const ids = (list: Row[]) => list.map((row) => row.id);

    assert.deepEqual(ids([...rows].sort(compareSessionRecency)), [3, 2, 1, 4, 5]);
    assert.deepEqual(
        ids(
            [...rows].sort((a, b) =>
                compareTreeSiblings(a, b, {
                    isCurrent: (row: Row) => row.on === true,
                    isActive: isActiveSession,
                    tieOf: (row: Row) => row.id,
                }),
            ),
        ),
        [5, 4, 3, 2, 1],
    );

    // Fork twigs: the way to the open one, then active ones; with no options, newest first as before.
    const parent = { id: 10, updatedAt: 1 };
    const forks = [
        parent,
        { id: 11, updatedAt: 50, forkedFrom: { id: 10 } },
        { id: 12, updatedAt: 20, forkedFrom: { id: 10 }, waiting: true },
        { id: 13, updatedAt: 10, forkedFrom: { id: 10 } },
        { id: 14, updatedAt: 5, forkedFrom: { id: 13 } },
    ];
    const twigs = (options = {}) =>
        ids(groupDirectForks(forks, { nested: true, ...options }).childrenByParent.get(10));

    assert.deepEqual(twigs(), [11, 12, 13]);
    assert.deepEqual(twigs({ currentId: 14, isActive: isActiveSession }), [13, 12, 11]);
});

test("groupDirectForks nests 1-level forks without losing grandchildren, mixed-link forks, pinned forks, or cycles", () => {
    const parent = { id: 10, updatedAt: 100 };
    const forkA = { id: 11, updatedAt: 200, forkedFrom: { id: 10 } };
    const grandFork = { id: 14, updatedAt: 250, forkedFrom: { id: 11 } };
    const forkPinned = { id: 12, updatedAt: 300, forkedFrom: { id: 10 } };
    const linkedParent = { id: 30, updatedAt: 90 };
    const forkOfLinked = { id: 31, updatedAt: 95, forkedFrom: { id: 30 } };
    const orphanFork = { id: 13, updatedAt: 150, forkedFrom: { id: 999 } };
    const cycA = { id: 20, updatedAt: 50, forkedFrom: { id: 21 } };
    const cycB = { id: 21, updatedAt: 60, forkedFrom: { id: 20 } };

    const all = [
        parent,
        forkA,
        grandFork,
        forkPinned,
        linkedParent,
        forkOfLinked,
        orphanFork,
        cycA,
        cycB,
    ];
    const grouped = groupDirectForks(all, {
        pinnedIds: [12],
        excludedParentIds: new Set([30]),
    });

    assert.deepEqual(
        grouped.roots.map((s: { id: number }) => s.id),
        [10, 14, 12, 30, 31, 13, 20, 21],
    );
    assert.deepEqual(
        (grouped.childrenByParent.get(10) ?? []).map((s: { id: number }) => s.id),
        [11],
    );

    // Every input session must render exactly once across roots + children of roots.
    const rendered: number[] = [];

    for (const root of grouped.roots as Array<{ id: number }>) {
        rendered.push(root.id);

        for (const kid of (grouped.childrenByParent.get(root.id) ?? []) as Array<{ id: number }>) {
            rendered.push(kid.id);
        }
    }

    assert.deepEqual(
        rendered.sort((a, b) => a - b),
        all.map((s) => s.id).sort((a, b) => a - b),
    );

    const branchState = forkBranchState(
        [
            { id: 1, s: "working" },
            { id: 2, s: "waiting" },
            { id: 3, s: "failed" },
        ],
        (item: { s: string }) => ({ shape: item.s }),
    );

    assert.equal(branchState, "waiting");

    const unreadBranch = forkBranch(
        new Map([[10, [{ id: 11 }]]]),
        10,
        () => ({ shape: "fresh" }),
        null,
    );

    assert.equal(unreadBranch.state, null);
    assert.equal(unreadBranch.opens, true);

    const bots = new Map([["builder", { id: 1, bot: { id: "builder", name: "Builder" } }]]);

    assert.equal(ownerBotOf({ profileId: "builder" }, bots)?.id, 1);
    assert.equal(ownerBotOf({ forkedFrom: { ownerBot: { botId: "builder" } } }, bots)?.id, 1);
    assert.equal(ownerBotOf({ id: 9 }, bots), null);
});

test("parseTagCommand parses effort/status tokens, aliases, clearing, reset, and rejects unknown tokens", () => {
    assert.equal(parseTagCommand("   "), null);
    assert.deepEqual(parseTagCommand("L WAIT"), { status: "waiting", effort: "large" });
    assert.deepEqual(parseTagCommand("done med"), { status: "close", effort: "medium" });
    assert.deepEqual(parseTagCommand("S p"), { status: "later", effort: "small" });
    assert.deepEqual(parseTagCommand("x"), { status: "drop", effort: null });
    assert.deepEqual(parseTagCommand("closed", { status: "open", effort: "large" }), {
        status: "close",
        effort: "large",
    });
    assert.deepEqual(parseTagCommand("-", { status: "waiting", effort: "large" }), {
        status: "waiting",
        effort: null,
    });
    assert.deepEqual(parseTagCommand("clear", { status: "later", effort: "small" }), {
        status: "later",
        effort: null,
    });
    assert.deepEqual(parseTagCommand("reset", { status: "drop", effort: "medium" }), {
        status: "open",
        effort: null,
    });
    assert.deepEqual(parseTagCommand("reset o"), { status: "open", effort: null });
    assert.throws(() => parseTagCommand("l bogus"), /Unknown tag “bogus”/);
    assert.throws(() => parseTagCommand("toString"), /Unknown tag “toString”/);
});

test("planTagCommand and buildRenamePatch preserve structured and legacy naming and guard untitled sessions", () => {
    assert.equal(BUILT_IN_COMMANDS.has("tag"), true);
    assert.deepEqual(planTagCommand("", { title: "Fix OAuth" }), { type: "open-rename" });
    assert.deepEqual(
        resolveSessionNaming({
            title: "✅ Fix OAuth",
            naming: { body: "Fix OAuth", status: "close", effort: "🔴" },
        }),
        { body: "Fix OAuth", status: "close", effort: "large", hasStructured: true },
    );

    assert.deepEqual(
        planTagCommand("wait", {
            title: "🔴 Fix OAuth",
            naming: { body: "Fix OAuth", status: "open", effort: "🔴" },
        }),
        {
            type: "update",
            patch: { title: "Fix OAuth", naming: { status: "waiting", effort: "large" } },
            message: "Tagged: Large · Waiting",
        },
    );
    assert.deepEqual(planTagCommand("done", { title: "🟠 Refactor API" }), {
        type: "update",
        patch: { title: "Refactor API", naming: { status: "close", effort: "medium" } },
        message: "Tagged: Medium · Done",
    });
    assert.deepEqual(planTagCommand("s", { title: "⏳ Blocked PR" }), {
        type: "update",
        patch: { title: "Blocked PR", naming: { status: "waiting", effort: "small" } },
        message: "Tagged: Small · Waiting",
    });
    assert.deepEqual(planTagCommand("reset", { title: "🔴 Fix OAuth" }), {
        type: "update",
        patch: { title: "Fix OAuth", naming: { status: "open", effort: null } },
        message: "Tagged: Open",
    });
    assert.deepEqual(planTagCommand("l wait", { title: "   " }), {
        type: "needs-title",
        message: "Add a title first to save tags.",
    });
    assert.throws(() => planTagCommand("nope", {}), /Unknown tag “nope”/);

    assert.deepEqual(buildRenamePatch("New title", { title: "Old title" }), { title: "New title" });
    assert.deepEqual(
        buildRenamePatch("New title", {
            title: "⏳ Old title",
            naming: { body: "Old title", status: "waiting", effort: "🟠" },
        }),
        { title: "New title", naming: { status: "waiting", effort: "medium" } },
    );
    assert.deepEqual(buildRenamePatch("New title", { title: "🔴 Old title" }), {
        title: "New title",
        naming: { status: "open", effort: "large" },
    });
});

test("sessionNamingPresentation maps Effort foil tiers + gems and swaps left SVG on plain chats only", () => {
    const smallChat = sessionNamingPresentation({ title: "🟢 Quick check" });

    assert.equal(smallChat.effortCue, null);
    assert.equal(smallChat.leftIcon, "chat");
    assert.equal(smallChat.rightStatusIcon, null);
    assert.equal(workingSheenClass({ title: "🟢 Quick check" }, true), "is-working-sheen");

    const mediumDoneChat = sessionNamingPresentation({
        title: "✅ Refactor",
        naming: { body: "Refactor", status: "close", effort: "🟠" },
    });

    assert.equal(mediumDoneChat.effortCue, "medium");
    assert.equal(mediumDoneChat.leftIcon, "checkCircle");
    assert.equal(mediumDoneChat.swapLeftIcon, true);
    assert.equal(mediumDoneChat.rightStatusIcon, null);
    assert.equal(mediumDoneChat.titleClass, "is-manual-done");
    assert.equal(
        workingSheenClass(
            { title: "✅ Refactor", naming: { body: "Refactor", status: "close", effort: "🟠" } },
            true,
        ),
        "is-working-sheen is-foil-medium",
    );

    const largeDropFork = sessionNamingPresentation({
        title: "🗑️ Old spike",
        forkedFrom: 10,
        naming: { body: "Old spike", status: "drop", effort: "🔴" },
    });

    assert.equal(largeDropFork.effortCue, "large");
    assert.equal(largeDropFork.leftIcon, "fork");
    assert.equal(largeDropFork.swapLeftIcon, false);
    assert.equal(largeDropFork.rightStatusIcon, "dropCircle");
    assert.equal(largeDropFork.titleClass, "is-manual-drop");
    assert.equal(
        workingSheenClass({ title: "🔴 Big task", forkedFrom: 10 }, true),
        "is-working-sheen is-foil-large",
    );
    assert.equal(workingSheenClass({ title: "🔴 Big task" }, false), "");

    const laterRoutine = sessionNamingPresentation({
        title: "⏸️ Weekly digest",
        routine: "r1",
        routineKind: "recurring",
    });

    assert.equal(laterRoutine.leftIcon, "repeat");
    assert.equal(laterRoutine.rightStatusIcon, "pauseCircle");
    assert.equal(sessionTitleStatusClass({ title: "⏳ Waiting client" }), "");

    const infinite = sessionNamingPresentation({
        bot: { id: "om" },
        title: "🔴 Infinite session",
        naming: { body: "Infinite session", status: "close", effort: "🔴" },
    });

    assert.equal(infinite.effortCue, null);
    assert.equal(infinite.leftIcon, "infinity");
    assert.equal(infinite.rightStatusIcon, null);
    assert.equal(infinite.titleClass, "");
    assert.equal(
        workingSheenClass({ bot: { id: "om" }, title: "🔴 Infinite" }, true),
        "is-working-sheen",
    );
});
