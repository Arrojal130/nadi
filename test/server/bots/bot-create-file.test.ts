// Every new bot is an agent file: it gets the tools the same choice gave before, and nothing is left half made.
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    home,
    lastText,
    openApp,
    owner,
    root,
    scriptedModel,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { execFileSync } from "node:child_process";
import type { ToolSelection } from "../../../src/server/nadi/tools/policy-types.ts";
import { NAME_PROMPT } from "../../../src/server/nadi/bots/naming.ts";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";

const folder = join(home, ".agents", "agents");
let app: App;

before(async () => {
    mkdirSync(folder, { recursive: true });

    const route = (request: unknown) => {
        const { text } = lastText(request as never);

        return fauxAssistantMessage([
            fauxText(text.startsWith(NAME_PROMPT) ? "Garden Keeper" : `echo: ${text}`),
        ]);
    };

    app = await openApp(scriptedModel(route), join(root, "data"), undefined, { mainBot: true });
    app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
});

after(async () => {
    await app?.close();
    cleanUp();
});

const named = (name: string) => app.bots.list().filter(({ bot }) => bot.name === name);
const TOOLS = [
    "read",
    "write",
    "edit",
    "bash",
    "grep",
    "find",
    "ls",
    "bot_intercom",
    "bot_settings",
    "session_search",
    "image",
    "routine",
    "webhook",
    "gate",
    "desktop",
    "samsk_search",
    "bot_create",
    "antigravity",
    "background",
];

/** What the bot may use: admission decides, whatever list a chat's projection shows. */
async function toolsOf(id: Parameters<App["toolPolicies"]["allows"]>[0]) {
    const allows = await app.toolPolicies.allows(id, context);

    return TOOLS.filter((name) => allows(name));
}

test("a new bot is written as its agent file and bound to it", async () => {
    const made = await app.bots.createWithFile(owner(app), {
        name: "Scribe",
        role: "Writes notes",
        instructions: "## Mission\nWrite clear notes.",
        kind: "host",
        folder: work,
        color: "#336699",
    });
    const source = readFileSync(join(folder, "scribe.md"), "utf8");

    assert.equal(made.file, join(folder, "scribe.md"));
    assert.equal(made.bot.file, made.file);
    assert.equal(made.bot.color, "#336699");
    assert.match(
        source,
        /^---\nname: Scribe\ndescription: Writes notes\nnadi: \{ nadiFolder: .+ \}\n---\n\n## Mission\nWrite clear notes\.\n$/,
    );

    await app.bots.resyncAgentFiles();
    assert.equal(named("Scribe").length, 1);
});

test("the same tool choice gives the same tools with or without a file", async () => {
    const choices: (ToolSelection | undefined)[] = [
        undefined,
        { tools: ["read", "grep"], mcp: [], system: { mail: true } },
        { defaultTools: true, excludeTools: ["bash"], system: { chatSearch: true } },
        { defaultTools: true, mcp: [], system: { mail: true, chatSearch: true, desktop: false } },
    ];

    for (const [index, selection] of choices.entries()) {
        const before = await app.bots.create(
            owner(app),
            { name: `Fileless ${index}`, role: "r", kind: "host", folder: work },
            undefined,
            selection,
        );
        const after = await app.bots.createWithFile(
            owner(app),
            { name: `Filed ${index}`, role: "r", kind: "host", folder: work },
            selection,
        );

        assert.deepEqual(await toolsOf(after.id), await toolsOf(before.id), `choice ${index}`);
    }
});

test("a taken name writes nothing", async () => {
    const files = () => readdirSync(folder).sort();

    writeFileSync(join(folder, "quill-file.md"), "---\nname: Quill\nmodel: nobody/nothing\n---\n");
    const listed = files();

    await assert.rejects(
        app.bots.createWithFile(owner(app), { name: "Scribe" }),
        /bot called Scribe/,
    );
    await assert.rejects(
        app.bots.createWithFile(owner(app), { name: "quill" }),
        /quill-file\.md is called/,
    );
    assert.deepEqual(files(), listed);
    rmSync(join(folder, "quill-file.md"));
});

test("a bot that cannot be made leaves no file behind", async () => {
    await assert.rejects(
        app.bots.createWithFile(owner(app), {
            name: "Lost",
            kind: "host",
            folder: join(root, "no-such-folder"),
        }),
    );
    assert.equal(existsSync(join(folder, "lost.md")), false);
    assert.equal(named("Lost").length, 0);
});

test("a look at the files while a bot is made makes no second bot", async () => {
    const tab = fakeTab(undefined, owner(app));

    await app.attach(tab.client);
    const making = app.bots.createWithFile(owner(app), { name: "Racer", role: "r" });
    const looks = [
        app.bots.resyncAgentFiles(),
        app.bots.syncAgentFiles(),
        app.bots.resyncAgentFiles(),
    ];

    const made = await making;

    await Promise.all(looks);

    assert.deepEqual(
        named("Racer").map(({ bot }) => bot.file),
        [made.file],
    );
    // Discovery never tried to make it too.
    assert.deepEqual(
        tab.events.filter(({ data }) => String(data.message).includes("racer.md")),
        [],
    );
});

test("a bot made without a name is named first, then written", async () => {
    const made = await app.bots.createWithFile(owner(app), { role: "Keeps the garden" });

    assert.equal(made.bot.name, "Garden Keeper");
    assert.equal(made.file, join(folder, "garden-keeper.md"));
});

test("a guest makes no bot and writes no file", async () => {
    const guest = app.config.addUser("File guest", "guest").user;

    await assert.rejects(app.bots.createWithFile(guest, { name: "Sneak" }), /Only the owner/);
    assert.equal(existsSync(join(folder, "sneak.md")), false);
});

test("bot_update on a file bot writes its file and applies it to its chat", async () => {
    const made = await app.bots.createWithFile(owner(app), { name: "Editor", role: "Edits" });
    const saved = await app.bots.updateFileProfile(owner(app), made.id, {
        role: "Edits long texts",
        instructions: "Cut every draft by a third.",
    });

    assert.deepEqual(saved, { file: made.file, reloaded: true });
    assert.match(
        readFileSync(made.file, "utf8"),
        /description: Edits long texts\n[^]*\nCut every draft by a third\.\n$/,
    );
    assert.equal(named("Editor")[0]?.bot.role, "Edits long texts");
    assert.match((await app.agentState(made.id))?.instructions ?? "", /Cut every draft by a third/);
});

test("only bots.ts makes a bot without a file", () => {
    const callers = execFileSync(
        "git",
        ["grep", "-l", "-E", "bots\\.create\\(|this\\.create\\(", "--", "src"],
        {
            encoding: "utf8",
        },
    )
        .trim()
        .split("\n");

    assert.deepEqual(callers, ["src/server/nadi/bots/bots.ts"]);
});
