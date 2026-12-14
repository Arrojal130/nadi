import {
    type App,
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { createServer } from "node:http";
import { createHandler } from "../../../../src/server/http.ts";
import { supportsFast } from "../../../../src/server/models/providers/request-speed.ts";
import { explicitModelMissing } from "../../../../src/server/models/providers/provider-errors.ts";
import type { Provider } from "@earendil-works/pi-ai";
import type { ModelRefreshResult } from "../../../../src/server/models/providers/model-refresh.ts";

let app: App;
const configPath = join(root, "agent", "models.json");
const authPath = join(root, "agent", "auth.json");

before(async () => {
    app = await openApp(scriptedModel());
});
after(async () => {
    await app?.close();
    cleanUp();
});

function config(id: string) {
    writeFileSync(
        configPath,
        JSON.stringify({
            providers: {
                local: {
                    baseUrl: "http://127.0.0.1:1/v1",
                    api: "anthropic-messages",
                    models: [{ id }],
                },
            },
        }),
    );
}

test("refresh reloads model edits and sign-ins, but keeps working models on invalid configuration", async () => {
    config("first");
    writeFileSync(authPath, JSON.stringify({ local: { type: "api_key", key: "test-only" } }));
    assert.equal((await app.providers.modelRefresh.refresh()).added, 1);
    assert.ok(app.models.getAvailableSnapshot().some((model) => model.id === "first"));
    config("second");
    const changed = await app.providers.modelRefresh.refresh();

    assert.equal(changed.added, 1);
    assert.equal(changed.removed, 1);
    writeFileSync(configPath, "{ invalid");
    assert.equal((await app.providers.modelRefresh.refresh()).errors[0]?.provider, "models.json");
    assert.ok(app.models.getModel("local", "second"));
    config("second");
    writeFileSync(authPath, "{}");
    assert.equal((await app.providers.modelRefresh.refresh()).removed, 1);
    rmSync(configPath);
});

test("refresh isolates failed and slow providers without blocking sessions", async () => {
    const { ModelRefresh } =
        await import("../../../../src/server/models/providers/model-refresh.ts");
    const base = app.models.getProvider("faux")!;
    const providers = ["healthy", "broken", "slow"].map((id) => {
        const provider: Provider = {
            ...base,
            id,
            name: id,
            getModels: () => [{ ...base.getModels()[0]!, provider: id, id: "old" }],
            refreshModels: async (context) => {
                if (!context.allowNetwork) {
                    return;
                }

                if (id === "broken") {
                    throw new Error("secret API key");
                }

                if (id === "slow") {
                    await new Promise(() => {});
                }

                await context.publish({
                    update: () => {
                        provider.getModels = () => [
                            { ...base.getModels()[0]!, provider: id, id: "new" },
                        ];
                    },
                });
            },
        };

        app.models.registerNativeProvider(provider);

        return provider;
    });

    await until(async () => {
        await app.models.getAvailable();

        return providers.every(({ id }) => app.models.getModel(id, "old") !== undefined);
    }, "provider registration");
    const session = await newSession(app);
    const refresh = new ModelRefresh(app, 400);
    const pending = refresh.refresh();

    assert.equal(refresh.refresh(), pending);
    await until(() => app.models.getModel("healthy", "new") !== undefined, "healthy models");
    await say(app, session, "Still working");
    const result = await pending;

    assert.deepEqual(result.errors.map(({ provider }) => provider).sort(), ["broken", "slow"]);
    assert.doesNotMatch(JSON.stringify(result), /secret API key/);
    assert.ok(app.models.getModel("broken", "old"));
    assert.ok(app.models.getModel("slow", "old"));
    assert.deepEqual((await app.agentState(session))?.model, {
        provider: "faux",
        modelId: "faux-1",
    });

    for (const { id } of providers) {
        app.models.unregisterProvider(id);
    }
});

const CHAT_HINTS = {
    contextWindow: 1,
    multimodal: true,
    reasoning_efforts: ["none", "low", "high", "xhigh", "max"],
};
const decisions = ["/v1/decisions"];
const IMAGE_ROWS = [
    { id: "alias", endpoints: decisions, multimodal: true },
    { id: "known/gpt-6-luna-decisions", endpoints: decisions, multimodal: false },
    { id: "missing/gpt-6-luna-decisions", endpoints: decisions },
    { id: "bad/gpt-6-luna-decisions", endpoints: decisions, multimodal: "false" },
    { id: "unknown", endpoints: decisions },
    ...["codex/gpt-image-2", "gpt-image-2"].map((id) => ({
        id,
        endpoints: ["/v1/images/generations", "/v1/images/edits"],
    })),
    { id: "vendor/dual", architecture: { output_modalities: ["text", "image"] } },
    { id: "dall-e-3" },
];

async function fakeCatalog(t: TestContext) {
    const firstReply = Promise.withResolvers<void>();
    const releaseLate = Promise.withResolvers<void>();
    const state = {
        mode: "startup",
        gets: 0,
        redirected: 0,
        chats: 0,
        originalAuth: false,
        changedAuth: false,
    };
    const listed = ["original", "new/model"];
    const fake = createServer(async (req, res) => {
        const json = (data: unknown, status = 200) =>
            res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));

        if (req.url === "/redirected") {
            state.redirected++;

            return json({ data: [] });
        }

        if (req.url === "/v1/chat/completions") {
            state.chats++;
            listed.splice(0, 1);

            return json({ error: { message: "Model 'original' not found" } }, 404);
        }

        if (req.url === "/other/v1/models") {
            state.changedAuth = req.headers.authorization === "Basic test-next";

            return json({ data: [] });
        }

        if (req.url !== "/v1/models") {
            return res.writeHead(404).end();
        }

        state.gets++;
        state.originalAuth = req.headers.authorization === "Bearer test-original";

        if (state.mode === "startup") {
            await firstReply.promise;
        } else if (state.mode === "redirect") {
            return res.writeHead(302, { location: "/redirected" }).end();
        } else if (state.mode === "late") {
            await releaseLate.promise;

            return json({ data: [{ id: "late-model" }] });
        } else if (state.mode === "broken") {
            return json({ detail: "test-original" }, 503);
        } else if (state.mode === "invalid") {
            return json({ data: [{ id: { authorization: "test-original" } }] });
        }

        const rows = listed.map((id) => ({ id, ...CHAT_HINTS }));

        return json({ data: state.mode === "images" ? [...rows, ...IMAGE_ROWS] : rows });
    });

    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    t.after(() => {
        firstReply.resolve();
        releaseLate.resolve();
        fake.closeAllConnections();
        fake.close();
        rmSync(configPath, { force: true });
    });
    const base = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
    const writeConfig = (changed = false, extra: string[] = []) =>
        writeFileSync(
            configPath,
            JSON.stringify({
                providers: {
                    catalog: {
                        baseUrl: `${base}${changed ? "/other" : ""}/v1`,
                        api: "openai-completions",
                        apiKey: changed ? "test-unused" : "test-original",
                        ...(changed ? { headers: { Authorization: "Basic test-next" } } : {}),
                        models: [
                            { id: "original", name: "Configured model", contextWindow: 8192 },
                            ...extra.map((id) => ({ id })),
                        ],
                    },
                },
            }),
        );

    return { writeConfig, firstReply, releaseLate, state };
}

