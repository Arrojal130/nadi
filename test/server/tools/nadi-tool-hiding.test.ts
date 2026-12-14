import {
    type App,
    cleanUp,
    context,
    home,
    lastText,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { dirname, join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { ConfigStore } from "../../../src/server/runtime/config.ts";
import { McpCatalogDoc, McpServersDoc } from "../../../src/server/storage/docs.ts";
import { createHandler } from "../../../src/server/http.ts";
import { loadAgentFiles } from "../../../src/server/nadi/agent-files/agent-files.ts";
import { startProfileSession } from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";

const agents = join(home, ".agents", "agents");
const system = "system: {mail: false, sessionTools: false, botSettings: false, chatSearch: false}";

const put = (file: string, body: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
};

const agent = async (app: App, id: ConversationId) => (await app.conversation(id)).agent(context);
const offered = async (app: App, id: ConversationId) =>
    (await agent(app, id)).tools.map(({ name }) => name);

async function bot(app: App, name: string, frontmatter: string) {
    const file = join(agents, `${name}.md`);

    put(
        file,
        `---\nname: ${name}\nnoidFolder: ${work}\n${system}\n${frontmatter}\n---\nFixture.\n`,
    );
    await app.bots.syncAgentFiles();

    return app.bots.list().find((row) => row.bot.file === file)!.conversationId;
}

function preload() {
    put(
        join(process.env.PI_CODING_AGENT_DIR!, "skills", "p3c", "SKILL.md"),
        "---\nname: p3c\ndescription: P3c fixture\n---\nP3c preload body.\n",
    );
}

async function listen(t: TestContext, handler: RequestListener) {
    const server = createServer(handler).listen(0, "127.0.0.1");

    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    await once(server, "listening");

    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

after(cleanUp);

test("CSV hiding keeps artifact searchable and executable in Codemode with a warm trunk", async (t) => {
    preload();
    const code = `return [(await searchTools("artifact")).map(t => t.name),
        await tools.artifact({id: "p3c-example", title: "P3c Example", type: "markdown", content: "Fixture"})]`;
    const app = await openApp(
        scriptedModel((request) =>
            lastText(request as never).role === "user"
                ? fauxAssistantMessage([fauxToolCall("codemode", { code })], {
                      stopReason: "toolUse",
                  })
                : fauxAssistantMessage([fauxText("done")]),
        ),
        join(root, "artifact"),
    );

    t.after(() => app.close());
    const id = await bot(
        app,
        "Hiding artifact",
        "model: faux/faux-1\ntools: [artifact, codemode]\ncodemodeTools: artifact, artifact\npreloadSkills: p3c",
    );

    assert.deepEqual(await offered(app, id), ["codemode", "chat_search"]);
    await say(app, id, "publish it");
    const result = (await app.transcripts.allEntries(id, false)).find(
        (entry) => entry.kind === "toolResult" && entry.name === "codemode",
    );

    assert.ok(result?.kind === "toolResult");
    assert.match(result.text, /\[\s*"artifact"\s*\]/);
    assert.match(result.text, /Published.*P3c Example/);
    const messages = (await (await app.conversation(id)).context(context)).messages;

    const system = JSON.stringify(messages.filter(({ role }) => role === "system"));

    assert.match(system, /warm_trunk[^]*P3c preload body/);
    // Deferring the direct artifact tool must not hide its guidance from the model.
    assert.match(system, /closed html fence[^]*scripts off until the user taps Run/);
    assert.match(system, /artifact tool for standalone or versioned work/);
    const { items } = await (await app.conversation(id)).entries({}, 20, undefined, context);
    const reply = items.find(({ kind }) => kind === "pi.assistant")!;
    const { id: fork } = await app.commands.fork(id, owner(app), { entryId: Number(reply.id) });

    assert.deepEqual(await offered(app, fork), ["codemode", "chat_search"]);

    // An invite prevents bot parity. This derived fork keeps its working tools without bot hiding.
    const user = owner(app);

    app.config.addInvite("derived-hiding", {
        role: "guest",
        session: String(id),
        createdBy: user.id,
        expiresAt: app.now() + 60_000,
    });
    const { id: derived } = await app.commands.fork(id, user, { entryId: Number(reply.id) });

    assert.deepEqual(
        new Set(await offered(app, derived)),
        new Set(["codemode", "artifact", "chat_search"]),
    );
});

test("toggling extensions restores original and fresh sessions, without losing deferred loads", async (t) => {
    const data = join(root, "toggles");
    const config = new ConfigStore(data);

    // Overwrite only the disposable fixture config, not the server's config.
    writeFileSync(
        config.file,
        JSON.stringify({
            ...JSON.parse(readFileSync(config.file, "utf8")),
            deferredTools: ["watch_pr", "tool_search", "codemode", "chat_search"],
        }),
    );
    const app = await openApp(scriptedModel(), data);

    t.after(() => app.close());
    const id = await bot(
        app,
        "Toggle fixture",
        "model: faux/faux-1\ntools: [artifact, codemode, tool_search, watch_pr, schedule]\ncodemodeTools: [artifact, codemode, tool_search, watch_pr]",
    );
    const { id: fresh } = await startProfileSession(app, owner(app), id, "toggle-test");

    assert.ok((await offered(app, fresh)).includes("chat_search"));
    assert.deepEqual(
        (await agent(app, fresh)).deferred.map(({ name }) => name),
        ["watch_pr"],
    );
    await app.harness.commit(async (tx) => {
        (await tx.doc(AgentDoc, id)).modelTools = { remove: ["artifact"], add: ["watch_pr"] };
    }, context);

    for (const enabled of [false, true]) {
        await app.setExtensionEnabled(owner(app), "codemode.ts", enabled);

        for (const session of [id, fresh]) {
            assert.equal((await offered(app, session)).includes("artifact"), !enabled);
        }

        assert.deepEqual((await app.agentState(id))?.modelTools, {
            add: ["watch_pr", "chat_search"],
            ...(enabled ? { remove: ["artifact"] } : {}),
        });
    }

    await app.setExtensionEnabled(owner(app), "codemode.ts", false);
    await app.setExtensionEnabled(owner(app), "tool-search.ts", false);
    assert.ok((await offered(app, fresh)).includes("watch_pr"));
    await app.setExtensionEnabled(owner(app), "codemode.ts", true);
    const view = await app.toolPolicies.save(owner(app), id, {
        tools: ["artifact", "tool_search"],
    });

    assert.deepEqual(await offered(app, id), ["artifact", "chat_search"]);
    assert.deepEqual(view.codemodeTools, []);
});

test("reload keeps hiding and partial saves scoped to original, fresh and frozen sibling policies", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "reload-hiding"));

    t.after(() => app.close());
    const id = await bot(
        app,
        "Reload hiding",
        "model: faux/faux-1\ntools: [artifact, codemode, watch_pr]\ncodemodeTools: artifact\nmcp: alpha",
    );
    const { id: fresh } = await startProfileSession(app, owner(app), id, "reload-fresh");
    const { id: sibling } = await startProfileSession(app, owner(app), id, "reload-sibling");
    const file = app.sessionMeta(id)!.bot!.file!;
    const reloadFile = (hiding: string) =>
        put(
            file,
            `---\nname: Reload hiding\nnoidFolder: ${work}\n${system}\nmodel: faux/faux-1\ntools: [artifact, read, codemode, watch_pr]\nmcp: beta\n${hiding}\n---\nFixture.\n`,
        );

    await app.harness.commit(async (tx) => {
        (await tx.doc(AgentDoc, id)).modelTools = { remove: ["artifact"], add: ["watch_pr"] };
    }, context);
    reloadFile("codemodeTools: read");
    await app.bots.reload(owner(app), id);
    await app.bots.reload(owner(app), fresh);
    assert.deepEqual((await app.agentState(id))?.modelTools, {
        add: ["watch_pr"],
        remove: ["read"],
    });

    for (const enabled of [false, true]) {
        await app.setExtensionEnabled(owner(app), "codemode.ts", enabled);
        assert.equal((await offered(app, id)).includes("read"), !enabled);
        assert.equal((await offered(app, fresh)).includes("read"), !enabled);
        assert.equal((await offered(app, sibling)).includes("artifact"), !enabled);
        assert.equal((await offered(app, sibling)).includes("read"), false);
    }

    const mcpOnly = await app.toolPolicies.save(owner(app), id, { mcp: ["gamma"] });

    assert.deepEqual(mcpOnly.codemodeTools, ["read"]);
    assert.ok((await offered(app, id)).includes("artifact"));
    const next = await startProfileSession(app, owner(app), id, "after-partial-save");

    assert.equal((await offered(app, next.id)).includes("read"), false);
    const hidingOnly = await app.toolPolicies.save(owner(app), id, { codemodeTools: [] });

    assert.deepEqual(hidingOnly.mcp.grants, ["gamma"]);
    assert.ok((await offered(app, id)).includes("read"));
    assert.equal((await offered(app, fresh)).includes("read"), false);
    reloadFile("");
    await app.bots.reload(owner(app), fresh);
    assert.ok((await offered(app, fresh)).includes("read"));
    assert.ok((await offered(app, sibling)).includes("artifact") === false);
});

