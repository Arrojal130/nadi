import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import {
    createAssistantMessageEventStream,
    createProvider,
    getCurrentSystemMessage,
    getSystemMessageText,
    normalizeContext,
    type Api,
    type Model,
    type SimpleStreamOptions,
    type TranscriptContext,
} from "@earendil-works/pi-ai";
import { streamSimple as streamAnthropicMessages } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as streamOpenAIResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { ProviderDoc, type ConversationId } from "@earendil-works/pi-durable";
import { NadiApp } from "../../../../src/server/app.ts";
import { createHandler } from "../../../../src/server/http.ts";
import { CLAUDE_CLI_PROVIDER } from "../../../../src/server/nadi/function-models/claude-cli.ts";
import { EssentialsMonitor } from "../../../../src/server/nadi/essentials.ts";
import type { EssentialsSnapshot } from "../../../../src/essentials.ts";
import {
    computeSharedPromptCacheKey,
    formatSubagentNameSentence,
    installSharedPromptCache,
    isSharedPromptCacheEligible,
} from "../../../../src/server/models/providers/shared-prompt-cache.ts";
import { cleanUp, context, home, owner, root, say } from "../../../helpers.ts";

after(cleanUp);

type CapturedCall = {
    context: TranscriptContext;
    payload: Record<string, unknown>;
};

function responsesProvider(
    captured: CapturedCall[],
    providerId = "loopback-openai",
    midConvo = true,
) {
    const model: Model<Api> = {
        id: "loopback-1",
        name: "Loopback",
        provider: providerId,
        api: "openai-responses",
        reasoning: true,
        input: ["text"],
        baseUrl: "http://127.0.0.1:0",
        contextWindow: 128_000,
        maxTokens: 4096,
        compat: { supportsMidConvoSystemMessages: midConvo, supportsDeveloperRole: true } as never,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };

    const run = (m: Model<Api>, ctx: TranscriptContext, options?: SimpleStreamOptions) => {
        const stream = createAssistantMessageEventStream();

        void (async () => {
            const first = midConvo ? ctx.messages[0] : getCurrentSystemMessage(ctx.messages);
            const input: Record<string, unknown>[] = [];

            if (first?.role === "system") {
                input.push({ role: "developer", content: getSystemMessageText(first) });
            }

            const raw = { model: m.id, input, prompt_cache_key: options?.sessionId ?? "" };
            const shaped = (await options?.onPayload?.(raw, m)) ?? raw;

            captured.push({ context: ctx, payload: shaped as Record<string, unknown> });
            const message = fauxAssistantMessage([fauxText("ok")]);

            stream.push({ type: "done", reason: "stop", message });
            stream.end(message);
        })();

        return stream;
    };

    return createProvider({
        id: providerId,
        name: providerId,
        auth: { apiKey: { name: "Loopback", resolve: async () => ({ auth: {} }) } },
        models: [model],
        api: { "openai-responses": { stream: run, streamSimple: run } },
    });
}

async function openEssentialsChat(
    essentials: EssentialsMonitor,
    shared: boolean,
    captured: CapturedCall[],
) {
    const cwd = join(root, `essentials-work-${shared}`);

    initGitRepo(cwd, "# Essentials prompt fixture\n");
    const app = await NadiApp.open({
        dataDir: join(root, `essentials-data-${shared}`),
        defaultCwd: cwd,
        home,
        supervised: false,
        mainBot: false,
        log: () => {},
        essentials,
        computer: { docker: "false", lifecycleDir: join(root, "essentials-life") },
        configureModels: (models) => {
            models.registerNativeProvider(
                responsesProvider(captured, "loopback-openai", false) as never,
            );
        },
    });

    const me = owner(app);
    const model = { provider: "loopback-openai", modelId: "loopback-1" };

    app.config.defaultModel = model;
    app.setSharedPromptCache(me, shared);
    const { id } = await app.bots.create(
        me,
        { name: "Essentials executor", kind: "host", folder: cwd },
        undefined,
        { toolGroups: ["core-coding"] },
    );

    await app.commands.configure(id, me, { model });

    return { app, id };
}

