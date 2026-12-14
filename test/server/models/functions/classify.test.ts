import { withoutClassify } from "../../../../src/server/extension-runtime/reload.ts";
import { cleanUp, openApp, owner, root, scriptedModel, type App } from "../../../helpers.ts";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ClassifierQuestion } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";

const SPEC = "route/openai/gpt-6-luna";
const SPEC_B = "route/openai/gpt-6-luna-b";
const ask = (app: App, names = ["a"], conversationId?: ConversationId) =>
    app.classifier.classify(
        {
            purpose: "test",
            state: { text: names.join() },
            questions: Object.fromEntries(
                names.map((name) => [
                    name,
                    { type: "bool", instructions: name, criteria: { true: "yes", false: "no" } },
                ]),
            ) as Record<string, ClassifierQuestion>,
        },
        undefined,
        conversationId,
    );

type Decision = { questions: { name: string }[] };
const fake = {
    decisions: 0,
    status: 200,
    refuse: new Set<string>(),
    redirects: 0,
    redirect: false,
    onSolo: undefined as (() => Promise<void>) | undefined,
};
let app: App;
let server: ReturnType<typeof createServer>;

before(async () => {
    server = createServer((req, res) => {
        let body = "";

        req.on("data", (chunk) => (body += chunk));
        req.on("end", async () => {
            const json = (data: unknown, status = 200) =>
                res
                    .writeHead(status, { "content-type": "application/json" })
                    .end(JSON.stringify(data));

            if (req.url === "/v1/models") {
                return json({
                    data: [
                        { id: "chat-model" },
                        { id: "alias", endpoints: ["/v1/decisions"], multimodal: true },
                        {
                            id: "gpt-6-luna-decisions",
                            endpoints: ["/v1/decisions"],
                            multimodal: false,
                        },
                        { id: "openai/gpt-6-luna", endpoints: ["/v1/decisions"] },
                        { id: "openai/gpt-6-luna-b", endpoints: ["/v1/decisions"] },
                    ],
                });
            }

            if (req.url === "/elsewhere") {
                fake.redirects++;

                return json({ answers: [] });
            }

            fake.decisions++;

            if (fake.redirect) {
                return res.writeHead(307, { location: "/elsewhere" }).end();
            }

            if (fake.status !== 200) {
                return json({ error: { message: "secret provider text" } }, fake.status);
            }

            const { questions } = JSON.parse(body) as Decision;

            if (questions.length === 1 && fake.onSolo) {
                const turnOff = fake.onSolo;

                fake.onSolo = undefined;
                await turnOff();
            }

            return json({
                answers: questions.map(({ name }) =>
                    fake.refuse.has(name)
                        ? { name, type: "refusal" }
                        : { name, type: "predicate", probability: 0.9 },
                ),
                usage: { input_tokens: 10, output_tokens: 1 },
            });
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };

    writeFileSync(
        join(root, "agent", "models.json"),
        JSON.stringify({
            providers: {
                route: {
                    baseUrl: `http://127.0.0.1:${port}/v1`,
                    api: "openai-completions",
                    apiKey: "test-only",
                    models: [{ id: "chat-model", contextWindow: 8192 }],
                },
            },
        }),
    );
    writeFileSync(
        join(root, "agent", "auth.json"),
        JSON.stringify({ route: { type: "api_key", key: "test-only" } }),
    );
    app = await openApp(scriptedModel());
    await app.providers.modelRefresh.refresh();
});
after(async () => {
    await app?.close();
    server.closeAllConnections();
    server.close();
    rmSync(join(root, "agent", "models.json"), { force: true });
    rmSync(join(root, "agent", "auth.json"), { force: true });
    cleanUp();
});

test("the selector lists only the Decisions model, which never joins the chat models", async () => {
    assert.deepEqual(
        (await app.modelList()).filter(({ provider }) => provider === "route").map(({ id }) => id),
        ["chat-model"],
    );
    await assert.rejects(app.setFunctionModel(owner(app), "classifyModel", "route/chat-model"), {
        status: 400,
    });
    await app.setFunctionModel(owner(app), "classifyModel", SPEC);
    assert.equal(app.config.functionModels.classifyModel, SPEC);
});

test("classify answers once per question set, then pauses after a rejected key", async () => {
    await app.setFunctionModel(owner(app), "classifyModel", null);
    assert.deepEqual(await ask(app), { status: "pending", reason: "unconfigured" });
    assert.equal(fake.decisions, 0);

    await app.setFunctionModel(owner(app), "classifyModel", SPEC);
    const first = await ask(app);

    assert.equal(first.status === "answered" && first.answers.a?.type, "bool");
    await ask(app);
    assert.equal(fake.decisions, 1, "the second identical call comes from the cache");

    fake.status = 403;
    assert.deepEqual(await ask(app, ["b"]), { status: "pending", reason: "paused" });
    assert.deepEqual(await ask(app, ["c"]), { status: "pending", reason: "paused" });
    assert.equal(fake.decisions, 2, "no request during the pause");
    fake.status = 200;
});

test("a refused question stays pending while the others are answered alone", async () => {
    await app.setFunctionModel(owner(app), "classifyModel", null);
    await app.setFunctionModel(owner(app), "classifyModel", SPEC);
    fake.refuse = new Set(["y"]);
    const result = await ask(app, ["x", "y"]);

    assert.ok(result.status === "answered");
    assert.deepEqual(Object.keys(result.answers), ["x"]);
    assert.deepEqual(result.refused, ["y"]);
});

test("a redirect is not followed, and a slot turned off stops the solo retries", async () => {
    await app.setFunctionModel(owner(app), "classifyModel", null);
    await app.setFunctionModel(owner(app), "classifyModel", SPEC);
    fake.redirect = true;
    assert.deepEqual(await ask(app, ["r"]), { status: "pending", reason: "error" });
    assert.equal(fake.redirects, 0, "the state was not replayed at the redirect target");
    fake.redirect = false;

    const before = fake.decisions;

    fake.refuse = new Set(["q2"]);
    fake.onSolo = () => app.setFunctionModel(owner(app), "classifyModel", null);
    assert.deepEqual(await ask(app, ["q1", "q2", "q3"]), {
        status: "pending",
        reason: "unconfigured",
    });
    assert.equal(fake.decisions - before, 2, "the batch and one solo request, no more");
});

test("a frozen trial classifier without an admission owner cannot dispatch", async (t) => {
    const id = 999 as ConversationId;
    const before = fake.decisions;

    t.mock.method(app, "isEvalConversation", () => true);
    t.mock.method(app, "trialEnvOptions", () => ({ classifyModel: SPEC }));
    assert.deepEqual(await ask(app, ["missing-admission"], id), {
        status: "pending",
        reason: "over-cap",
    });
    assert.equal(fake.decisions, before);
});

test("trial classifier 403 on frozen model A does not change live model B pause", async (t) => {
    const trialId = 999 as ConversationId;

    t.mock.method(app, "isEvalConversation", (id: ConversationId) => id === trialId);
    const admitClassifier = () => ({ signal: new AbortController().signal, settle() {} });

    t.mock.method(app, "trialEnvOptions", (id: ConversationId) =>
        id === trialId ? { classifyModel: SPEC, admitClassifier } : undefined,
    );

    await app.setFunctionModel(owner(app), "classifyModel", SPEC_B);
    fake.status = 403;
    assert.deepEqual(await ask(app, ["live-b1"]), { status: "pending", reason: "paused" });
    const afterLive = fake.decisions;

    assert.deepEqual(await ask(app, ["trial-a1"], trialId), {
        status: "pending",
        reason: "paused",
    });
    assert.equal(fake.decisions, afterLive + 1, "trial dispatched against frozen model A");

    fake.status = 200;
    assert.deepEqual(await ask(app, ["live-b2"]), { status: "pending", reason: "paused" });
    assert.equal(fake.decisions, afterLive + 1, "live model B remains paused");
    assert.deepEqual(await ask(app, ["trial-a2"], trialId), {
        status: "pending",
        reason: "paused",
    });
    assert.equal(fake.decisions, afterLive + 1, "trial model A remains paused in its own limiter");
});

test("Route image flags govern classifier dispatch, even against Pi defaults", async () => {
    const before = fake.decisions;
    const inspect = () =>
        app.classifier.classify({
            purpose: "test",
            state: {},
            images: [{ type: "image", mimeType: "image/png", data: "AQ==" }],
            questions: {
                a: { type: "bool", instructions: "a", criteria: { true: "yes", false: "no" } },
            },
        });

    await app.setFunctionModel(owner(app), "classifyModel", "route/alias");
    assert.equal((await inspect()).status, "answered");
    await app.setFunctionModel(owner(app), "classifyModel", "route/gpt-6-luna-decisions");
    assert.equal((await inspect()).status, "pending");
    assert.equal(fake.decisions - before, 1);
});

test("a model that is no longer listed is unavailable, with no request to another model", async () => {
    const before = fake.decisions;

    await app.setFunctionModel(owner(app), "classifyModel", SPEC);
    writeFileSync(join(root, "agent", "models.json"), JSON.stringify({ providers: {} }));
    await app.providers.modelRefresh.refresh();
    assert.deepEqual(await ask(app, ["z"]), { status: "pending", reason: "unavailable" });
    assert.equal(fake.decisions, before);
});

test("a drop-in host has no classify", () => {
    const host = withoutClassify({ classify: () => {}, hasExtension: () => true } as never);

    assert.equal("classify" in host, false);
    assert.equal(typeof host.hasExtension, "function");
});