const inputSchema = { type: "object" as const, properties: {} };
const mcpName = (name: string) => `mcp__fixture__${name}`;

async function seedCatalog(app: App) {
    await app.setExtensionEnabled(owner(app), "nadi-mcp.ts", true);
    await app.harness.commit(async (tx) => {
        const settings = await tx.doc(McpServersDoc);
        const catalog = await tx.doc(McpCatalogDoc);

        settings.generation = 1;
        settings.servers = [
            {
                name: "fixture",
                enabled: true,
                url: "http://127.0.0.1:1/mcp",
                timeout: 1,
                generation: 1,
                exposure: "codemode",
                toolExposure: {
                    listed: "direct",
                    later: "deferred",
                    secret: "hidden",
                    excluded: "hidden",
                },
            },
        ];
        catalog.entries = [
            {
                generation: 1,
                discovery: { state: "discovered", checkedAt: 0 },
                tools: ["listed", "later", "scripted", "secret", "excluded"].map((name) => ({
                    name,
                    description: `Fixture ${name}.`,
                    inputSchema,
                    digest: name,
                })),
            },
        ];
    }, context);
    await app.mcp.syncExtensions();
}

const schemaTokens = (name: string, description: string, parameters: object) =>
    Math.ceil(JSON.stringify({ name, description, parameters }).length / 4);

