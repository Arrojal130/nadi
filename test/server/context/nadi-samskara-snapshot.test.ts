import { cleanUp, context, home, owner, root, say, scriptedModel, work } from "../../helpers.ts";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { NadiApp } from "../../../src/server/app.ts";
import { createHandler } from "../../../src/server/http.ts";
import { SamskaraSnapshotDoc } from "../../../src/server/storage/docs.ts";
import samskaraExtension from "../../../src/server/extensions/nadi-samskara.ts";
import { samskaraNeedsRevalidation } from "../../../src/server/nadi/context/samskara-context.ts";

const EXTENSION = "nadi-samskara.ts";
const agentsDir = join(home, ".agents", "agents");
const memoryRoot = join(home, ".agents", "memory");
const fakeBinDir = mkdtempSync(join(tmpdir(), "nadi-samsk-snap-bin-"));
const stateDir = mkdtempSync(join(tmpdir(), "nadi-samsk-snap-state-"));
const cardsFile = join(stateDir, "cards.json");
const modeFile = join(stateDir, "mode.json");
const originalPath = process.env.PATH ?? "";
const originalAgentsHome = process.env.AGENTS_HOME;
const originalGlobalDir = process.env.SAMSK_GLOBAL_DIR;
const originalAllowProject = process.env.SAMSK_ALLOW_PROJECT;

mkdirSync(agentsDir, { recursive: true });
mkdirSync(memoryRoot, { recursive: true });

type FakeCard = {
    id: string;
    kind: string;
    scope: string;
    target?: string;
    always?: boolean;
    date: string;
    title: string;
    rule: string;
    tokens: number;
    status?: string;
};

const FAKE_SCRIPT = `#!${process.execPath}
const fs = require("node:fs");
const cardsPath = ${JSON.stringify(cardsFile)};
const modePath = ${JSON.stringify(modeFile)};
const argv = process.argv.slice(2);
if (argv[0] === "context" && argv.includes("--help")) {
    process.stdout.write("Usage:\\nsamsk context [--index | --full] [--profile <slug>] [--project <dir>] [--budget 8000]\\n");
    process.exit(0);
}
const mode = JSON.parse(fs.readFileSync(modePath, "utf8"));
if (mode.kind === "exit") {
    process.stderr.write("cli unavailable\\n");
    process.exit(1);
}
const cards = JSON.parse(fs.readFileSync(cardsPath, "utf8"));
if (argv[0] === "add") {
    const ruleIdx = argv.indexOf("--rule");
    const rule = ruleIdx >= 0 ? argv[ruleIdx + 1] : "added";
    const id = "m-added-" + (cards.length + 1);
    const card = { id, kind: "fact", scope: "global", date: "2026-12-07", title: rule, rule, tokens: 12 };
    cards.push(card);
    fs.writeFileSync(cardsPath, JSON.stringify(cards));
    process.stdout.write(JSON.stringify({ ok: true, id, card }) + "\\n");
    process.exit(0);
}
if (argv[0] === "context") {
    const isIndex = argv.includes("--index");
    const budgetIdx = argv.indexOf("--budget");
    const budget = budgetIdx >= 0 ? Number(argv[budgetIdx + 1]) : 8000;
    const active = cards.filter((c) => !c.status || c.status === "active");
    process.stdout.write(JSON.stringify({
        scopes: ["global"],
        mode: isIndex ? "index" : "full",
        budget,
        tokens: active.length * 12,
        included: active.length,
        omitted: 0,
        omittedByScope: { global: 0, profile: 0, project: 0, file: 0 },
        cards: active,
        ...(mode.notice ? { notices: [mode.notice] } : {}),
    }) + "\\n");
    process.exit(0);
}
process.exit(1);
`;