async function assertCoordinatorWithoutShell(app: NadiApp, captured: CapturedCall[]) {
    const me = owner(app);
    const { id } = await app.bots.create(
        me,
        { name: "Essentials coordinator", kind: "host", folder: app.defaultCwd },
        undefined,
        { toolGroups: ["code-read"] },
    );

    await app.commands.configure(id, me, {
        model: { provider: "loopback-openai", modelId: "loopback-1" },
    });
    assert.equal((await app.toolPolicies.allows(id, context))("bash"), false);
    assert.match(app.essentials!.summary("host")!, /Runtime tools: host/);
    await say(app, id, "Coordinate without using a shell.");
    const sections = getCurrentSystemMessage(captured.at(-1)!.context.messages)?.sections;

    assert.match(sections?.environment ?? "", /Platform: /);
    assert.doesNotMatch(sections!.environment!, /Runtime tools/);
}

for (const shared of [false, true]) {
    test(`Essentials changes only the environment in the same chat (shared cache: ${shared})`, async (t) => {
        const captured: CapturedCall[] = [];
        let probes = 0;
        let pillow: "available" | "missing" = "missing";
        const first = Promise.withResolvers<void>();
        const essentials = new EssentialsMonitor({
            hostProbe: async (): Promise<EssentialsSnapshot> => {
                probes++;
                await first.promise;

                return {
                    target: "host",
                    os: "linux",
                    arch: "x64",
                    shell: "bash",
                    measuredMs: 0,
                    items: [
                        { id: "python", status: "available", version: "3.11" },
                        { id: "pillow", status: pillow, scope: "base-python" },
                    ],
                };
            },
        });
        const { app, id } = await openEssentialsChat(essentials, shared, captured);

        t.after(() => app.close());
        assert.equal((await app.toolPolicies.allows(id, context))("bash"), true);

        const turn = async () => {
            await say(app, id, "Continue.");
            const { context: request, payload } = captured.at(-1)!;
            const sections = getCurrentSystemMessage(request.messages)?.sections;
            const groups = payload.input as { content: string }[];

            assert.ok(sections?.environment);

            return { sections, groups, key: payload.prompt_cache_key };
        };

        assert.doesNotMatch((await turn()).sections.environment!, /Runtime tools/);
        assert.equal(probes, 1);
        first.resolve();
        await essentials.warmHost();
        const without = await turn();
        const repeat = await turn();

        assert.deepEqual(repeat, without);
        assert.equal(probes, 1);
        assert.match(without.sections.environment!, /not in base Python: PIL[^\n]*\nToday:/);
        pillow = "available";
        essentials.invalidate("host");
        await essentials.warmHost();
        const withPillow = await turn();

        assert.equal(probes, 2);
        assert.equal(without.key, withPillow.key);
        assert.deepEqual(
            { ...without.sections, environment: "" },
            { ...withPillow.sections, environment: "" },
        );
        assert.match(withPillow.sections.environment!, /present: Python 3\.11, PIL[^\n]*\nToday:/);
        assert.doesNotMatch(withPillow.sections.environment!, /not in base Python/);

        if (shared) {
            assert.match(String(withPillow.key), /^nw3:/);
            assert.equal(withPillow.groups.length, 4);
            assert.deepEqual(withPillow.groups.slice(0, 3), without.groups.slice(0, 3));
            assert.match(withPillow.groups[3]!.content, /Runtime tools: host/);
            await assertCoordinatorWithoutShell(app, captured);
        } else {
            assert.equal(withPillow.groups.length, 1);
            assert.match(
                withPillow.groups[0]!.content,
                /Working directory:[^\n]*\nPlatform:[^\n]*\nRuntime tools:[^\n]*\nToday:/,
            );
        }
    });
}

async function httpReq(app: NadiApp, path: string, method: "GET" | "POST", body?: unknown) {
    const handler = createHandler({
        app,
        localOwner: true,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });

    return await new Promise<{ status: number; json: Record<string, unknown> }>(
        (resolve, reject) => {
            const srv = createServer(handler);

            srv.listen(0, "127.0.0.1", async () => {
                try {
                    const port = (srv.address() as { port: number }).port;
                    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
                        method,
                        headers: {
                            "X-Nadi": "1",
                            ...(body === undefined ? {} : { "content-type": "application/json" }),
                        },
                        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                    });

                    srv.close();
                    resolve({
                        status: res.status,
                        json: (await res.json()) as Record<string, unknown>,
                    });
                } catch (error) {
                    srv.close();
                    reject(error);
                }
            });
        },
    );
}

