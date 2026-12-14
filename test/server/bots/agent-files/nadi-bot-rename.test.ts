import {
    context,
    home,
    modelTexts,
    openApp,
    owner,
    say,
    scriptedModel,
    work,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, relative } from "node:path";
import { after, before, test } from "node:test";
import { createHandler } from "../../../../src/server/http.ts";
import { agentFileRevision } from "../../../../src/server/nadi/agent-files/agent-file-edit.ts";
import { agentFrontmatter } from "../../../../src/server/nadi/agent-files/agent-files.ts";
import { renameFileBot } from "../../../../src/server/nadi/bots/bot-rename.ts";
import { startProfileSession } from "../../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import { resolveSamskaraPreviewTarget } from "../../../../src/server/nadi/context/samskara-context.ts";
import { BotPoliciesDoc } from "../../../../src/server/storage/docs.ts";

const shared = join(home, ".agents", "agents");
const claude = join(home, ".claude", "agents");
const target = join(shared, "stable-stem.md");
const sender = join(shared, "sender.md");
const legacy = join(shared, "noid.md");
const shadow = join(claude, ".hidden.md");
const all = join(claude, "all.md");
const clash = join(claude, ".collision.md");
const read = (file: string) => fs.readFileSync(file, "utf8");
const write = (file: string, header: string) =>
    fs.writeFileSync(file, `---\n${header}\n---\nResearch written in the body.\n`);
const grants = (path: string) => agentFrontmatter(read(path)).frontmatter.delegates;
const files = [target, sender, legacy, shadow, all];
const originals = () => files.map(read);

for (const folder of [shared, claude]) {
    fs.mkdirSync(folder, { recursive: true });
}

write(target, `name: Research\nnadiFolder: ${work}\nnadi: {memoryInjection: true}`);
write(
    sender,
    "name: Sender\ndelegates: [ ' RESEARCH ', research, Other ]\ndescription: 'Research'",
);
write(legacy, `name: Om\nmain: true\nnadiFolder: ${work}\ndelegates: [Research]`);
write(shadow, "name: Sender\ndelegates: [Research, Researcher]");
write(all, "name: Anyone\ndelegates: all");

process.env.AGENTS_HOME = join(home, ".agents");
process.env.SAMSK_GLOBAL_DIR = join(home, ".agents", "memory");
process.env.SAMSK_ALLOW_PROJECT = "0";

const app = await openApp(scriptedModel(), undefined, undefined, { mainBot: true });

app.config.defaultModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
const { conversationId: id, bot } = app.bots.list().find(({ bot }) => bot.file === target)!;
const me = owner(app);
const noFile = await app.bots.create(me, { name: "No file sender", kind: "host", folder: work });
const server = createServer(
    createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, localOwner: true, restart() {} }),
);
let url: string;
const draft = {
    botId: bot.id,
    oldName: bot.name,
    path: target,
    name: "Research Lead",
    revision: agentFileRevision(read(target)),
};
const request = (patch = {}) =>
    fetch(`${url}/api/bots/${id}/rename`, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Nadi": "1" },
        body: JSON.stringify({ ...draft, ...patch }),
    });

async function refuses(patch: object, reason: RegExp) {
    const response = await request(patch);

    assert.equal(response.status, 409);
    const { error } = (await response.json()) as { error: string };

    assert.match(error, reason);

    return error;
}

before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await app.harness.commit(async (tx) => {
        (await tx.doc(BotPoliciesDoc)).bots[noFile.bot.id] = {
            override: { delegates: ["research"] },
        };
    }, context);
});

after(async () => {
    server.close();
    await app.close();
});

test("refuses hidden old and new names, retired claims and dormant file and DB grants without replacing any file", async () => {
    const before = originals();

    for (const name of ["Research", "Research Lead"]) {
        write(clash, `name: ${name}`);
        await refuses({}, /already claims/);
    }

    const archived = await app.bots.create(me, {
        name: "Research Lead",
        kind: "host",
        folder: work,
    });

    await app.bots.setRetired(me, archived.id, true);
    fs.rmSync(clash);
    await refuses({}, /including retired bots/);

    write(clash, "name: Irrelevant\ndelegates: [Later]");
    await refuses({ name: "Later" }, /already grants/);
    fs.rmSync(clash);
    await app.harness.commit(async (tx) => {
        (await tx.doc(BotPoliciesDoc)).bots[noFile.bot.id]!.override!.delegates = [
            "research",
            "later",
        ];
    }, context);
    await refuses({ name: "Later" }, /already grants/);
    await app.harness.commit(async (tx) => {
        (await tx.doc(BotPoliciesDoc)).bots[noFile.bot.id]!.override!.delegates = ["research"];
    }, context);
    assert.deepEqual(originals(), before);
});

test("refuses unsafe list files, stale targets and non-owners including scoped owners", async () => {
    const before = originals();

    fs.chmodSync(shadow, 0o400);

    try {
        await refuses({ name: "Next" }, /writable/);
    } finally {
        fs.chmodSync(shadow, 0o600);
    }

    write(clash, "delegates: {broken: true}");
    await refuses({ name: "Next" }, /delegates must be/);
    fs.rmSync(clash);
    await refuses({ name: "Next", revision: "stale" }, /agent file changed/);

    for (const user of [
        app.config.addUser("Guest", "guest").user,
        { ...me, sessions: [String(id)] },
    ]) {
        await assert.rejects(renameFileBot(app, user, id, draft), { status: 403 });
    }

    const main = app.bots.list().find(({ bot }) => bot.main)!;

    await assert.rejects(
        app.bots.update(me, main.conversationId, { name: "Somebody else" }),
        /Om cannot be renamed/,
    );
    assert.deepEqual(originals(), before);
});