writeFileSync(join(fakeBinDir, "samsk"), FAKE_SCRIPT, "utf8");
chmodSync(join(fakeBinDir, "samsk"), 0o755);
process.env.PATH = `${fakeBinDir}:${originalPath}`;
delete process.env.AGENTS_HOME;
delete process.env.SAMSK_GLOBAL_DIR;
delete process.env.SAMSK_ALLOW_PROJECT;

after(() => {
    process.env.PATH = originalPath;

    if (originalAgentsHome === undefined) {
        delete process.env.AGENTS_HOME;
    } else {
        process.env.AGENTS_HOME = originalAgentsHome;
    }

    if (originalGlobalDir === undefined) {
        delete process.env.SAMSK_GLOBAL_DIR;
    } else {
        process.env.SAMSK_GLOBAL_DIR = originalGlobalDir;
    }

    if (originalAllowProject === undefined) {
        delete process.env.SAMSK_ALLOW_PROJECT;
    } else {
        process.env.SAMSK_ALLOW_PROJECT = originalAllowProject;
    }

    rmSync(fakeBinDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    cleanUp();
});

function setCards(cards: FakeCard[]) {
    writeFileSync(cardsFile, JSON.stringify(cards), "utf8");
}

function setMode(mode: Record<string, unknown>) {
    writeFileSync(modeFile, JSON.stringify(mode), "utf8");
}

function writeBot(file: string, name: string) {
    writeFileSync(
        join(agentsDir, file),
        `---\nname: ${name}\ndescription: Snapshot test bot\ntools: [read]\n---\n\nHelpful bot.\n`,
        "utf8",
    );
}

type WireSnapshot = {
    messages: { role: string; content: unknown }[];
    users: { text: string; blocks: string[] }[];
};

function captureWire(ctx: {
    messages: readonly { role: string; content: unknown }[];
}): WireSnapshot {
    const messages = JSON.parse(JSON.stringify(ctx.messages)) as {
        role: string;
        content: unknown;
    }[];
    const users = messages
        .filter((m) => m.role === "user")
        .map((m) => {
            const blocks =
                typeof m.content === "string"
                    ? [m.content]
                    : (m.content as { type: string; text?: string }[])
                          .filter((b) => b.type === "text")
                          .map((b) => b.text ?? "");

            return { text: blocks.join("\n"), blocks };
        });

    return { messages, users };
}

async function openInstance(
    dir: string,
    captured: WireSnapshot[],
    enableExt = false,
): Promise<NadiApp> {
    const model = scriptedModel((ctx) => {
        captured.push(captureWire(ctx as never));

        return fauxAssistantMessage([fauxText("ok")]);
    });
    const app = await NadiApp.open({
        dataDir: dir,
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (models) => {
            models.registerNativeProvider(model.provider);
        },
        home,
        mainBot: false,
        computer: { docker: "false", lifecycleDir: join(root, "samsk-snap-life") },
    });

    app.config.defaultModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };

    if (enableExt) {
        await app.setExtensionEnabled(owner(app), EXTENSION, true);
    }

    await app.bots.syncAgentFiles();

    for (const { conversationId } of app.bots.list({ archived: true })) {
        await app.commands.configure(conversationId, owner(app), {
            model: { provider: "faux", modelId: "faux-1" },
            thinkingLevel: "off",
        });
    }

    return app;
}

async function postCard(app: NadiApp, rule: string): Promise<number> {
    const handler = createHandler({
        app,
        localOwner: true,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });

    return await new Promise<number>((resolve, reject) => {
        const srv = createServer(handler);

        srv.listen(0, "127.0.0.1", async () => {
            try {
                const port = (srv.address() as { port: number }).port;
                const res = await fetch(`http://127.0.0.1:${port}/api/x/nadi-samskara/cards`, {
                    method: "POST",
                    headers: { "content-type": "application/json", "X-Nadi": "1" },
                    body: JSON.stringify({ kind: "fact", scope: "global", rule }),
                });

                srv.close();
                resolve(res.status);
            } catch (error) {
                srv.close();
                reject(error);
            }
        });
    });
}