async function refreshEndpoint(app: App, t: TestContext) {
    const api = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    t.after(() => {
        api.closeAllConnections();
        api.close();
    });
    const url = `http://127.0.0.1:${(api.address() as { port: number }).port}/api/models/refresh`;

    return (token: string, csrf = true) =>
        fetch(url, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, ...(csrf ? { "X-Pocket": "1" } : {}) },
        });
}

async function expectEndpointFailures(
    state: Awaited<ReturnType<typeof fakeCatalog>>["state"],
    post: () => Promise<ModelRefreshResult>,
    ids: () => Promise<string[]>,
) {
    for (const failure of ["redirect", "broken", "invalid"]) {
        state.mode = failure;
        const result = await post();

        assert.equal(state.redirected, 0);
        assert.ok(result.errors.some(({ provider }) => provider === "catalog"));
        assert.equal(result.discovery?.catalog?.state, "failed");
        assert.equal(
            result.discovery?.catalog?.reason,
            failure === "invalid" ? "invalid catalog" : "endpoint unavailable",
        );
        assert.doesNotMatch(
            JSON.stringify(result.discovery),
            /127\.0\.0\.1|test-original|Authorization/i,
        );
        assert.deepEqual(await ids(), ["new/model"]);
    }
}

function expectFreshDiscovery(refreshed: ModelRefreshResult, app: App) {
    assert.deepEqual(refreshed.errors, []);
    assert.equal(refreshed.discovery?.catalog?.state, "fresh");
    assert.equal(refreshed.discovery?.catalog?.models, 2);
    assert.ok(refreshed.discovery?.catalog?.checkedAt);
    assert.deepEqual(refreshed.discovery?.faux, {
        state: "skipped",
        reason: "uses native refresh",
    });
    assert.equal(
        app.providers.list(false).find(({ id }) => id === "catalog")?.discovery,
        undefined,
    );
}

