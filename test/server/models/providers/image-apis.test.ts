import "../../../env.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { InMemoryCredentialStore, type ImageModel } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
    codexImages,
    imageFetch,
    openAiImages,
} from "../../../../src/server/models/providers/image-apis.ts";

const PNG =
    "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVQI12P8zwAFTDAGAwATKQEDO7FpHgAAAABJRU5ErkJggg==";
const model = (provider: string, api: string, baseUrl: string): ImageModel<string> => ({
    type: "image",
    id: "fixture-image",
    name: "Fixture Image",
    api,
    provider,
    baseUrl,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    input: ["text", "image"],
    output: ["image"],
});

test("Codex uses Pi's subscription sign-in and keeps the existing chat catalog", async (t) => {
    const received = Promise.withResolvers<{
        headers: Record<string, unknown>;
        body: unknown;
        url?: string;
    }>();
    const server = createServer(async (req, res) => {
        const body = await new Response(req as unknown as BodyInit).json();

        received.resolve({ headers: req.headers, url: req.url, body });
        res.end(JSON.stringify({ data: [{ b64_json: PNG }] }));
    });

    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    t.after(() => server.close());
    const local = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const credentials = new InMemoryCredentialStore();
    const payload = Buffer.from(
        JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "sandbox" } }),
    ).toString("base64url");
    const access = `fixture.${payload}.fixture`;

    await credentials.modify("openai-codex", async () => ({
        type: "oauth",
        access,
        refresh: "fixture",
        expires: Date.now() + 3_600_000,
    }));
    const runtime = await ModelRuntime.create({ credentials, modelsPath: null });
    const prior = await runtime.getAvailable("openai-codex");

    assert.ok(prior.length);
    assert.equal(runtime.isUsingSubscription("openai-codex"), true);
    runtime.registerProvider("openai-codex", { images: codexImages });
    assert.deepEqual(await runtime.getAvailable("openai-codex"), prior);
    assert.equal(runtime.isUsingSubscription("openai-codex"), true);
    assert.equal((await credentials.read("openai-codex"))?.type, "oauth");
    const result = await runtime.generateImages(
        model("openai-codex", "codex-images", "http://wrong.invalid"),
        {
            input: [
                { type: "text", text: "edit" },
                { type: "image", mimeType: "image/png", data: PNG },
            ],
        },
        {
            size: "1024x1536",
            metadata: { quality: "high" },
            fetch: (url, init) => {
                assert.equal(String(url), "https://chatgpt.com/backend-api/codex/images/edits");

                return imageFetch(`${local}${new URL(String(url)).pathname}`, init);
            },
        },
    );

    assert.equal(result.stopReason, "stop", result.errorMessage ?? "No image");
    const { headers, body, url } = await received.promise;

    assert.equal(url, "/backend-api/codex/images/edits");
    assert.equal(headers.authorization, `Bearer ${access}`);
    assert.equal(headers.originator, "pi");
    assert.equal(headers["chatgpt-account-id"], "sandbox");
    assert.match(String(headers["x-codex-image-turn-id"]), /^[0-9a-f-]{36}$/);
    assert.deepEqual(body, {
        model: "fixture-image",
        prompt: "edit",
        size: "1024x1536",
        quality: "high",
        images: [{ image_url: `data:image/png;base64,${PNG}` }],
    });
});

test("a timeout after dispatch reports possible charges and does not resend", async (t) => {
    let posts = 0;
    const server = createServer((_req, res) => {
        posts++;
        res.writeHead(200).flushHeaders();
    });

    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const local = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const result = openAiImages["openai-images"].generateImages(
        model("fake", "openai-images", local),
        {
            input: [{ type: "text", text: "timeout" }],
        },
        { timeoutMs: 500, apiKey: "fixture" },
    );

    await assert.rejects(result, /unknown and may have been charged.*not retried/);
    assert.equal(posts, 1);
});