test("Samskara skips trial leases and expired eval folders before any live lookup", async (t) => {
    const forbidden = t.mock.fn(() => assert.fail("consulted live memory"));
    const ext = samskaraExtension(
        {
            hasExtension: () => true,
            hasConversationEnv: (id: number) => id === 1,
            cwdOf: (id: number) => (id === 2 ? "eval://expired" : work),
            samskara: { target: forbidden, injectionAllowed: forbidden, saveSnapshot: forbidden },
        } as never,
        { onDispose: () => {}, route: () => {}, client: () => {} } as never,
    );
    const hook = ext.hooks![0]!.handlers as {
        beforeRequest: (input: object, api: object, ctx: object) => Promise<unknown>;
    };

    for (const conversationId of [1, 2]) {
        assert.equal(
            await hook.beforeRequest(
                { messages: [] },
                { conversationId, snapshot: forbidden },
                context,
            ),
            undefined,
        );
    }

    assert.equal(forbidden.mock.callCount(), 0);
});

test("persisted snapshot survives card add/edit and server restart with 0 history divergence, then rebuilds on deletion or failure", async () => {
    rmSync(agentsDir, { recursive: true, force: true });
    mkdirSync(agentsDir, { recursive: true });
    writeBot("snap-bot.md", "Snap Bot");
    setMode({ kind: "ok" });
    setCards([
        {
            id: "m-base",
            kind: "fact",
            scope: "global",
            always: true,
            date: "2026-12-07",
            title: "BASE_CARD_ONE",
            rule: "BASE_CARD_ONE",
            tokens: 12,
        },
    ]);

    const dir = join(root, "samsk-snap-restart");
    const captured: WireSnapshot[] = [];
    let app = await openInstance(dir, captured, true);
    const id = app.bots.list().find(({ bot }) => bot.name === "Snap Bot")!.conversationId;

    assert.equal(samskaraNeedsRevalidation(app, id), true);

    // Turn 1 & Turn 2 baseline: once verified in a turn, CacheKeeper is allowed to replay.
    await say(app, id, "Turn 1");
    assert.equal(samskaraNeedsRevalidation(app, id), false);
    await say(app, id, "Turn 2");
    assert.equal(captured[0]!.users[0]!.blocks[0], captured[1]!.users[0]!.blocks[0]);

    // Add a card via Nadi HTTP route: invalidates replay check until Turn 3 revalidates; firstUser stays byte-identical.
    assert.equal(await postCard(app, "ADDED_VIA_API"), 200);
    assert.equal(samskaraNeedsRevalidation(app, id), true);
    await say(app, id, "Turn 3");
    assert.equal(samskaraNeedsRevalidation(app, id), false);
    assert.equal(captured[2]!.users[0]!.blocks[0], captured[1]!.users[0]!.blocks[0]);
    assert.ok(captured[2]!.users[2]!.text.includes("ADDED_VIA_API"));
    assert.equal(
        JSON.stringify(captured[2]!.messages.slice(0, captured[1]!.messages.length)),
        JSON.stringify(captured[1]!.messages),
    );

    // Restart server and add another card offline: Turn 1..3 messages stay byte-identical, new card anchors on Turn 4.
    await app.close();
    setCards([
        {
            id: "m-base",
            kind: "fact",
            scope: "global",
            always: true,
            date: "2026-12-07",
            title: "BASE_CARD_ONE",
            rule: "BASE_CARD_ONE",
            tokens: 12,
        },
        {
            id: "m-added-2",
            kind: "fact",
            scope: "global",
            date: "2026-12-07",
            title: "ADDED_VIA_API",
            rule: "ADDED_VIA_API",
            tokens: 12,
        },
        {
            id: "m-offline",
            kind: "fact",
            scope: "global",
            date: "2026-12-07",
            title: "ADDED_OFFLINE",
            rule: "ADDED_OFFLINE",
            tokens: 12,
        },
    ]);

    app = await openInstance(dir, captured, false);
    assert.equal(samskaraNeedsRevalidation(app, id), true);
    await say(app, id, "Turn 4");
    assert.equal(samskaraNeedsRevalidation(app, id), false);
    assert.equal(
        JSON.stringify(captured[3]!.messages.slice(0, captured[2]!.messages.length)),
        JSON.stringify(captured[2]!.messages),
    );
    assert.ok(captured[3]!.users[3]!.text.includes("ADDED_OFFLINE"));

    // Delete m-base via CLI: must drop persisted copy and rebuild firstUser without deleted card.
    setCards([
        {
            id: "m-offline",
            kind: "fact",
            scope: "global",
            date: "2026-12-07",
            title: "ADDED_OFFLINE",
            rule: "ADDED_OFFLINE",
            tokens: 12,
        },
    ]);
    await say(app, id, "Turn 5 after delete");
    assert.equal(captured[4]!.users[0]!.text.includes("BASE_CARD_ONE"), false);
    assert.ok(captured[4]!.users[0]!.text.includes("ADDED_OFFLINE"));

    // Failed verification fails closed: injects nothing and blocks CacheKeeper replay.
    setMode({ kind: "exit" });
    await say(app, id, "Turn 6 cli down");
    assert.equal(samskaraNeedsRevalidation(app, id), true);
    assert.equal(
        captured[5]!.users.some((u) => u.text.includes("<memory>")),
        false,
    );

    await app.close();
});

