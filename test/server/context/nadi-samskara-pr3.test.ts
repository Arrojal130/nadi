import {
    type App,
    cleanUp,
    home,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { Computer } from "../../../src/server/nadi/computer/computer.ts";
import { findEligibleComputerSamskaraProject } from "../../../src/server/nadi/context/samskara-computer-project.ts";
import { findSamskaraCli } from "../../samskara-cli.ts";

const EXTENSION = "nadi-samskara.ts";
const REAL_SAMSKARA_BIN = findSamskaraCli();
const agentsDir = join(home, ".agents", "agents");
const memoryRoot = join(home, ".agents", "memory");
const binDir = mkdtempSync(join(tmpdir(), "nadi-samskara-pr3-bin-"));
const stateDir = mkdtempSync(join(tmpdir(), "nadi-samskara-pr3-state-"));
const modeFile = join(stateDir, "mode.json");
const originalPath = process.env.PATH ?? "";

mkdirSync(agentsDir, { recursive: true });
mkdirSync(memoryRoot, { recursive: true });
writeFileSync(modeFile, JSON.stringify({ kind: "real" }), "utf8");

writeFileSync(
    join(binDir, "samsk"),
    `#!${process.execPath}
const fs = require("node:fs");
const cp = require("node:child_process");
const mode = JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, "utf8"));
if (mode.kind === "fixture_json") {
    process.stdout.write(JSON.stringify(mode.payload) + "\\n");
    process.exit(0);
}
if (mode.kind === "legacy_no_flag" && process.argv.includes("--only-shareable-profile")) {
    process.stderr.write("samsk: unknown flag: --only-shareable-profile\\n");
    process.exit(1);
}
if (mode.kind === "delay") {
    if (mode.startedFile) fs.writeFileSync(mode.startedFile, "started", "utf8");
    const poll = setInterval(() => {
        if (!mode.releaseFile || fs.existsSync(mode.releaseFile)) {
            clearInterval(poll);
            const res = cp.spawnSync(${JSON.stringify(REAL_SAMSKARA_BIN ?? "")}, process.argv.slice(2), { stdio: "inherit" });
            process.exit(res.status ?? 1);
        }
    }, 10);
    return;
}
const res = cp.spawnSync(${JSON.stringify(REAL_SAMSKARA_BIN ?? "")}, process.argv.slice(2), { stdio: "inherit" });
process.exit(res.status ?? 1);
`,
    { mode: 0o755 },
);

process.env.PATH = `${binDir}:${originalPath}`;
process.env.AGENTS_HOME = join(home, ".agents");
process.env.SAMSK_GLOBAL_DIR = memoryRoot;

after(async () => {
    process.env.PATH = originalPath;
    rmSync(binDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    await cleanUp();
});

function setMode(mode: Record<string, unknown>): void {
    writeFileSync(modeFile, JSON.stringify(mode), "utf8");
}

function captureAllUserText(ctx: {
    messages: readonly { role: string; content: unknown }[];
}): string {
    return ctx.messages
        .filter((msg) => msg.role === "user")
        .flatMap((msg) =>
            typeof msg.content === "string"
                ? [msg.content]
                : Array.isArray(msg.content)
                  ? msg.content.map((block: { text?: string }) => block.text ?? "")
                  : [],
        )
        .join("\n");
}

async function openReady(model: ReturnType<typeof scriptedModel>, dataDir: string): Promise<App> {
    const app = await openApp(model, dataDir);

    app.config.defaultModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    await app.setExtensionEnabled(owner(app), EXTENSION, true);
    await app.bots.syncAgentFiles();

    for (const { conversationId } of app.bots.list({ archived: true })) {
        await app.commands.configure(conversationId, owner(app), {
            model: { provider: "faux", modelId: "faux-1" },
            thinkingLevel: "off",
        });
    }

    return app;
}

function setupComputerProjectFixture() {
    const fixture = mkdtempSync(join(tmpdir(), "nadi-samskara-comp-proj-"));
    const wsHost = join(fixture, "Nadi", "computer");
    const botsHost = join(wsHost, "bots");
    const botWs = join(botsHost, "builder");
    const repo = join(botWs, "my-app");
    const subdir = join(repo, "src");
    const outside = join(fixture, "outside-secret");
    const checkout = join(botWs, "nadi-checkout");
    const escapeRepo = join(botWs, "escape-repo");
    const symWs = join(botsHost, "symbot");
    const broadBindRepo = join(fixture, "broad-bind-repo");

    mkdirSync(join(repo, ".agents", "memory"), { recursive: true });
    writeFileSync(join(repo, ".agents", "memory", "facts.md"), "# Facts\n", "utf8");
    mkdirSync(subdir, { recursive: true });
    mkdirSync(join(outside, ".agents", "memory"), { recursive: true });
    mkdirSync(join(checkout, ".agents", "memory"), { recursive: true });
    mkdirSync(join(wsHost, ".agents", "memory"), { recursive: true });
    mkdirSync(join(botsHost, ".agents", "memory"), { recursive: true });
    mkdirSync(join(escapeRepo, ".agents"), { recursive: true });
    symlinkSync(join(outside, ".agents", "memory"), join(escapeRepo, ".agents", "memory"));
    symlinkSync(outside, symWs);
    mkdirSync(join(broadBindRepo, ".agents"), { recursive: true });
    symlinkSync(join(checkout, ".agents", "memory"), join(broadBindRepo, ".agents", "memory"));

    return {
        fixture,
        repo,
        activeMounts: [
            { source: wsHost, target: "/nadi", mode: "rw" as const },
            { source: fixture, target: "/mnt/broad", mode: "rw" as const },
        ],
        opts: {
            home: join(fixture, "home"),
            agentsHome: join(fixture, "home", ".agents"),
            globalDir: join(fixture, "home", ".agents", "memory"),
            checkoutRoot: checkout,
        },
    };
}

test("computer project detection: active bind works, drafts/symlinks/escapes/checkout/remote are rejected", async () => {
    const { fixture, repo, activeMounts, opts } = setupComputerProjectFixture();

    try {
        assert.deepEqual(
            findEligibleComputerSamskaraProject(
                "/nadi/bots/builder/my-app/src",
                "builder",
                activeMounts,
                opts,
            ),
            {
                project: repo,
                label: "my-app",
                confinementRoot: join(fixture, "Nadi", "computer", "bots", "builder"),
            },
        );

        for (const [blocked, slug] of [
            ["/mnt/draft-only/my-app", "builder"],
            ["/nadi/bots/builder", "builder"],
            ["/nadi/bots/other/my-app", "builder"],
            ["/nadi/shared/my-app", "builder"],
            ["/mnt/agents-workspaces/builder-workspace/my-app", "builder"],
            ["/nadi/bots/builder/nadi-checkout", "builder"],
            ["/nadi/bots/builder/escape-repo", "builder"],
            ["/nadi/bots/symbot", "symbot"],
            ["/mnt/broad/broad-bind-repo", "builder"],
        ] as const) {
            assert.equal(
                findEligibleComputerSamskaraProject(blocked, slug, activeMounts, opts),
                undefined,
                `expected ${blocked} to be rejected`,
            );
        }

        const remote = new Computer({ dockerHost: "ssh://remote-host" }, async () => "[]");

        assert.deepEqual(await remote.activeBindMounts(), []);
    } finally {
        rmSync(fixture, { recursive: true, force: true });
    }
});

function seedSharedTierCards(): void {
    writeFileSync(
        join(agentsDir, "share-bot.md"),
        `---\nname: Share Bot\ndescription: Shared tier bot\ntools: [read]\n---\n\nHelp.\n`,
        "utf8",
    );
    const profileDir = join(memoryRoot, "profiles", "share-bot");

    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
        join(memoryRoot, "facts.md"),
        `# Facts\n\n- m-priv-glob-1 | fact | global | active | 2026-11-30 | PRIVATE_GLOBAL_CANARY_PR3 | src:test\n`,
        "utf8",
    );
    writeFileSync(
        join(profileDir, "facts.md"),
        `# Facts\n\n- m-priv-prof-1 | fact | profile:share-bot | active | 2026-11-30 | PRIVATE_PROFILE_CANARY_PR3 | src:test\n- m-pub-prof-1 | fact | profile:share-bot | active | 2026-11-30 | PUBLIC_SHAREABLE_CANARY_PR3 | src:test | shareable\n`,
        "utf8",
    );
}

async function verifyMidflightInviteDropsPrivateSnapshot(
    app: App,
    conversationId: App["bots"] extends { list(): Array<{ conversationId: infer C }> } ? C : never,
    captured: string[],
): Promise<void> {
    app.config.removeInvite("invite-pr3-shared");
    seedSharedTierCards();
    app.config.setSamskaraBudgetTokens(2200);
    const startedFile = join(stateDir, "pr3-started");
    const releaseFile = join(stateDir, "pr3-release");

    rmSync(startedFile, { force: true });
    rmSync(releaseFile, { force: true });
    setMode({ kind: "delay", startedFile, releaseFile });
    captured.length = 0;
    const inflight = say(app, conversationId, "Mid-flight invite turn");

    await until(
        () => existsSync(startedFile) && readFileSync(startedFile, "utf8") === "started",
        "private CLI started",
    );
    app.config.addInvite("invite-pr3-midflight", {
        createdBy: owner(app).id,
        expiresAt: app.now() + 60_000,
        role: "guest",
        session: String(conversationId),
    });
    writeFileSync(releaseFile, "go", "utf8");
    await inflight;
    setMode({ kind: "real" });
    assert.equal(captured[0]!.includes("PRIVATE_GLOBAL_CANARY_PR3"), false);
    assert.equal(captured[0]!.includes("PRIVATE_PROFILE_CANARY_PR3"), false);
}

test("shared-chat privacy tier: warm cache isolation, no private store reads, mid-flight invite, legacy fail-closed", async (t) => {
    if (REAL_SAMSKARA_BIN === undefined) {
        t.skip("samskara CLI not installed");

        return;
    }

    setMode({ kind: "real" });
    seedSharedTierCards();
    const captured: string[] = [];
    const model = scriptedModel((ctx) => {
        captured.push(captureAllUserText(ctx as never));

        return fauxAssistantMessage([fauxText("ok")]);
    });
    const app = await openReady(model, join(root, "samskara-pr3-shared"));

    t.after(() => app.close());
    const bot = app.bots.list().find(({ bot }) => bot.name === "Share Bot")!;

    await say(app, bot.conversationId, "Private turn");
    assert.ok(captured[0]!.includes("PRIVATE_GLOBAL_CANARY_PR3"));
    assert.ok(captured[0]!.includes("PRIVATE_PROFILE_CANARY_PR3"));
    assert.ok(captured[0]!.includes("PUBLIC_SHAREABLE_CANARY_PR3"));

    app.config.addInvite("invite-pr3-shared", {
        createdBy: owner(app).id,
        expiresAt: app.now() + 60_000,
        role: "guest",
        session: String(bot.conversationId),
    });
    writeFileSync(join(memoryRoot, "facts.md"), "Z".repeat(140 * 1024), "utf8");
    captured.length = 0;
    await say(app, bot.conversationId, "Shared turn");
    assert.ok(captured[0]!.includes("PUBLIC_SHAREABLE_CANARY_PR3"));
    assert.equal(captured[0]!.includes("PRIVATE_GLOBAL_CANARY_PR3"), false);
    assert.equal(captured[0]!.includes("PRIVATE_PROFILE_CANARY_PR3"), false);

    // External disk/CLI revocation takes effect immediately on the very next shared turn.
    writeFileSync(
        join(memoryRoot, "profiles", "share-bot", "facts.md"),
        `# Facts\n\n- m-pub-prof-1 | fact | profile:share-bot | active | 2026-11-30 | PUBLIC_SHAREABLE_CANARY_PR3 | src:test\n`,
        "utf8",
    );
    captured.length = 0;
    await say(app, bot.conversationId, "Shared turn after external revoke");
    assert.equal(captured[0]!.includes("PUBLIC_SHAREABLE_CANARY_PR3"), false);

    setMode({ kind: "legacy_no_flag" });
    app.config.setSamskaraBudgetTokens(2500);
    captured.length = 0;
    await say(app, bot.conversationId, "Legacy CLI shared turn");
    assert.equal(captured[0]!.includes("PUBLIC_SHAREABLE_CANARY_PR3"), false);
    assert.equal(captured[0]!.includes("PRIVATE_GLOBAL_CANARY_PR3"), false);

    await verifyMidflightInviteDropsPrivateSnapshot(app, bot.conversationId, captured);
});

function installBlockingMounts(app: App) {
    let releaseMounts!: () => void;
    let mountsStarted!: () => void;
    const started = new Promise<void>((resolve) => {
        mountsStarted = resolve;
    });
    const gate = new Promise<never[]>((resolve) => {
        releaseMounts = () => resolve([]);
    });

    app.computer.activeBindMounts = async () => {
        mountsStarted();

        return gate;
    };

    return { started, releaseMounts };
}

test("review regression (fixture CLI): warm mount-inspection invite race drops private cache", async (t) => {
    writeFileSync(
        join(agentsDir, "fixture-race-bot.md"),
        `---\nname: Fixture Race Bot\ndescription: Fixture race bot\ntools: [read]\n---\n\nHelp.\n`,
        "utf8",
    );
    const captured: string[] = [];
    const app = await openReady(
        scriptedModel((ctx) => {
            captured.push(captureAllUserText(ctx as never));

            return fauxAssistantMessage([fauxText("ok")]);
        }),
        join(root, "samskara-pr3-warm-mount-race"),
    );

    t.after(() => app.close());
    const bot = app.bots.list().find(({ bot }) => bot.name === "Fixture Race Bot")!;

    setMode({
        kind: "fixture_json",
        payload: {
            text: "PRIVATE_WARM_CACHE_CANARY",
            tokens: 10,
            included: 1,
            omitted: 0,
            scopes: { global: "/g", profile: "fixture-race-bot", project: null },
            cards: [
                {
                    id: "m-warm1",
                    kind: "fact",
                    scope: "global",
                    rule: "PRIVATE_WARM_CACHE_CANARY",
                },
            ],
        },
    });
    await say(app, bot.conversationId, "Warm private cache");
    assert.ok(captured[0]!.includes("PRIVATE_WARM_CACHE_CANARY"));

    const { started, releaseMounts } = installBlockingMounts(app);

    captured.length = 0;
    const warmTurn = say(app, bot.conversationId, "Warm turn raced by invite");

    await started;
    app.config.addInvite("invite-warm-mount-race", {
        createdBy: owner(app).id,
        expiresAt: app.now() + 60_000,
        role: "guest",
        session: String(bot.conversationId),
    });
    releaseMounts();
    await warmTurn;
    assert.equal(captured[0]!.includes("PRIVATE_WARM_CACHE_CANARY"), false);
});

test("review regression (fixture CLI): tampered shareable text ignored and malformed rows fail closed", async (t) => {
    writeFileSync(
        join(agentsDir, "fixture-share-bot.md"),
        `---\nname: Fixture Share Bot\ndescription: Fixture privacy bot\ntools: [read]\n---\n\nHelp.\n`,
        "utf8",
    );
    const captured: string[] = [];
    const app = await openReady(
        scriptedModel((ctx) => {
            captured.push(captureAllUserText(ctx as never));

            return fauxAssistantMessage([fauxText("ok")]);
        }),
        join(root, "samskara-pr3-fixture-tamper"),
    );

    t.after(() => app.close());
    const bot = app.bots.list().find(({ bot }) => bot.name === "Fixture Share Bot")!;
    const validCard = {
        id: "m-ok1",
        kind: "fact",
        scope: "profile",
        target: "fixture-share-bot",
        shareable: true,
        rule: "VALIDATED_PUBLIC_CARD",
    };

    app.config.addInvite("invite-fixture-tamper", {
        createdBy: owner(app).id,
        expiresAt: app.now() + 60_000,
        role: "guest",
        session: String(bot.conversationId),
    });
    setMode({
        kind: "fixture_json",
        payload: {
            text: "HOSTILE_LEAKED_SECRET_TEXT",
            tokens: 12,
            included: 1,
            omitted: 0,
            scopes: { global: null, profile: "fixture-share-bot", project: null },
            cards: [validCard],
        },
    });
    await say(app, bot.conversationId, "Tampered text check");
    assert.ok(captured[0]!.includes("VALIDATED_PUBLIC_CARD"));
    assert.equal(captured[0]!.includes("HOSTILE_LEAKED_SECRET_TEXT"), false);

    setMode({
        kind: "fixture_json",
        payload: {
            text: "SHOULD_NOT_APPEAR",
            tokens: 12,
            included: 2,
            omitted: 0,
            scopes: { global: null, profile: "fixture-share-bot", project: null },
            cards: [validCard, { bogus: true }],
        },
    });
    captured.length = 0;
    await say(app, bot.conversationId, "Malformed row check");
    assert.equal(captured[0]!.includes("VALIDATED_PUBLIC_CARD"), false);
    assert.equal(captured[0]!.includes("SHOULD_NOT_APPEAR"), false);
});

test("review regression: bot samsk_update clears shareable on rule edit", async (t) => {
    if (REAL_SAMSKARA_BIN === undefined) {
        t.skip("samskara CLI not installed");

        return;
    }

    setMode({ kind: "real" });
    writeFileSync(
        join(agentsDir, "edit-share-bot.md"),
        `---\nname: Edit Share Bot\ndescription: Edit shareable bot\ntools: [read]\nnoid: {tools: [read], toolGroups: [samskara]}\n---\n\nHelp.\n`,
        "utf8",
    );
    const profileDir = join(memoryRoot, "profiles", "edit-share-bot");

    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
        join(profileDir, "facts.md"),
        `# Facts\n\n- m-edit-sh-1 | fact | profile:edit-share-bot | active | 2026-11-30 | ORIGINAL_SHARED_RULE | src:test | shareable\n`,
        "utf8",
    );
    const captured: string[] = [];
    let step = 0;
    const model = scriptedModel((ctx) => {
        captured.push(captureAllUserText(ctx as never));
        step++;

        if (step === 1) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("samsk_update", {
                        id: "m-edit-sh-1",
                        rule: "UNREVIEWED_BOT_SECRET_EDIT",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });
    const app = await openReady(model, join(root, "samskara-pr3-edit-clears-share"));

    t.after(() => app.close());
    const bot = app.bots.list().find(({ bot }) => bot.name === "Edit Share Bot")!;

    await say(app, bot.conversationId, "Edit the shareable card");
    app.config.addInvite("invite-after-bot-edit", {
        createdBy: owner(app).id,
        expiresAt: app.now() + 60_000,
        role: "guest",
        session: String(bot.conversationId),
    });
    captured.length = 0;
    await say(app, bot.conversationId, "Invited turn after bot edit");
    assert.equal(captured[0]!.includes("UNREVIEWED_BOT_SECRET_EDIT"), false);
    assert.equal(captured[0]!.includes("ORIGINAL_SHARED_RULE"), false);
});

test("review regression: bot samsk_update clears shareable on title-only edit", async (t) => {
    if (REAL_SAMSKARA_BIN === undefined) {
        t.skip("samskara CLI not installed");

        return;
    }

    setMode({ kind: "real" });
    writeFileSync(
        join(agentsDir, "edit-title-share-bot.md"),
        `---\nname: Edit Title Share Bot\ndescription: Edit shareable title bot\ntools: [read]\nnoid: {tools: [read], toolGroups: [samskara]}\n---\n\nHelp.\n`,
        "utf8",
    );
    const profileDir = join(memoryRoot, "profiles", "edit-title-share-bot");

    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
        join(profileDir, "facts.md"),
        `# Facts\n\n- m-edit-tsh-1 | fact | profile:edit-title-share-bot | active | 2026-11-30 | ORIGINAL_SHARED_RULE_TITLE_TEST | src:test | shareable\n`,
        "utf8",
    );
    const captured: string[] = [];
    let step = 0;
    const model = scriptedModel((ctx) => {
        captured.push(captureAllUserText(ctx as never));
        step++;

        if (step === 1) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("samsk_update", {
                        id: "m-edit-tsh-1",
                        title: "UNREVIEWED_BOT_TITLE_EDIT",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });
    const app = await openReady(model, join(root, "samskara-pr5-title-clears-share"));

    t.after(() => app.close());
    const bot = app.bots.list().find(({ bot }) => bot.name === "Edit Title Share Bot")!;

    await say(app, bot.conversationId, "Retitle the shareable card");
    app.config.addInvite("invite-after-bot-retitle", {
        createdBy: owner(app).id,
        expiresAt: app.now() + 60_000,
        role: "guest",
        session: String(bot.conversationId),
    });
    captured.length = 0;
    await say(app, bot.conversationId, "Invited turn after bot retitle");
    assert.equal(captured[0]!.includes("UNREVIEWED_BOT_TITLE_EDIT"), false);
    assert.equal(captured[0]!.includes("ORIGINAL_SHARED_RULE_TITLE_TEST"), false);
});