function initGitRepo(dir: string, agentsText: string, skillName?: string) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "AGENTS.md"), agentsText, "utf8");

    if (skillName !== undefined) {
        const skillDir = join(dir, ".agents", "skills", skillName);

        mkdirSync(skillDir, { recursive: true });
        writeFileSync(
            join(skillDir, "SKILL.md"),
            `---\nname: ${skillName}\ndescription: Repo skill ${skillName}\n---\n\nSteps.\n`,
            "utf8",
        );
    }

    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

test("real openai-responses adapter renders developer item, splits in place with additional_tools, handles delegation and guards", async () => {
    const wireBodies: Record<string, unknown>[] = [];

    const fakeFetch: typeof fetch = async (_url, init) => {
        wireBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);

        return new Response(
            `event: response.completed\ndata: ${JSON.stringify({
                type: "response.completed",
                response: {
                    id: "r1",
                    status: "completed",
                    output: [],
                    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
                },
            })}\n\n`,
            { status: 200, headers: { "content-type": "text/event-stream" } },
        );
    };

    const routeModel: Model<"openai-responses"> = {
        id: "codex/gpt-6.1-luna-282kcontext",
        name: "Luna",
        provider: "custom-route",
        api: "openai-responses",
        reasoning: true,
        input: ["text"],
        baseUrl: "http://127.0.0.1:0/v1",
        contextWindow: 282_000,
        maxTokens: 4096,
        compat: {
            supportsToolSearch: true,
            supportsAdditionalTools: true,
            supportsMidConvoSystemMessages: true,
            supportsStrictMode: true,
        },
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };

    const models = {
        streamSimple: (m: Model<Api>, c: TranscriptContext, o?: SimpleStreamOptions) =>
            streamOpenAIResponses(m as Model<"openai-responses">, c, o),
    };

    let live = true;
    const frozen = new Map([
        ["frozen-on", true],
        ["frozen-off", false],
    ]);

    installSharedPromptCache(models, (session) => frozen.get(session ?? "") ?? live);

    const sampleTool = {
        name: "read",
        description: "Read file",
        parameters: { type: "object", properties: {} } as never,
    };
    const makeCtx = (subagentName: string, extra?: string) =>
        normalizeContext({
            messages: [
                {
                    role: "system",
                    content: "",
                    sections: {
                        environment: "Working directory: /wt/a",
                        skills: "<skills>repo</skills>",
                        preamble: "You are Builder.",
                        guidelines: "Rules.",
                        project_context: '<file path="AGENTS.md">repo</file>',
                        workplace: "You work in /wt/a.",
                        instructions: `<instructions>\n${formatSubagentNameSentence(subagentName)} Work cleanly.\n</instructions>`,
                        ...(extra ? { custom_extra: extra } : {}),
                    },
                    toolsAdded: [sampleTool],
                    timestamp: 1,
                },
                { role: "system", content: "DELEGATION_BRIEF", timestamp: 2 },
                { role: "user", content: "hi", timestamp: 3 },
            ],
        });

    // 1. Native mid-convo Route model: additional_tools preserved, 4 developer messages split in place, delegation stays separate in developer role.
    await models
        .streamSimple(routeModel, makeCtx("scout-a"), {
            apiKey: "k",
            sessionId: "s-1",
            fetch: fakeFetch,
        })
        .result();
    const b0 = wireBodies[0]!;
    const in0 = b0.input as Record<string, unknown>[];

    assert.equal(in0[0]?.type, "additional_tools");
    assert.equal(in0[1]?.role, "developer");
    assert.equal(in0[2]?.role, "developer");
    assert.equal(in0[3]?.role, "developer");
    assert.equal(in0[4]?.role, "developer");
    assert.equal(in0[5]?.role, "developer");
    assert.equal(in0[5]?.content, "DELEGATION_BRIEF");
    assert.match(String(b0.prompt_cache_key), /^nw3:[0-9a-f]{60}$/);
    assert.equal(String(in0[3]?.content).includes("scout-a"), false);
    assert.equal(String(in0[4]?.content).split('You are the subagent "scout-a".').length - 1, 1);

    // 2. Second subagent of same profile: identical key and messages 1..3, own name once in tail.
    await models
        .streamSimple(routeModel, makeCtx("scout-b"), {
            apiKey: "k",
            sessionId: "s-2",
            fetch: fakeFetch,
        })
        .result();
    const in1 = wireBodies[1]!.input as Record<string, unknown>[];

    assert.equal(wireBodies[1]!.prompt_cache_key, b0.prompt_cache_key);
    assert.deepEqual(in1.slice(1, 4), in0.slice(1, 4));
    assert.equal(String(in1[4]?.content).split('You are the subagent "scout-b".').length - 1, 1);

    // 3. Collapsed model (supportsMidConvoSystemMessages: false): delegation folded ONCE into message 4, consumed system removed.
    const collapsedModel: Model<"openai-responses"> = {
        ...routeModel,
        compat: { supportsMidConvoSystemMessages: false, supportsDeveloperRole: true },
    };

    await models
        .streamSimple(collapsedModel, makeCtx("scout-a"), {
            apiKey: "k",
            sessionId: "s-3",
            fetch: fakeFetch,
        })
        .result();
    const in2 = wireBodies[2]!.input as Record<string, unknown>[];
    const devItems = in2.filter((item) => item.role === "developer");

    assert.equal(devItems.length, 4);
    assert.equal(String(devItems[3]?.content).split("DELEGATION_BRIEF").length - 1, 1);
    assert.equal(in2.filter((item) => item.role === "system").length, 0);

    // 4. Lone surrogate sanitization mismatch -> exact-join guard leaves developer item unsplit; system role never splits.
    await models
        .streamSimple(collapsedModel, makeCtx("scout-a", "bad\uD800surrogate"), {
            apiKey: "k",
            sessionId: "s-4",
            fetch: fakeFetch,
        })
        .result();
    assert.equal(
        (wireBodies[3]!.input as Record<string, unknown>[]).filter((i) => i.role === "developer")
            .length,
        1,
    );

    const sysModel: Model<"openai-responses"> = { ...collapsedModel, reasoning: false };

    await models
        .streamSimple(sysModel, makeCtx("scout-a"), {
            apiKey: "k",
            sessionId: "s-5",
            fetch: fakeFetch,
        })
        .result();
    assert.equal(
        (wireBodies[4]!.input as Record<string, unknown>[]).filter((i) => i.role === "system")
            .length,
        1,
    );

    const send = async (sessionId: string) => {
        const options = { apiKey: "k", sessionId, fetch: fakeFetch };

        await models.streamSimple(routeModel, makeCtx("scout-a"), options).result();

        return wireBodies.at(-1)!;
    };

    live = false;
    assert.deepEqual(await send("frozen-on"), b0);
    assert.equal((await send("live")).prompt_cache_key, "live");
    live = true;
    const off = await send("frozen-off");

    assert.equal(off.prompt_cache_key, "frozen-off");
    assert.notDeepEqual(off.input, in0);
    assert.deepEqual(await send("live"), b0);

    // 5. Key varies by model id, tool list, and preamble.
    const kBase = computeSharedPromptCacheKey("m1", [sampleTool], "You are A.");

    assert.notEqual(kBase, computeSharedPromptCacheKey("m2", [sampleTool], "You are A."));
    assert.notEqual(kBase, computeSharedPromptCacheKey("m1", [], "You are A."));
    assert.notEqual(kBase, computeSharedPromptCacheKey("m1", [sampleTool], "You are B."));
});