test("forks start empty, reuse parent first block only on exact line-by-line match, and chat removal clears persisted snapshot", async () => {
    rmSync(agentsDir, { recursive: true, force: true });
    mkdirSync(agentsDir, { recursive: true });
    writeBot("fork-bot.md", "Fork Bot");
    setMode({ kind: "ok" });
    setCards([
        {
            id: "m-parent",
            kind: "fact",
            scope: "global",
            always: true,
            date: "2026-12-07",
            title: "PARENT_LINE_OK",
            rule: "PARENT_LINE_OK",
            tokens: 12,
        },
    ]);

    const dir = join(root, "samsk-snap-fork");
    const captured: WireSnapshot[] = [];
    const app = await openInstance(dir, captured, true);

    try {
        const parentId = app.bots.list().find(({ bot }) => bot.name === "Fork Bot")!.conversationId;

        await say(app, parentId, "Parent turn 1");
        const entries = (
            await (await app.conversation(parentId)).entries({}, 20, undefined, context)
        ).items;
        const replyEntry = entries.findLast((e) => e.kind === "pi.assistant")!;

        // Fork 1: add a card after parent turn 1 -> every parent line is still in fresh lookup,
        // so fork reuses parent's exact firstUser block and places the added card on its opening turn.
        setCards([
            {
                id: "m-parent",
                kind: "fact",
                scope: "global",
                always: true,
                date: "2026-12-07",
                title: "PARENT_LINE_OK",
                rule: "PARENT_LINE_OK",
                tokens: 12,
            },
            {
                id: "m-since",
                kind: "fact",
                scope: "global",
                date: "2026-12-07",
                title: "ADDED_SINCE_PARENT",
                rule: "ADDED_SINCE_PARENT",
                tokens: 12,
            },
        ]);

        const fork1 = (
            await app.commands.fork(parentId, owner(app), { entryId: Number(replyEntry.id) })
        ).id;

        // fork: "initial" -> snapshot doc starts empty before the fork's first turn.
        assert.equal(
            (await app.harness.snapshot(SamskaraSnapshotDoc, fork1, context))?.snapshot,
            undefined,
        );

        await say(app, fork1, "Fork 1 turn");
        assert.equal(captured[1]!.users[0]!.blocks[0], captured[0]!.users[0]!.blocks[0]);
        assert.ok(captured[1]!.users[1]!.text.includes("ADDED_SINCE_PARENT"));

        // Fork 2: parent's card was modified so a rendered line no longer matches -> must use fresh block.
        setCards([
            {
                id: "m-parent",
                kind: "fact",
                scope: "global",
                always: true,
                date: "2026-12-07",
                title: "PARENT_LINE_CHANGED",
                rule: "PARENT_LINE_CHANGED",
                tokens: 12,
            },
        ]);
        const fork2 = (
            await app.commands.fork(parentId, owner(app), { entryId: Number(replyEntry.id) })
        ).id;

        await say(app, fork2, "Fork 2 turn");
        assert.notEqual(captured[2]!.users[0]!.blocks[0], captured[0]!.users[0]!.blocks[0]);
        assert.ok(captured[2]!.users[0]!.text.includes("PARENT_LINE_CHANGED"));
        assert.equal(captured[2]!.users[0]!.text.includes("PARENT_LINE_OK"), false);

        // Removing a fork clears its persisted SamskaraSnapshotDoc logically.
        assert.ok(
            (await app.harness.snapshot(SamskaraSnapshotDoc, fork1, context))?.snapshot !==
                undefined,
        );
        await app.commands.updateSession(fork1, owner(app), { archived: true });
        const [removed] = await app.sessionCleanup.remove(owner(app).id, [Number(fork1)]);

        assert.equal(removed?.done, true);
        assert.equal(
            (await app.harness.snapshot(SamskaraSnapshotDoc, fork1 as ConversationId, context))
                ?.snapshot,
            undefined,
        );
    } finally {
        await app.close();
    }
});

