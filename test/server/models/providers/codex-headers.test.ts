/** `stripCodexOriginator` removes Pi's default `originator` on `openai-codex-responses` without touching other APIs. */
import assert from "node:assert/strict";
import test from "node:test";
import {
    type Api,
    createAssistantMessageEventStream,
    type Model,
    type SimpleStreamOptions,
    type TranscriptContext,
} from "@earendil-works/pi-ai";
import { streamSimple as codexStreamSimple } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { stripCodexOriginator } from "../../../../src/server/models/providers/codex-headers.ts";

function fakeModel(api: Api, headers?: Record<string, string>): Model<Api> {
    return {
        id: "gpt-6.2-sol",
        name: "GPT-6.2 Sol",
        api,
        provider: api === "openai-codex-responses" ? "openai-codex" : "openai",
        baseUrl:
            api === "openai-codex-responses"
                ? "https://chatgpt.com/backend-api"
                : "https://api.openai.com/v1",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 16_384,
        ...(headers === undefined ? {} : { headers }),
    } as Model<Api>;
}

const emptyContext = {
    messages: [{ role: "user", content: "hi", timestamp: 1 }],
} as TranscriptContext;

/** Minimal JWT with `chatgpt_account_id` claim so `openai-codex-responses` builds real HTTP headers. */
function fakeCodexJwt(): string {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(
        JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_test" } }),
    ).toString("base64url");

    return `${header}.${payload}.sig`;
}

test("stripCodexOriginator omits default originator on openai-codex-responses (end-to-end with pi-ai)", async () => {
    let seenHeaders: Headers | undefined;

    const mockFetch: typeof fetch = async (_input, init) => {
        seenHeaders = new Headers(init?.headers);

        return new Response(
            'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
        );
    };

    const models = {
        streamSimple: (
            model: Model<Api>,
            context: TranscriptContext,
            options?: SimpleStreamOptions,
        ) => codexStreamSimple(model as Model<"openai-codex-responses">, context, options),
    };

    stripCodexOriginator(models);

    const stream = models.streamSimple(fakeModel("openai-codex-responses"), emptyContext, {
        apiKey: fakeCodexJwt(),
        transport: "sse",
        fetch: mockFetch,
    });

    await stream.result();
    assert.ok(seenHeaders, "expected mock fetch to receive request headers");
    assert.equal(seenHeaders.has("originator"), false);
    assert.equal(seenHeaders.get("chatgpt-account-id"), "acct_test");
    assert.equal(seenHeaders.get("openai-beta"), "responses=experimental");
});

test("stripCodexOriginator preserves explicit originator and leaves other APIs untouched", () => {
    const seen: (SimpleStreamOptions | undefined)[] = [];
    const models = {
        streamSimple: (
            _model: Model<Api>,
            _context: TranscriptContext,
            options?: SimpleStreamOptions,
        ) => {
            seen.push(options);

            return createAssistantMessageEventStream();
        },
    };

    stripCodexOriginator(models);

    // Explicit caller header (case-insensitive) is preserved.
    models.streamSimple(fakeModel("openai-codex-responses"), emptyContext, {
        headers: { Originator: "custom" },
    });
    assert.deepEqual(seen[0]?.headers, { Originator: "custom" });

    // Explicit model header is preserved.
    models.streamSimple(
        fakeModel("openai-codex-responses", { originator: "model-own" }),
        emptyContext,
    );
    assert.equal(seen[1], undefined);

    // Other APIs (e.g. openai-responses) are not modified.
    models.streamSimple(fakeModel("openai-responses"), emptyContext, {
        headers: { "x-test": "1" },
    });
    assert.deepEqual(seen[2]?.headers, { "x-test": "1" });
});