test("owner endpoint catalogs replace membership, retain last good, and never follow redirects", async (t) => {
    const { writeConfig, firstReply, releaseLate, state } = await fakeCatalog(t);

    writeConfig();
    const running = await openApp(scriptedModel(), join(root, "catalog-data"));

    t.after(() => running.close());
    const picker = async () =>
        (await running.modelList()).filter(({ provider }) => provider === "catalog");
    const ids = async () => (await picker()).map(({ id }) => id);

    await until(() => state.gets === 1, "startup catalog request");
    assert.deepEqual(await ids(), ["original"]);
    let nativePasses = 0;
    const faux = running.models.getRegisteredNativeProvider("faux")!;

    faux.refreshModels = async ({ allowNetwork }) => {
        nativePasses += Number(allowNetwork);
    };

    const queued = running.providers.modelRefresh.refresh();

    assert.equal(running.providers.modelRefresh.refresh(), queued);
    firstReply.resolve();
    expectFreshDiscovery(await queued, running);
    assert.equal(nativePasses, 1);
    assert.equal(state.gets, 2);
    assert.equal((await ids()).length, 2);
    assert.ok(state.originalAuth);
    assert.equal((await picker()).find(({ id }) => id === "original")?.name, "Configured model");
    const discovered = (await picker()).find(({ id }) => id === "new/model");

    assert.equal(discovered?.contextWindow, 8192);
    assert.equal(discovered?.reasoning, true);
    assert.deepEqual(discovered.levels, ["off", "low", "high", "xhigh", "max"]);
    assert.deepEqual((await picker()).find(({ id }) => id === "original")?.levels, ["off"]);

    const session = await newSession(running);
    const model = { provider: "catalog", modelId: "original" };

    await running.commands.configure(session, owner(running), { model });
    writeFileSync(authPath, JSON.stringify({ fixture: { type: "api_key", key: "test-renewed" } }));
    await say(running, session, "do not replay this message");
    await until(async () => (await ids()).join() === "new/model", "model miss refresh");
    assert.equal(state.gets, 3);
    assert.equal(state.chats, 1);
    assert.equal(explicitModelMissing("404 Not Found"), false);
    assert.deepEqual((await running.agentState(session))?.model, model);

    const request = await refreshEndpoint(running, t);

    const post = async () => {
        const response = await request(running.config.ownerToken);

        assert.equal(response.status, 200);

        return response.json() as Promise<ModelRefreshResult>;
    };

    await expectEndpointFailures(state, post, ids);

    state.mode = "late";
    const before = state.gets;
    const pending = post();

    await until(() => state.gets === before + 1, "old binding request");
    writeConfig(true);
    releaseLate.resolve();
    assert.ok((await pending).errors.some(({ provider }) => provider === "catalog"));
    assert.equal(running.models.getModel("catalog", "late-model"), undefined);
    assert.deepEqual((await post()).errors, []);
    assert.ok(state.changedAuth);
    assert.deepEqual(await ids(), []);

    rmSync(configPath);
    assert.deepEqual((await post()).errors, []);
    assert.equal(running.models.getProvider("catalog"), undefined);

    t.mock.property(process, "env", { ...process.env });
    writeConfig(false, ["vendor/gpt-image-2"]);
    const gets = state.gets;

    for (const name of ["NOID_STATIC_MODEL_CATALOGS", "NADI_STATIC_MODEL_CATALOGS"]) {
        process.env[name] = "";
        assert.equal((await post()).discovery?.catalog?.reason, "static catalogs enabled", name);
        assert.equal(state.gets, gets, "a present switch, even empty, skips endpoint requests");
        assert.ok(running.models.getModelOfType("image", "catalog", "vendor/gpt-image-2"));
        assert.equal(running.models.getModel("catalog", "vendor/gpt-image-2"), undefined);
        delete process.env[name];
    }
});