test("replaced user entry (view.contributions) and trailing system update still inject and deliver card deltas", async () => {
    rmSync(agentsDir, { recursive: true, force: true });
    mkdirSync(agentsDir, { recursive: true });
    writeBot("edit-bot.md", "Edit Bot");
    setMode({ kind: "ok" });
    setCards([
        {
            id: "m-base",
            kind: "fact",
            scope: "global",
            always: true,
            date: "2026-12-07",
            title: "BASE_CONTRIB",
            rule: "BASE_CONTRIB",
            tokens: 12,
        },
    ]);

    const captured: WireSnapshot[] = [];
    const app = await openInstance(join(root, "samsk-snap-contrib"), captured, true);

    try {
        const id = app.bots.list().find(({ bot }) => bot.name === "Edit Bot")!.conversationId;

        app.config.setSharedPromptCache(false);
        await say(app, id, "Turn 1 original");
        const entries = await (await app.conversation(id)).entries({}, 20, undefined, context);
        const firstUser = entries.items.find((entry) => entry.kind === "pi.user")!;

        // Replace Turn 1 via Durable `edits` (`messages`, not `model`) and update instructions so Durable
        // appends a trailing system update after Turn 2's user message.
        await app.harness.commit(async (tx) => {
            await tx.appendEntry(id, {
                kind: "nadi.edit-test",
                edits: [
                    {
                        target: firstUser.id,
                        action: "replace",
                        messages: [{ role: "user", content: "Turn 1 replaced", timestamp: 12345 }],
                    },
                ],
            });
        }, context);
        await (
            await app.conversation(id)
        ).configure({ instructions: "Updated instructions." }, context);
        setCards([
            {
                id: "m-base",
                kind: "fact",
                scope: "global",
                always: true,
                date: "2026-12-07",
                title: "BASE_CONTRIB",
                rule: "BASE_CONTRIB",
                tokens: 12,
            },
            {
                id: "m-delta",
                kind: "fact",
                scope: "global",
                date: "2026-12-07",
                title: "DELTA_AFTER_SYS",
                rule: "DELTA_AFTER_SYS",
                tokens: 12,
            },
        ]);

        await say(app, id, "Turn 2 after edit and system update");
        const turn2 = captured[1]!;

        assert.equal(turn2.messages[turn2.messages.length - 1]?.role, "system");
        assert.ok(turn2.users[0]!.text.includes("BASE_CONTRIB"));
        assert.ok(turn2.users[1]!.text.includes("DELTA_AFTER_SYS"));
    } finally {
        await app.close();
    }
});