test("worktrees, different repos, fork fallback, restart resume, and owner-only settings switch", async (t) => {
    const repoA = join(root, "spc-repo-a");
    const wtA2 = join(root, "spc-wt-a2");
    const wtInner = join(repoA, ".worktrees", "wt-inner");
    const repoB = join(root, "spc-repo-b");

    initGitRepo(repoA, "# Repo A\nSENTINEL_REPO_A\n", "repo-skill");
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt-a2", wtA2], { cwd: repoA });
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt-inner", wtInner], { cwd: repoA });
    writeFileSync(join(wtInner, "AGENTS.md"), "# Worktree inner\nSENTINEL_WT_ONLY\n", "utf8");
    initGitRepo(repoB, "# Repo B\nSENTINEL_REPO_B\n");

    const agentsDir = join(home, ".agents", "agents");

    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
        join(agentsDir, "spc-builder.md"),
        "---\nname: Spc Builder\ndescription: Cache test bot\ntools: [read]\n---\n\nAlways verify.\n",
        "utf8",
    );

    const dataDir = join(root, "spc-e2e");
    const captured: CapturedCall[] = [];

    const open = async () => {
        const app = await NadiApp.open({
            dataDir,
            defaultCwd: repoA,
            supervised: false,
            log: () => {},
            configureModels: (models) => {
                models.registerNativeProvider(responsesProvider(captured) as never);
            },
            home,
            mainBot: false,
            computer: { docker: "false", lifecycleDir: join(root, "spc-life") },
        });

        app.config.defaultModel = {
            provider: "loopback-openai",
            modelId: "loopback-1",
            thinkingLevel: "off",
        };
        await app.bots.syncAgentFiles();

        return app;
    };

    let app = await open();
    const me = owner(app);

    // Owner-only guards on Settings API.
    const guest = { ...me, id: "g1", role: "guest" as const };
    const scopedOwner = { ...me, id: "so1", sessions: ["1"] };

    assert.throws(() => app.experimentalSettings(guest), { status: 403 });
    assert.throws(() => app.setSharedPromptCache(scopedOwner, true), { status: 403 });
    assert.deepEqual((await httpReq(app, "/api/settings/experimental", "GET")).json, {
        sharedPromptCache: true,
        autoApproveBotCreate: "standard",
    });
    // The owner turns both off; the stored off is what the rest of this test starts from.
    assert.equal(
        (
            await httpReq(app, "/api/settings", "POST", {
                sharedPromptCache: false,
                autoApproveBotCreate: "off",
            })
        ).status,
        200,
    );
    assert.deepEqual((await httpReq(app, "/api/settings/experimental", "GET")).json, {
        sharedPromptCache: false,
        autoApproveBotCreate: "off",
    });

    const bot = app.bots.list().find(({ bot: b }) => b.name === "Spc Builder")!;

    await app.commands.configure(bot.conversationId, me, {
        model: { provider: "loopback-openai", modelId: "loopback-1" },
        thinkingLevel: "off",
    });

    // Switch off: own ProviderDoc.sessionId, single developer message, absolute AGENTS.md path.
    const sOff = (await app.commands.createSession(me, { cwd: repoA, title: "off" })).id;

    await app.commands.configure(sOff, me, {
        model: { provider: "loopback-openai", modelId: "loopback-1" },
        thinkingLevel: "off",
    });
    await say(app, sOff, "hello off");
    const offDoc = await app.harness.snapshot(ProviderDoc, sOff, context);

    assert.equal(captured[0]!.payload.prompt_cache_key, offDoc?.sessionId);
    assert.equal((captured[0]!.payload.input as unknown[]).length, 1);

    // Switch on live via HTTP (no restart).
    assert.equal(
        (await httpReq(app, "/api/settings", "POST", { sharedPromptCache: true })).status,
        200,
    );

    const startBotChat = async (cwd: string, label: string): Promise<ConversationId> => {
        const created = await app.commands.createSession(me, { cwd, title: label });

        await app.commands.configure(created.id, me, {
            model: { provider: "loopback-openai", modelId: "loopback-1" },
            thinkingLevel: "off",
        });

        return created.id;
    };

    // Two worktrees of repo A: same nw3 key + identical messages 1..3; relative AGENTS.md path.
    const cWt1 = await startBotChat(repoA, "wt1");
    const cWt2 = await startBotChat(wtA2, "wt2");

    await say(app, cWt1, "hi wt1");
    await say(app, cWt2, "hi wt2");

    const callWt1 = captured[1]!;
    const callWt2 = captured[2]!;
    const inWt1 = callWt1.payload.input as { role: string; content: string }[];
    const inWt2 = callWt2.payload.input as { role: string; content: string }[];

    assert.match(String(callWt1.payload.prompt_cache_key), /^nw3:[0-9a-f]{60}$/);
    assert.equal(callWt2.payload.prompt_cache_key, callWt1.payload.prompt_cache_key);
    assert.equal(inWt1.length, 4);
    assert.deepEqual(inWt2.slice(0, 3), inWt1.slice(0, 3));
    assert.notEqual(inWt2[3]!.content, inWt1[3]!.content);
    assert.ok(inWt1[2]!.content.includes('<file path="AGENTS.md">'));

    // Worktree inside the checkout loads its own AGENTS.md sentinel, not parent's.
    const cWtInner = await startBotChat(wtInner, "wt-inner");

    await say(app, cWtInner, "check own agents");
    const inWtInner = captured[3]!.payload.input as { role: string; content: string }[];

    assert.ok(inWtInner[2]!.content.includes("SENTINEL_WT_ONLY"));
    assert.equal(inWtInner[2]!.content.includes("SENTINEL_REPO_A"), false);

    // Different repository (repo B): same nw3 key and identical message 1 (Profile).
    const cRepoB = await startBotChat(repoB, "repoB");

    await say(app, cRepoB, "hi repo B");
    const inRepoB = captured[4]!.payload.input as { role: string; content: string }[];

    assert.equal(captured[4]!.payload.prompt_cache_key, callWt1.payload.prompt_cache_key);
    assert.equal(inRepoB[0]!.content, inWt1[0]!.content);

    // Fork of cWt1 shares the same nw3 key without mutating ProviderDoc.
    const wt1Entries = await (await app.conversation(cWt1)).entries({}, 20, undefined, context);
    const wt1Reply = wt1Entries.items.find((entry) => entry.kind === "pi.assistant")!;
    const forkWt1 = (await app.commands.fork(cWt1, me, { entryId: Number(wt1Reply.id) })).id;

    await say(app, forkWt1, "turn in fork");
    assert.equal(captured[5]!.payload.prompt_cache_key, callWt1.payload.prompt_cache_key);

    // Resume after server restart: identical leading developer messages and ProviderDoc untouched.
    const docBefore = await app.harness.snapshot(ProviderDoc, cWt1, context);

    await app.close();
    app = await open();
    t.after(() => app.close());

    await say(app, cWt1, "turn 2 after restart");
    const callAfterRestart = captured[6]!;
    const inAfter = callAfterRestart.payload.input as { role: string; content: string }[];

    assert.equal(callAfterRestart.payload.prompt_cache_key, callWt1.payload.prompt_cache_key);
    assert.deepEqual(inAfter.slice(0, 4), inWt1.slice(0, 4));
    assert.equal(
        (await app.harness.snapshot(ProviderDoc, cWt1, context))?.sessionId,
        docBefore?.sessionId,
    );
});