test("automatic endpoint discovery rejects auth changed in flight and recovers on the next pass", async (t) => {
    const { writeConfig, firstReply, state } = await fakeCatalog(t);

    writeConfig();
    const running = await openApp(scriptedModel(), join(root, "rotated-auth-catalog"));

    t.after(() => running.close());
    const refresh = running.providers.modelRefresh;
    const status = () => running.providers.list(true).find(({ id }) => id === "catalog")?.discovery;

    await until(() => state.gets === 1, "startup catalog request");
    writeFileSync(authPath, "{}");
    firstReply.resolve();
    await until(() => status()?.reason === "interrupted", "auth rotation interrupted discovery");
    assert.equal(running.models.getModel("catalog", "new/model"), undefined);

    refresh.refreshEndpoints();
    await until(() => status()?.state === "fresh", "catalog recovered without a local reload");
    assert.ok(running.models.getModel("catalog", "new/model"));
});

test("disk catalog is usable after restart and during a held local refresh", async (t) => {
    const { writeConfig, firstReply, state } = await fakeCatalog(t);
    const dataDir = join(root, "restored-catalog");

    writeConfig();
    state.mode = "images";
    let running = await openApp(scriptedModel(), dataDir);

    t.after(() => running.close());
    const initialProvider = running.models.getProvider("catalog");
    const model = { provider: "catalog", modelId: "new/model" };

    await until(
        () => running.models.getAvailableSnapshot().some(({ id }) => id === model.modelId),
        "discovered choice",
    );
    assert.equal(running.models.getProvider("catalog"), initialProvider);
    const saved = JSON.parse(readFileSync(join(dataDir, "endpoint-catalogs.json"), "utf8"));

    assert.deepEqual(
        saved.map(({ provider, ids }: { provider: string; ids: string[] }) => ({ provider, ids })),
        [{ provider: "catalog", ids: ["original", "new/model", "vendor/dual"] }],
    );
    assert.match(saved[0]?.binding ?? "", /^[0-9a-f]{64}$/);
    const imageFlags = () =>
        running.models
            .getModelsOfType("classifier", "catalog")
            .map((model) => model.input.includes("image"));

    assert.deepEqual(imageFlags(), [true, false, true, true, false]);
    const imageIds = () => running.models.getModelsOfType("image", "catalog").map(({ id }) => id);
    const generated = ["codex/gpt-image-2", "gpt-image-2", "vendor/dual", "dall-e-3"];

    assert.deepEqual(imageIds(), generated);
    assert.ok(running.models.getModel("catalog", "vendor/dual"));
    assert.equal(running.models.getModel("catalog", "codex/gpt-image-2"), undefined);
    assert.deepEqual(running.models.getModel("catalog", "new/model")?.input, ["text", "image"]);
    const session = await newSession(running);

    await running.commands.configure(session, owner(running), { model });
    await running.close();
    state.mode = "startup";
    running = await openApp(scriptedModel(), dataDir);
    await until(() => state.gets === 2, "restart catalog request");
    assert.equal(running.models.getModel("catalog", "new/model")?.contextWindow, 8192);
    assert.deepEqual(running.models.getModel("catalog", "new/model")?.input, ["text", "image"]);
    assert.deepEqual(running.models.getModel("catalog", "original")?.input, ["text"]);
    assert.deepEqual(imageIds(), generated, "restored without waiting for the endpoint");
    assert.deepEqual(imageFlags(), [true, false, true, true, false]);
    const listed = () => running.providers.list(true).find(({ id }) => id === "catalog")?.discovery;

    assert.deepEqual(listed(), { state: "cached", reason: "cached catalog", models: 3 });
    process.env.PI_OFFLINE = "1";

    try {
        assert.deepEqual(listed(), { state: "cached", reason: "offline", models: 3 });
    } finally {
        delete process.env.PI_OFFLINE;
    }

    const gate = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();

    t.after(() => gate.resolve());

    running.models.getRegisteredNativeProvider("faux")!.refreshModels = async ({
        allowNetwork,
    }) => {
        if (!allowNetwork) {
            held.resolve();
            await gate.promise;
        }
    };

    const manual = running.providers.modelRefresh.refresh();

    firstReply.resolve();
    await held.promise;
    assert.ok(running.models.getModel("catalog", "new/model"));
    const before = state.chats;

    await say(running, session, "Use the discovered model while the manual reload is held");
    assert.ok(state.chats > before);
    gate.resolve();
    assert.deepEqual((await manual).errors, []);

    // Older caches only had chat IDs and input hints. Restore them without a network response.
    const { generationIds: _, ...legacy } = saved[0];

    writeFileSync(join(dataDir, "endpoint-catalogs.json"), JSON.stringify([legacy]));
    await running.close();
    state.mode = "broken";
    running = await openApp(scriptedModel(), dataDir);
    assert.deepEqual(running.models.getModel("catalog", "new/model")?.input, ["text", "image"]);
});