test("Tools API counts granted exposure and patches local, MCP, and Codemode fields independently", async (t) => {
    const app = await openApp(scriptedModel(), join(root, "api"));

    t.after(() => app.close());
    await seedCatalog(app);
    const id = await bot(
        app,
        "Tools API fixture",
        "tools: [read, artifact, codemode, tool_search]\nmcp: fixture:listed, fixture:later, fixture:scripted, fixture:secret\ncodemodeTools: artifact",
    );
    const url = await listen(
        t,
        createHandler({
            app,
            localOwner: true,
            listen: { host: "127.0.0.1", port: 0 },
            restart() {},
        }),
    );
    const api = (patch?: object) =>
        fetch(`${url}/api/bots/${id}/tools`, {
            headers: { "x-pocket": "1", "content-type": "application/json" },
            ...(patch === undefined ? {} : { method: "POST", body: JSON.stringify(patch) }),
        });
    const before = await (await api()).json();
    const artifact = (await agent(app, id)).callable.find(({ name }) => name === "artifact")!;
    const mcpSaved = ["later", "scripted", "secret"].reduce(
        (sum, name) => sum + schemaTokens(mcpName(name), `Fixture ${name}.`, inputSchema),
        0,
    );

    assert.deepEqual(before.summary, {
        direct: 5,
        codemode: 2,
        deferred: 1,
        hidden: 1,
        estimatedSavedTokens:
            mcpSaved + schemaTokens(artifact.name, artifact.description, artifact.parameters),
    });
    assert.deepEqual(before.codemodeTools, ["artifact"]);
    assert.equal((await api({ codemodeTools: ["mcp__fixture__secret"] })).status, 400);
    const after = await (await api({ codemodeTools: [] })).json();

    assert.deepEqual(after.tools, before.tools);
    assert.deepEqual(after.system, before.system);
    assert.deepEqual(after.mcp.grants, before.mcp.grants);
    assert.deepEqual(
        new Set(await offered(app, id)),
        new Set(["read", "artifact", "codemode", "tool_search", mcpName("listed"), "chat_search"]),
    );
    assert.deepEqual(
        (await (await api({ tools: ["artifact", "codemode"], mcp: [] })).json())
            .configuredCodemodeTools,
        [],
    );
    assert.deepEqual((await (await api({ codemodeTools: ["artifact"] })).json()).mcp.grants, []);
    assert.deepEqual((await (await api({ mcp: ["fixture:later"] })).json()).codemodeTools, [
        "artifact",
    ]);
    const { id: fresh } = await startProfileSession(app, owner(app), id, "api-mcp-policy");
    const allows = await app.toolPolicies.allows(fresh, context);

    assert.equal(allows(mcpName("later")), true);
    assert.equal(allows(mcpName("listed")), false);
    assert.equal(allows("read"), false);
    assert.deepEqual((await (await api({ followFile: true })).json()).mcp.grants, [
        "fixture:later",
    ]);
});

type Payload = {
    tools?: object[];
    messages: { role: string; content?: unknown }[];
    system?: unknown;
};

function openAiReply(request: Payload) {
    const wantsSearch = request.messages.at(-1)?.content === "Find the deferred tool";
    const delta = wantsSearch
        ? {
              tool_calls: [
                  {
                      index: 0,
                      id: "search-fixture",
                      type: "function",
                      function: {
                          name: "tool_search",
                          arguments: JSON.stringify({ query: mcpName("later") }),
                      },
                  },
              ],
          }
        : { content: "ok" };
    const reply = {
        id: "fixture",
        choices: [{ index: 0, delta, finish_reason: wantsSearch ? "tool_calls" : "stop" }],
    };

    return `data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`;
}

