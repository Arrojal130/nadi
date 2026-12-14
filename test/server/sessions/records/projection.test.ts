import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { LiveState } from "@earendil-works/pi-durable";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { measureModelStreams } from "../../../../src/server/runtime/timing.ts";
import {
    type ClientBlock,
    liveMessageDelta,
    peekLines,
    projectEntry,
    projectLive,
    projectStats,
} from "../../../../src/server/sessions/records/projection.ts";

const entry = (kind: string, message: unknown, id = 1) =>
    ({ id, conversationId: 2, kind, model: [message] }) as unknown as EntryRecord;

test("tool results count their images and leave the data out", () => {
    const message = {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "screenshot",
        content: [
            { type: "text", text: "captured" },
            { type: "image", data: "x".repeat(10_000), mimeType: "image/png" },
        ],
        isError: false,
    };
    const projected = projectEntry(entry("pi.tool-result", message));

    assert.ok(projected?.kind === "toolResult");
    assert.equal(projected.images, 1);
    assert.equal(projected.text, "captured");
    assert.ok(JSON.stringify(projected).length < 500);
    const plain = projectEntry(
        entry("pi.tool-result", { ...message, content: [{ type: "text", text: "ok" }] }),
    );

    assert.ok(plain?.kind === "toolResult" && plain.images === undefined);
});

test("stats add the cost of models and tools", () => {
    const usage = {
        models: {
            "a/b": {
                input: 100,
                output: 10,
                cacheRead: 300,
                cacheWrite: 100,
                cost: { total: 0.5 },
            },
        },
        tools: { t: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.25 } } },
    };
    const entries = [
        entry("pi.assistant", {
            role: "assistant",
            content: [],
            usage: { input: 10, output: 5, cacheRead: 80, cacheWrite: 5 },
            stopReason: "stop",
        }),
    ];
    const stats = projectStats(usage as never, entries);

    assert.equal(stats.cost, 0.75);
});

test("new stream timing projects while old timing replays without rewriting", async () => {
    const stream = createAssistantMessageEventStream();
    const runtime: Parameters<typeof measureModelStreams>[0] = { streamSimple: () => stream };
    const reply = fauxAssistantMessage("Done");

    measureModelStreams(runtime);
    const measured = runtime.streamSimple({} as never, { messages: [] } as never);

    stream.push({ type: "done", reason: "stop", message: reply });
    stream.end(reply);
    const written = await measured.result();
    const live = projectEntry(entry("pi.assistant", written));

    assert.ok(live?.kind === "assistant" && typeof live.endedAt === "number");
    assert.ok(Object.hasOwn(written, "nadiTiming") && !Object.hasOwn(written, "pocketTiming"));

    const old = Object.freeze({
        ...fauxAssistantMessage("Old answer"),
        usage: { input: 5, output: 20 },
        pocketTiming: { startedAt: 0, firstTokenAt: 200, endedAt: 1200 },
    });
    const record = entry("pi.assistant", old);
    const replay = projectEntry(record);

    assert.ok(replay?.kind === "assistant" && replay.endedAt === 1200);
    assert.equal(projectStats(undefined, [record]).tokensPerSec, 20);
    assert.equal(projectStats(undefined, [record]).ttftMs, 200);
    assert.equal(Object.hasOwn(old, "nadiTiming"), false);
});

test("a live update that does not fit what the browser has is refused, not shown wrong", async () => {
    const { liveMessage } = (await import(
        new URL("../../../../web/sessions/stream/live.js", import.meta.url).href
    )) as {
        liveMessage: (current: unknown, update: unknown) => unknown;
    };
    const had = { blocks: [{ type: "text", text: "ab" }] };

    assert.equal(
        liveMessage(had, { keep: 0, blocks: [{ type: "text", from: 3, text: "d" }] }),
        null,
    );
    assert.deepEqual(
        liveMessage(
            had,
            liveMessageDelta(had.blocks as ClientBlock[], [{ type: "text", text: "abc" }]),
        ),
        { blocks: [{ type: "text", text: "abc" }] },
    );
});

test("a running tool's output goes as its newest part, and a peek shows the reply being written", () => {
    const output = `${"old line\n".repeat(600)}newest line`;
    const live = projectLive({
        run: {},
        generation: { attempt: 1, message: { content: [{ type: "text", text: "half a reply" }] } },
        tools: [{ callId: "c1", name: "bash", status: "running", output }],
    } as unknown as LiveState);
    const sent = live.tools![0]!.output!;

    assert.ok(sent.startsWith("…") && sent.endsWith("newest line") && sent.length < output.length);
    assert.deepEqual(peekLines([], live), [{ kind: "text", text: "half a reply" }]);
});