test("a backup failure leaves every agent file and the catalogue untouched", async (t) => {
    const before = originals();
    const write = fs.writeFileSync;
    const fault = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
        if (
            typeof args[0] === "string" &&
            relative(app.dataDir, args[0]).startsWith("agent-rename-")
        ) {
            throw new Error("fixture backup failed");
        }

        return write(...args);
    });

    syncBuiltinESMExports();

    try {
        await refuses({ name: "Next" }, /Cannot back up.*No replacements made/);
    } finally {
        fault.mock.restore();
        syncBuiltinESMExports();
    }

    assert.deepEqual(originals(), before);
    assert.equal(app.sessionMeta(id)?.bot?.name, draft.oldName);
});

test("a partial rewrite retries by exact bot, files and revisions; history and Samskara stay attached", async (t) => {
    const { id: chat } = await startProfileSession(app, me, id, "before-rename");

    await say(app, chat, "still in this chat");
    await app.memory.remember(id, me, { text: "Keep the original workspace." });
    const memory = await resolveSamskaraPreviewTarget(app, chat);

    assert.equal(memory.status, "eligible");
    assert.equal(memory.target.profile, "stable-stem");
    const cwd = app.cwdOf(chat);
    const before = originals();
    const log = t.mock.method(app, "log");
    const renameSync = fs.renameSync;
    const fault = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        if (to === sender) {
            throw new Error("fixture replacement failed");
        }

        renameSync(from, to);
    });

    syncBuiltinESMExports();
    const final = { name: "Next" };
    let error: string;

    try {
        error = await refuses(
            final,
            new RegExp(`Research.*Next.*${bot.id}.*Saved:.*noid.md.*Failed:.*sender.md`),
        );
    } finally {
        fault.mock.restore();
        syncBuiltinESMExports();
    }

    const folder = /Beforeimages: (.+)\. Retry the same rename\./.exec(error)?.[1];

    assert.ok(folder);
    assert.equal(dirname(folder), app.dataDir);
    assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
    assert.ok(log.mock.calls.some(({ arguments: [line] }) => line.includes(folder)));
    const copies = JSON.parse(read(join(folder, "paths.json"))) as Record<string, string>;

    assert.deepEqual(Object.values(copies).sort(), [target, sender, legacy, shadow].sort());

    for (const [file, original] of Object.entries(copies)) {
        const copy = join(folder, file);

        assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
        assert.equal(read(copy), before[files.indexOf(original)]);
    }

    assert.equal(app.sessionMeta(id)?.bot?.name, "Research");
    assert.equal(read(target), before[0]);
    const pendingPolicy = await app.harness.snapshot(BotPoliciesDoc, context);

    assert.deepEqual(pendingPolicy?.bots[noFile.bot.id]?.override?.delegates, ["research"]);
    assert.deepEqual(grants(legacy), ["next"]);
    await app.bots.resyncAgentFiles();
    await assert.rejects(
        app.bots.create(me, { name: "Next", kind: "host", folder: work }),
        /already/,
    );
    write(clash, "name: New source\ndelegates: [Research]");
    await refuses(final, /pending rename/);
    assert.deepEqual(grants(clash), ["Research"]);
    fs.rmSync(clash);

    const saved = await request(final);

    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), { botId: bot.id, name: "Next" });
    assert.deepEqual(app.sessionMeta(id)?.bot, { ...bot, name: "Next" });
    assert.deepEqual(grants(sender), ["next", "other"]);
    assert.deepEqual(grants(shadow), ["next", "researcher"]);
    assert.equal(read(all), before[4]);
    assert.ok(read(sender).includes("description: 'Research'\n---\nResearch written in the body."));
    assert.equal(app.sessionMeta(chat)?.profileSession?.anchor, Number(id));
    assert.equal(app.cwdOf(chat), cwd);
    assert.match((await modelTexts(app, chat)).join("\n"), /still in this chat/);
    const preview = await resolveSamskaraPreviewTarget(app, chat);

    assert.equal(preview.status, "eligible");
    assert.deepEqual(preview.target, memory.target);
    assert.ok(
        (await app.memory.view(chat, me)).lessons.some(
            ({ text }) => text === "Keep the original workspace.",
        ),
    );
    const policies = (await app.harness.snapshot(BotPoliciesDoc, context))!.bots;

    assert.deepEqual(policies[noFile.bot.id]?.override?.delegates, ["next"]);
    assert.ok(
        app.bots.delegationSenders(me, { ...bot, name: "Next" }, policies).includes(noFile.bot.id),
    );

    await app.bots.create(me, { name: "Research", kind: "host", folder: work });
    write(clash, "name: Another source\ndelegates: [Research]");
    await refuses(final, /bot changed/);
    assert.deepEqual(grants(clash), ["Research"]);
});