function anthropicReply() {
    const events = [
        {
            type: "message_start",
            message: {
                id: "fixture",
                type: "message",
                role: "assistant",
                content: [],
                usage: { input_tokens: 1, output_tokens: 0 },
            },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
    ];

    return events
        .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        .join("");
}

async function modelPeer(t: TestContext, anthropic: boolean) {
    const payloads: Payload[] = [];
    const baseUrl = await listen(t, async (request, response) => {
        const chunks: Buffer[] = [];

        for await (const chunk of request) {
            chunks.push(chunk);
        }

        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Payload;

        payloads.push(payload);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(anthropic ? anthropicReply() : openAiReply(payload));
    });
    const app = await openApp(
        scriptedModel(),
        join(root, anthropic ? "anthropic" : "route"),
        undefined,
        {
            configureModels: (models) =>
                models.registerProvider("p3c-wire", {
                    baseUrl: anthropic ? baseUrl : `${baseUrl}/v1`,
                    api: anthropic ? "anthropic-messages" : "openai-completions",
                    apiKey: "fixture-only",
                    models: [
                        {
                            id: "fixture",
                            name: "Fixture",
                            input: ["text"],
                            reasoning: false,
                            contextWindow: 100_000,
                            maxTokens: 4096,
                            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                        },
                    ],
                }),
        },
    );

    t.after(() => app.close());

    return { app, payloads };
}

for (const anthropic of [false, true]) {
    const label = anthropic ? "Anthropic" : "Route-style OpenAI";

    test(`${label} keeps declared tools byte-identical across turns with a warm trunk`, async (t) => {
        preload();
        const { app, payloads } = await modelPeer(t, anthropic);

        await seedCatalog(app);
        const id = await bot(
            app,
            `Wire ${label}`,
            "model: p3c-wire/fixture\ntools: [artifact, codemode, tool_search]\ncodemodeTools: artifact\npreloadSkills: p3c\nmcp: fixture",
        );
        const before = (await app.agentState(id))?.modelTools;

        await say(app, id, "First request");
        await say(app, id, anthropic ? "Second request" : "Find the deferred tool");
        assert.equal(payloads.length, anthropic ? 2 : 3);
        const declarations = JSON.stringify(payloads[0]!.tools);

        assert.match(declarations, /mcp__fixture__listed/);
        assert.doesNotMatch(declarations, /mcp__fixture__(scripted|later)|"name":"artifact"/);

        for (const { tools, messages, system } of payloads) {
            assert.equal(JSON.stringify(tools), declarations);
            assert.match(JSON.stringify(system ?? messages), /<warm_trunk>[^]*P3c preload body/);
        }

        assert.deepEqual((await app.agentState(id))?.modelTools, before);

        if (!anthropic) {
            const result = (await app.transcripts.allEntries(id, false)).find(
                (entry) => entry.kind === "toolResult" && entry.name === "tool_search",
            );

            assert.ok(result?.kind === "toolResult");
            assert.match(
                result.text,
                /Use these through codemode:[^]*await tools\.mcp__fixture__later/,
            );
        }
    });
}

test("invalid hiding is an unreadable agent file, not a default working-tool selection", () => {
    const path = join(agents, "invalid-p3c.md");

    put(path, "---\ntools: [read]\ncodemodeTools: [mcp__fixture__listed]\n---\n");
    const files = loadAgentFiles([agents]);

    assert.ok(files.unreadablePaths.has(path));
    assert.match(files.reasons.get(path) ?? "", /codemodeTools/);
});

test("artifact publishes from path when unused optional fields carry empty placeholders", async (t) => {
    const file = join(work, "sample-artifact.html");

    writeFileSync(file, "<h1>hello</h1>");
    const app = await openApp(
        scriptedModel((request) =>
            lastText(request as never).role === "user"
                ? fauxAssistantMessage(
                      [
                          fauxToolCall("artifact", {
                              id: "placeholder-path",
                              title: "From Path",
                              path: file,
                              content: "",
                              edits: [],
                          }),
                      ],
                      { stopReason: "toolUse" },
                  )
                : fauxAssistantMessage([fauxText("done")]),
        ),
        join(root, "artifact-placeholders"),
    );

    t.after(() => app.close());
    const id = await bot(app, "Artifact placeholder", "model: faux/faux-1\ntools: [artifact]");

    await say(app, id, "publish");
    const result = (await app.transcripts.allEntries(id, false)).find(
        (entry) => entry.kind === "toolResult" && entry.name === "artifact",
    );

    assert.ok(result?.kind === "toolResult");
    assert.equal(result.isError, false);
    assert.match(result.text, /Published "From Path" as artifact placeholder-path/);
});