test("late privacy/revocation race during cutoff, parentSnapshot, or saveSnapshot blocks injection and clears persisted/verified state", async () => {
    setMode({ kind: "ok" });
    setCards([
        {
            id: "m-priv",
            kind: "fact",
            scope: "global",
            always: true,
            date: "2026-12-07",
            title: "PRIVATE_RACE_CARD",
            rule: "PRIVATE_RACE_CARD",
            tokens: 12,
        },
    ]);

    const id = 42 as ConversationId;
    let tier: "private" | "shareable_only" = "private";
    let stored: unknown;
    const saves: unknown[] = [];
    let replayCheck: ((cid: ConversationId) => boolean) | undefined;
    let onCutoff: (() => void) | undefined;
    let onParent: (() => void) | undefined;
    let onSave: (() => void) | undefined;

    const fakeHost = {
        hasExtension: () => true,
        samskara: {
            injectionAllowed: () => true,
            target: async () => ({
                botId: "b1",
                placement: "host" as const,
                privacyTier: tier,
                env: { home, agentsHome: join(home, ".agents"), globalDir: memoryRoot },
            }),
            budgetTokens: () => 8000,
            cardTokenLimit: () => 80,
            cutoffView: async () => {
                onCutoff?.();

                return { headId: 1, userEntries: [{ entryId: 10, timestamp: 100 }] };
            },
            parentSnapshot: async () => {
                onParent?.();

                return undefined;
            },
            saveSnapshot: async (_cid: ConversationId, snap: unknown) => {
                stored = snap;
                saves.push(snap);
                onSave?.();
            },
            registerReplayCheck: (fn: (cid: ConversationId) => boolean) => {
                replayCheck = fn;

                return () => {};
            },
            log: () => {},
        },
    };
    const fakeWeb = {
        onDispose: () => {},
        route: () => {},
        client: () => {},
        error: (_s: number, m: string) => new Error(m),
    };
    const ext = samskaraExtension(fakeHost as never, fakeWeb as never);
    const beforeRequest = (
        ext.hooks?.[0]?.handlers as {
            beforeRequest: (
                arg: { messages: readonly { role: string; content: string; timestamp: number }[] },
                api: {
                    conversationId: ConversationId;
                    taskId: number;
                    snapshot: () => Promise<{ snapshot?: unknown }>;
                },
                ctx: { abortSignal?: AbortSignal },
            ) => Promise<unknown>;
        }
    ).beforeRequest;
    const callHook = () =>
        beforeRequest(
            { messages: [{ role: "user", content: "hi", timestamp: 100 }] },
            { conversationId: id, taskId: 1, snapshot: async () => ({ snapshot: stored }) },
            {},
        );

    // 1. Seed a verified private turn, then downgrade privacy during fast-path cutoffView await.
    assert.ok((await callHook()) !== undefined);
    assert.equal(replayCheck?.(id), true);

    onCutoff = () => {
        tier = "shareable_only";
    };

    assert.equal(await callHook(), undefined);
    assert.equal(stored, undefined);
    assert.equal(replayCheck?.(id), false);

    // 2. Normal path: downgrade privacy during parentSnapshot await -> no save, no inject, unverified.
    tier = "private";
    onCutoff = undefined;
    saves.length = 0;

    onParent = () => {
        tier = "shareable_only";
    };

    assert.equal(await callHook(), undefined);
    assert.equal(saves.length, 0);
    assert.equal(replayCheck?.(id), false);

    // 3. Normal path: downgrade privacy during saveSnapshot await -> clears just-saved copy, no inject, unverified.
    tier = "private";
    onParent = undefined;

    onSave = () => {
        tier = "shareable_only";
    };

    assert.equal(await callHook(), undefined);
    assert.equal(stored, undefined);
    assert.equal(saves.at(-1), undefined);
    assert.equal(replayCheck?.(id), false);
});