test("the refresh endpoint requires an owner and the CSRF header", async (t) => {
    const post = await refreshEndpoint(app, t);
    const guest = app.config.addUser("Guest", "guest");

    assert.equal((await post(guest.token)).status, 403);
    assert.equal((await post(app.config.ownerToken, false)).status, 403);
    assert.equal((await post(app.config.ownerToken)).status, 200);
});

async function metadataEndpoint(t: TestContext) {
    const alias = "codex/new-sol-412kcontext";
    const rates = { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 };
    const cost = { ...rates, tiers: [{ ...rates, inputTokensAbove: 256_000 }] };
    const responses = {
        api_modes: ["chat_completions", "responses"],
        reasoning_realm: "codex_subscription",
        reasoning_efforts: ["none", "high"],
        tool_capable: true,
        multimodal: true,
        cost,
        baseUrl: "http://127.0.0.1:1/v1",
        headers: { authorization: "Bearer ignored-catalog-value" },
        compat: { supportsMaxOutputTokens: false },
    };
    const rows = [
        { id: "sonnet", ...responses, max_context: 999 },
        { id: "codex/new-sol", ...responses, max_context: 872_000 },
        { id: "codex/other", ...responses, reasoning_realm: "openai_api" },
        { id: alias, ...responses, context_length: 412_000, max_output_tokens: 500_000 },
        {
            id: "bad-hints",
            api_modes: ["responses", 1],
            max_context: "60000",
            context_length: 32_000,
            max_output_tokens: -1,
            reasoning_efforts: {},
            multimodal: "yes",
            cost: { ...rates, input: -2 },
        },
        { id: "voice", capabilities: { api: "realtime" } },
    ];
    const calls: { path?: string; auth?: string; model: string; tier?: string }[] = [];
    const fake = createServer(async (req, res) => {
        res.setHeader("connection", "close");

        if (req.url === "/v1/models") {
            return res.writeHead(200).end(JSON.stringify({ data: rows }));
        }

        const chunks = [];

        for await (const chunk of req) {
            chunks.push(chunk);
        }

        const body = JSON.parse(Buffer.concat(chunks).toString());

        calls.push({
            path: req.url,
            auth: req.headers.authorization,
            model: body.model,
            tier: body.service_tier,
        });

        return res.writeHead(422).end("{}");
    });

    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    t.after(() => fake.close());
    const baseUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}/v1`;

    return { alias, cost, calls, fake, chatOnly: configureMetadata(baseUrl) };
}

function configureMetadata(baseUrl: string) {
    const sonnet = {
        id: "sonnet",
        contextWindow: 128_000,
        compat: { maxTokensField: "max_tokens" },
    };
    const codex = {
        id: "codex/seed",
        api: "openai-responses",
        contextWindow: 872_000,
        compat: { supportsStrictMode: false },
    };
    const configure = (models: unknown[]) =>
        writeFileSync(
            configPath,
            JSON.stringify({
                providers: {
                    metadata: { baseUrl, api: "openai-completions", apiKey: "test-local", models },
                },
            }),
        );

    configure([sonnet, codex]);

    return () => configure([sonnet]);
}

test("catalog chat metadata selects the matching SDK API and survives an offline restart", async (t) => {
    const { alias, cost, calls, fake, chatOnly } = await metadataEndpoint(t);
    const dataDir = join(root, "chat-metadata");
    let running = await openApp(scriptedModel(), dataDir);

    t.after(() => running.close());
    const get = (id: string) => running.models.getModel("metadata", id);

    await until(() => get(alias) !== undefined, "new catalog alias");
    assert.equal(get("sonnet")?.api, "openai-completions");
    assert.equal(get("sonnet")?.contextWindow, 128_000);
    assert.equal(get("codex/new-sol")?.contextWindow, 872_000);
    assert.equal(supportsFast(get("codex/new-sol")), true);
    assert.equal(supportsFast(get("codex/other")), false);
    const model = get(alias);

    assert.equal(model?.api, "openai-responses");
    assert.equal(model.contextWindow, 412_000);
    assert.equal(model.maxTokens, 412_000);
    assert.deepEqual(model.input, ["text", "image"]);
    assert.deepEqual(model.cost, cost);
    assert.equal(model.reasoning, true);
    assert.equal(model.thinkingLevelMap?.high, "high");
    assert.equal(model.thinkingLevelMap?.low, null);
    assert.partialDeepStrictEqual(model.compat, {
        supportsStrictMode: false,
        supportsAdditionalTools: true,
    });
    assert.ok(!Object.hasOwn(model.compat ?? {}, "supportsMaxOutputTokens"));
    assert.equal(get("bad-hints")?.api, "openai-completions");
    assert.equal(get("bad-hints")?.contextWindow, 32_000);
    assert.equal(get("voice"), undefined);

    const session = await newSession(running);

    await running.commands.configure(session, owner(running), {
        model: { provider: "metadata", modelId: alias },
        speed: "fast",
    });
    await say(running, session, "Use the discovered Responses model");
    assert.deepEqual(calls, [
        { path: "/v1/responses", auth: "Bearer test-local", model: alias, tier: "priority" },
    ]);
    const saved = readFileSync(join(dataDir, "endpoint-catalogs.json"), "utf8");

    assert.doesNotMatch(saved, /ignored-catalog-value|test-local|127\.0\.0\.1/);

    await running.close();
    chatOnly();
    fake.close();
    running = await openApp(scriptedModel(), dataDir);
    const restored = get(alias);

    assert.equal(restored?.api, "openai-responses");
    assert.equal(supportsFast(restored), true);
    assert.equal(restored.contextWindow, 412_000);
    assert.equal(restored.maxTokens, 412_000);
    assert.deepEqual(restored.cost, cost);
    assert.equal(restored.thinkingLevelMap?.high, "high");
    assert.ok(!Object.hasOwn(restored.compat ?? {}, "maxTokensField"));
});