test("API matrix: openai-completions key only when present, google order only, anthropic/claude-cli/no-guidelines, and per-chat key without preamble", async () => {
    const seen: { ctx: TranscriptContext; payload: Record<string, unknown> }[] = [];
    const baseModels = {
        streamSimple: (
            model: Model<Api>,
            ctx: TranscriptContext,
            options?: SimpleStreamOptions,
        ) => {
            const stream = createAssistantMessageEventStream();

            void (async () => {
                const raw: Record<string, unknown> = {
                    model: model.id,
                    ...(model.api === "openai-completions" && options?.sessionId !== "no-key"
                        ? { prompt_cache_key: options?.sessionId ?? "k" }
                        : model.api === "openai-responses"
                          ? { prompt_cache_key: options?.sessionId ?? "k" }
                          : {}),
                };
                const out = (await options?.onPayload?.(raw, model)) ?? raw;

                seen.push({ ctx, payload: out as Record<string, unknown> });
                const msg = fauxAssistantMessage([fauxText("ok")]);

                stream.push({ type: "done", reason: "stop", message: msg });
                stream.end(msg);
            })();

            return stream;
        },
    };

    installSharedPromptCache(baseModels, () => true);

    const ctxFull = normalizeContext({
        messages: [
            {
                role: "system",
                content: "",
                sections: { environment: "env", preamble: "id", guidelines: "g" },
                timestamp: 1,
            },
        ],
    });
    const ctxNoPreamble = normalizeContext({
        messages: [
            {
                role: "system",
                content: "",
                sections: { environment: "env", guidelines: "g" },
                timestamp: 1,
            },
        ],
    });
    const ctxEval = (text: string) =>
        normalizeContext({
            messages: [
                { role: "system", content: "", sections: { "eval-context": text }, timestamp: 1 },
            ],
        });
    const mk = (api: Api, provider = "p"): Model<Api> => ({
        id: "m",
        name: "m",
        provider,
        api,
        reasoning: false,
        input: ["text"],
        baseUrl: "http://127.0.0.1:0",
        contextWindow: 1000,
        maxTokens: 100,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });

    await baseModels.streamSimple(mk("openai-completions"), ctxFull, { sessionId: "own" }).result();
    await baseModels
        .streamSimple(mk("openai-completions"), ctxFull, { sessionId: "no-key" })
        .result();
    await baseModels
        .streamSimple(mk("google-generative-ai"), ctxFull, { sessionId: "own" })
        .result();
    await baseModels.streamSimple(mk("anthropic-messages"), ctxFull, { sessionId: "own" }).result();
    assert.equal(CLAUDE_CLI_PROVIDER, "claude-code");
    assert.equal(
        isSharedPromptCacheEligible({
            enabled: true,
            provider: CLAUDE_CLI_PROVIDER,
            hasGuidelines: true,
        }),
        false,
    );
    await baseModels
        .streamSimple(mk("openai-responses", CLAUDE_CLI_PROVIDER), ctxFull, { sessionId: "own" })
        .result();
    await baseModels
        .streamSimple(mk("openai-responses"), ctxNoPreamble, { sessionId: "fork-id" })
        .result();

    // completions with key -> ordered + nw3 key; completions without key -> ordered + no key added.
    assert.deepEqual(Object.keys((seen[0]!.ctx.messages[0] as { sections: object }).sections), [
        "preamble",
        "guidelines",
        "environment",
    ]);
    assert.match(String(seen[0]!.payload.prompt_cache_key), /^nw3:[0-9a-f]{60}$/);
    assert.equal(seen[1]!.payload.prompt_cache_key, undefined);
    // google -> ordered only, no key.
    assert.deepEqual(Object.keys((seen[2]!.ctx.messages[0] as { sections: object }).sections), [
        "preamble",
        "guidelines",
        "environment",
    ]);
    assert.equal(seen[2]!.payload.prompt_cache_key, undefined);
    // anthropic-messages -> ordered (no key); claude-cli -> untouched order.
    assert.deepEqual(Object.keys((seen[3]!.ctx.messages[0] as { sections: object }).sections), [
        "preamble",
        "guidelines",
        "environment",
    ]);
    assert.equal(seen[3]!.payload.prompt_cache_key, undefined);
    assert.deepEqual(Object.keys((seen[4]!.ctx.messages[0] as { sections: object }).sections), [
        "environment",
        "preamble",
        "guidelines",
    ]);
    // no preamble -> per-chat key stays untouched.
    assert.equal(seen[5]!.payload.prompt_cache_key, "fork-id");

    // Docker eval trials with the same system prompt share a key; another version gets its own.
    for (const [text, sessionId] of [
        ["v1", "trial-1"],
        ["v1", "trial-2"],
        ["v2", "trial-3"],
    ] as const) {
        await baseModels
            .streamSimple(mk("openai-responses"), ctxEval(text), { sessionId })
            .result();
    }

    const [first, second, other] = seen.slice(6).map(({ payload }) => payload.prompt_cache_key);

    assert.match(String(first), /^nw3:/);
    assert.equal(second, first);
    assert.notEqual(other, first);
});

