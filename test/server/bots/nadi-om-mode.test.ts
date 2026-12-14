import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createHandler } from "../../../src/server/http.ts";
import { agentFrontmatter } from "../../../src/server/nadi/agent-files/agent-files.ts";
import {
    applyStarterUpdates,
    listStarterUpdates,
} from "../../../src/server/nadi/bots/bot-packs.ts";
import {
    cleanUp,
    context,
    home,
    lastText,
    modelTexts,
    openApp,
    owner,
    say,
    scriptedModel,
    type App,
} from "../../helpers.ts";

const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const call = role === "user" ? /CALL (\w+) (.+)$/.exec(text) : null;

    return call === null
        ? fauxAssistantMessage([fauxText("Ready")])
        : fauxAssistantMessage([fauxToolCall(call[1]!, JSON.parse(call[2]!))], {
              stopReason: "toolUse",
          });
});
const open = () => openApp(model, undefined, undefined, { mainBot: true });
let app: App;

after(async () => {
    await app?.close();
    cleanUp();
});

test("Setup seeds unified Om and Assistant, upgrades managed files and preserves owner instructions", async (t) => {
    const folder = join(home, ".agents", "agents");
    const path = join(folder, "om.md");

    app = await open();
    const main = app.sessionTools.mainBotSession()!;
    const cwd = app.cwdOf(main);

    t.mock.method(app.computer, "linuxEngineReachable", async () => true);
    const guest = app.config.addUser("Guest", "guest");
    const server = createServer(
        createHandler({
            app,
            localOwner: false,
            listen: { host: "127.0.0.1", port: 0 },
            restart() {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;
    const request = (route: string, body?: unknown, token = app.config.ownerToken) =>
        fetch(`http://127.0.0.1:${port}/api/${route}`, {
            headers: {
                authorization: `Bearer ${token}`,
                "X-Pocket": "1",
                "Content-Type": "application/json",
            },
            ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
        });

    const setup = { packs: [], placement: "docker", setupOm: true };

    assert.equal((await request("bot-packs", setup, guest.token)).status, 403);
    assert.equal((await request("bots/main/mode")).status, 404);
    assert.equal((await request("bots/main/mode", { mode: "coordinates" })).status, 404);
    assert.deepEqual(await (await request("bot-packs", setup)).json(), {
        installed: ["Assistant"],
        skipped: [],
    });
    assert.match(readFileSync(path, "utf8"), /^nadiStarter:\s*om$/m);
    const nadiOf = () =>
        agentFrontmatter(readFileSync(path, "utf8")).frontmatter.nadi as Record<string, unknown>;

    assert.deepEqual(nadiOf().preloadSkills, ["om"]);
    assert.deepEqual(await app.toolPolicies.selectedSkills(main, context, "preload"), ["om"]);
    // Seeded Om round-trips: no pending starter update.
    assert.equal(
        listStarterUpdates(app).bots.some(({ name }) => name === "Om"),
        false,
    );
    assert.equal(app.sessionMeta(main)?.bot?.file, path);
    assert.equal(app.cwdOf(main), cwd);
    const allows = await app.toolPolicies.allows(main, context);

    for (const tool of [
        "bash",
        "write",
        "edit",
        "read",
        "find",
        "grep",
        "ls",
        "memory",
        "schedule",
        "desktop",
        "bot_delegate",
    ]) {
        assert.equal(allows(tool), true, tool);
    }

    const assistant = app.bots.list().find(({ bot }) => bot.name === "Assistant")!;

    assert.equal(assistant.bot.kind, "computer");
    assert.equal((await app.toolPolicies.allows(assistant.conversationId, context))("bash"), true);
    await app.commands.configure(main, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    const delegate = (profile: string) =>
        `CALL bot_delegate ${JSON.stringify({ profile, chat: "new", brief: "Check the sample", reason: "Test a tracked hand-off" })}`;

    await say(app, main, delegate("Om"));
    assert.match(
        (await modelTexts(app, main)).at(-2)!,
        /No unique active profile|Cannot delegate to yourself/,
    );
    await app.commands.configure(assistant.conversationId, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    await say(app, main, delegate("Assistant"));
    assert.match((await modelTexts(app, main)).join("\n"), /Admitted/);
    await app.harness.waitForIdle(context);

    writeFileSync(
        path,
        "---\nname: Om\nmain: true\nnadiStarter: om\nnadi:\n  tools: [read]\n  preloadSkills: [own-skill]\n---\nOld starter.\n",
    );
    await app.bots.resyncAgentFiles();
    assert.equal(
        listStarterUpdates(app).bots.some(({ name }) => name === "Om"),
        true,
    );
    assert.equal((await app.toolPolicies.allows(main, context))("bash"), false);
    assert.equal((await request("bot-packs", setup)).status, 200);
    // The owner's own preloads survive a re-seed; the template's only fills an absent list.
    assert.deepEqual(nadiOf().preloadSkills, ["own-skill"]);

    // A top-level list survives a starter update too, and the template's is not added beside it.
    writeFileSync(
        path,
        "---\nname: Om\nmain: true\nnadiStarter: om\npreloadSkills: [own-top]\n---\nOld starter.\n",
    );
    await app.bots.resyncAgentFiles();
    const om = listStarterUpdates(app).bots.find(({ name }) => name === "Om")!;

    await applyStarterUpdates(app, [om.id]);
    const updated = agentFrontmatter(readFileSync(path, "utf8")).frontmatter;

    assert.deepEqual(updated.preloadSkills, ["own-top"]);
    assert.equal(Object.hasOwn(nadiOf(), "preloadSkills"), false);
    assert.equal((await app.toolPolicies.allows(main, context))("bash"), true);
    const custom = "---\nname: Om\nmain: true\ntools: [read]\n---\nExisting owner instructions.\n";

    writeFileSync(path, custom);
    assert.equal((await request("bot-packs", setup)).status, 200);
    await app.close();
    app = await open();
    assert.equal(readFileSync(path, "utf8"), custom);
    assert.equal((await app.toolPolicies.allows(main, context))("write"), false);
});