test("anthropic-messages orders sections, puts a cache mark after message 2, moves Claude Code identity mark at 4-mark cap, and leaves no-system untouched", async () => {
    const wireBodies: Record<string, unknown>[] = [];

    const fakeFetch: typeof fetch = async (_url, init) => {
        wireBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);

        return new Response(
            [
                `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", content: [], model: "claude-sonnet-4-5", stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } })}`,
                `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}`,
                `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
            ].join("\n\n") + "\n\n",
            { status: 200, headers: { "content-type": "text/event-stream" } },
        );
    };

    const claudeModel: Model<"anthropic-messages"> = {
        id: "claude-sonnet-4-5",
        name: "Claude Sonnet",
        provider: "anthropic",
        api: "anthropic-messages",
        reasoning: false,
        input: ["text"],
        baseUrl: "http://127.0.0.1:0",
        contextWindow: 200_000,
        maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };

    let enabled = true;
    const models = {
        streamSimple: (m: Model<Api>, c: TranscriptContext, o?: SimpleStreamOptions) =>
            streamAnthropicMessages(m as Model<"anthropic-messages">, c, o),
    };

    installSharedPromptCache(models, () => enabled);

    const tool = {
        name: "read",
        description: "Read",
        parameters: { type: "object", properties: {} } as never,
    };
    const ctx = normalizeContext({
        messages: [
            {
                role: "system",
                content: "",
                sections: {
                    environment: "Working directory: /wt/a",
                    skills: "<skills>S</skills>",
                    preamble: "You are Builder.",
                    guidelines: "Rules.",
                    project_context: '<file path="AGENTS.md">P</file>',
                },
                toolsAdded: [tool],
                timestamp: 1,
            },
            { role: "user", content: "hi", timestamp: 2 },
        ],
    });
    const countMarks = (body: Record<string, unknown>) =>
        JSON.stringify(body).split('"cache_control"').length - 1;

    // 1. Standard API key: splits system after message 2 (Profile + Skills) with cache_control; <= 4 marks.
    await models
        .streamSimple(claudeModel, ctx, { apiKey: "sk-ant-api03-test", fetch: fakeFetch })
        .result();
    const sysApi = wireBodies[0]!.system as Record<string, unknown>[];

    assert.equal(sysApi.length, 2);
    assert.equal(sysApi[0]?.text, "You are Builder.\n\nRules.\n\n<skills>S</skills>");
    assert.ok(sysApi[0]?.cache_control !== undefined);
    assert.equal(sysApi[1]?.text, '<file path="AGENTS.md">P</file>\n\nWorking directory: /wt/a');
    assert.ok(countMarks(wireBodies[0]!) <= 4);

    // 2. OAuth Claude Code token (already 4 marks): moves mark from identity block to message 2; still 4 marks, never 5.
    await models
        .streamSimple(claudeModel, ctx, { apiKey: "sk-ant-oat01-test", fetch: fakeFetch })
        .result();
    const sysOauth = wireBodies[1]!.system as Record<string, unknown>[];

    assert.equal(sysOauth.length, 3);
    assert.ok(String(sysOauth[0]?.text).startsWith("You are Claude Code"));
    assert.equal(sysOauth[0]?.cache_control, undefined);
    assert.equal(sysOauth[1]?.text, "You are Builder.\n\nRules.\n\n<skills>S</skills>");
    assert.ok(sysOauth[1]?.cache_control !== undefined);
    assert.equal(countMarks(wireBodies[1]!), 4);

    // 3. Body without `system` stays untouched; switch off keeps single unsplit system block.
    await models
        .streamSimple(claudeModel, ctx, {
            apiKey: "sk-ant-api03-test",
            fetch: fakeFetch,
            onPayload: (p) => {
                const { system: _s, ...rest } = p as Record<string, unknown>;

                return rest;
            },
        })
        .result();
    assert.equal(wireBodies[2]!.system, undefined);

    enabled = false;
    await models
        .streamSimple(claudeModel, ctx, { apiKey: "sk-ant-api03-test", fetch: fakeFetch })
        .result();
    assert.equal((wireBodies[3]!.system as unknown[]).length, 1);
});
