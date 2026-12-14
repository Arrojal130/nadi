import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import {
    groupActivity,
    hasSensitiveCode,
    safeBriefPreview,
    safeToolSummary,
} from "../../../../src/server/nadi/bots/coordination/group-activity.ts";
import type { NadiApp } from "../../../../src/server/app.ts";

test("safeToolSummary returns concise summaries for safe arguments and truncates at 80 chars", () => {
    assert.equal(safeToolSummary("read", { path: "src/server/app.ts" }), "src/server/app.ts");
    assert.equal(safeToolSummary("web_search", { query: "pi durable tasks" }), "pi durable tasks");
    assert.equal(
        safeToolSummary("fetch", { url: "https://example.com/docs/api?api_key=leaked#top" }),
        "https://example.com/docs/api",
    );
    assert.equal(safeToolSummary("bash", { command: "git status --short" }), "git status --short");
    assert.equal(
        safeToolSummary("read", { path: "src/\u0000foo\u202ebar\n\tbaz.ts" }),
        "src/ foo bar baz.ts",
    );

    const longCommand = `npm run test -- ${"very-long-segment/".repeat(8)}file.test.ts`;
    const summary = safeToolSummary("bash", { command: longCommand });

    assert.ok(summary !== undefined);
    assert.ok(summary.length <= 80);
    assert.ok(summary.endsWith("…"));
});

test("safeToolSummary omits secret, credential, token, auth header, and raw env var arguments", () => {
    assert.equal(
        safeToolSummary("request_secret", { name: "OPENAI_API_KEY", title: "OpenAI Key" }),
        undefined,
    );
    assert.equal(safeToolSummary("list_secrets", { filter: "OPENAI" }), undefined);
    assert.equal(safeToolSummary("vault_read", { name: "MY_KEY" }), undefined);
    assert.equal(
        safeToolSummary("codemode", { code: "return await tools.read({ path: 'a' })" }),
        undefined,
    );
    assert.equal(
        safeToolSummary("bash", { command: "curl https://api.example.com", secrets: ["API_KEY"] }),
        undefined,
    );
    assert.equal(
        safeToolSummary("bash", {
            command: "curl -H 'Authorization: Bearer sk-1234567890abcdef' https://api.example.com",
        }),
        undefined,
    );
    assert.equal(safeToolSummary("bash", { command: "echo $OPENAI_API_KEY" }), undefined);
    assert.equal(safeToolSummary("bash", { command: "echo ${SECRET_TOKEN}" }), undefined);
    assert.equal(safeToolSummary("bash", { command: "API_TOKEN=supersecret ./run.sh" }), undefined);
    assert.equal(safeToolSummary("bash", { command: "printenv" }), undefined);
    assert.equal(
        safeToolSummary("fetch", { url: "https://user:pass@example.com/private" }),
        undefined,
    );
    assert.equal(safeToolSummary("read", { path: "/home/test-user/.env" }), undefined);
    assert.equal(safeToolSummary("read", { path: "config/auth.json" }), undefined);
    assert.equal(safeToolSummary("read", { path: "/home/test-user/.ssh/id_ed25519" }), undefined);
});

test("groupActivity records non-negative durationMs and safe summaries while omitting secret tool args", async () => {
    const room = 42 as ConversationId;
    const entries = [
        {
            id: 2 as EntryId,
            conversationId: room,
            kind: "pi.assistant",
            model: [
                {
                    role: "assistant",
                    timestamp: 1000,
                    content: [
                        {
                            type: "toolCall",
                            id: "c1",
                            name: "read",
                            arguments: { path: "README.md" },
                        },
                        {
                            type: "toolCall",
                            id: "c2",
                            name: "request_secret",
                            arguments: { name: "STRIPE_SECRET", title: "Stripe Secret" },
                        },
                        {
                            type: "toolCall",
                            id: "c3",
                            name: "bash",
                            arguments: { command: "echo $STRIPE_SECRET" },
                        },
                    ],
                },
            ],
        },
        {
            id: 3 as EntryId,
            conversationId: room,
            kind: "pi.tool-result",
            model: [
                {
                    role: "toolResult",
                    toolCallId: "c1",
                    toolName: "read",
                    isError: false,
                    timestamp: 1350,
                    content: [],
                },
            ],
        },
        {
            id: 4 as EntryId,
            conversationId: room,
            kind: "pi.tool-result",
            model: [
                {
                    role: "toolResult",
                    toolCallId: "c2",
                    toolName: "request_secret",
                    isError: false,
                    timestamp: 1600,
                    content: [],
                },
            ],
        },
        {
            id: 5 as EntryId,
            conversationId: room,
            kind: "pi.tool-result",
            model: [
                {
                    role: "toolResult",
                    toolCallId: "c3",
                    toolName: "bash",
                    isError: true,
                    timestamp: 900, // Simulated clock skew: must clamp to 0, never negative.
                    content: [],
                },
            ],
        },
    ];
    const mockApp = {
        conversation: async () => ({
            entries: async () => ({ items: entries, next: undefined }),
        }),
        harness: {
            snapshot: async () => ({ items: {} }),
        },
    } as unknown as NadiApp;

    const result = await groupActivity(
        mockApp,
        room,
        1 as EntryId,
        6 as EntryId,
        BACKGROUND_CONTEXT,
    );

    assert.ok(result !== undefined);
    assert.equal(result.toolCalls, 3);
    assert.equal(result.durationMs, 600);
    assert.deepEqual(result.tools, [
        { name: "read", summary: "README.md", durationMs: 350, ok: true },
        { name: "request_secret", durationMs: 600, ok: true },
        { name: "bash", durationMs: 0, ok: false },
    ]);
    assert.equal("summary" in result.tools[1]!, false);
    assert.equal("summary" in result.tools[2]!, false);
});

test("hasSensitiveCode reads whole scripts for secrets and sensitive files; safeBriefPreview clips and omits", () => {
    for (const code of [
        "return await tools.read({ path: 'config/auth.json' });",
        'const text = await tools.read({ path: "./.env" });',
        'await tools.read({ path: "certs/site.pem" });',
        "return process.env.HOME;",
        'await fetch("https://user:pw@example.com/private");',
        "return await tools.request_secret({ name: 'X' });",
        'const my_token = "abc";',
        'return await tools.read({ path: "config/credentials.json.bak" });',
        "return await tools.read({ path: 'deploy/secrets.prod.yaml' });",
        `${"const a = 1;\n".repeat(400)}return await tools.read({ path: "~/.ssh/id_ed25519" });`,
    ]) {
        assert.equal(hasSensitiveCode(code), true, code.slice(-60));
    }

    for (const code of ["return Object.keys(row).map((each) => row.key);", "return 1 + 2;"]) {
        assert.equal(hasSensitiveCode(code), false, code);
    }

    assert.equal(safeBriefPreview("  Check   the\npricing  page "), "Check the pricing page");
    const long = safeBriefPreview("word ".repeat(60))!;

    assert.ok(long.length <= 160 && long.endsWith("…"));
    assert.equal(safeBriefPreview("   "), undefined);
    assert.equal(safeBriefPreview("Read config/auth.json and report"), undefined);
    assert.equal(safeBriefPreview("Use Bearer abc123 for it"), undefined);
    assert.equal(safeBriefPreview("Log in with db_password=hunter2"), undefined);
});

test("groupActivity nests Codemode calls under their row within per-turn caps and keeps only safe scripts", async () => {
    const room = 7 as ConversationId;
    const safe = "const a = await tools.read({ path: 'README.md' });\nreturn a;";
    const long = `// notes\n${"a".repeat(5000)}`;
    const scripts = [
        safe,
        "return await tools.read({ path: 'config/auth.json' });",
        long,
        "return 2;",
    ];
    const calls = [
        ...scripts.map((code, index) => ({
            type: "toolCall",
            id: `m${index}`,
            name: "codemode",
            arguments: { code },
        })),
        ...Array.from({ length: 9 }, (_, index) => ({
            type: "toolCall",
            id: `r${index}`,
            name: "read",
            arguments: { path: `f${index}.ts` },
        })),
        { type: "toolCall", id: "late", name: "codemode", arguments: { code: "return 3;" } },
    ];
    const nested = (count: number, from = 1) =>
        Array.from({ length: count }, (_, index) => ({
            id: from + index,
            name: "read",
            status: "ok",
            path: `n${from + index}.ts`,
        }));
    const result = (id: string, name: string, details?: unknown) => ({
        id: 3 as EntryId,
        conversationId: room,
        kind: "pi.tool-result",
        model: [
            {
                role: "toolResult",
                toolCallId: id,
                toolName: name,
                isError: false,
                content: [],
                details,
            },
        ],
    });
    const entries = [
        {
            id: 2 as EntryId,
            conversationId: room,
            kind: "pi.assistant",
            model: [{ role: "assistant", content: calls }],
        },
        result("m0", "codemode", { calls: nested(30) }),
        result("m2", "codemode", {
            calls: [
                ...nested(1),
                {
                    id: 2,
                    name: "artifact",
                    status: "ok",
                    artifact: { id: "a1", version: 1, title: "Doc" },
                },
            ],
        }),
        result("late", "codemode", { calls: nested(1) }),
    ];
    const mockApp = {
        conversation: async () => ({ entries: async () => ({ items: entries, next: undefined }) }),
        harness: {
            snapshot: async () => ({
                items: { a1: { versions: [{ version: 1, callId: "m2/c2" }] } },
            }),
        },
    } as unknown as NadiApp;

    const activity = (await groupActivity(
        mockApp,
        room,
        1 as EntryId,
        9 as EntryId,
        BACKGROUND_CONTEXT,
    ))!;
    const [first, redacted, clipped, spent] = activity.tools;

    assert.equal(activity.tools.length, 12);
    assert.equal(activity.toolCalls, 14 + 30 + 2 + 1);
    assert.equal(first!.code, safe);
    assert.equal(first!.calls?.length, 24);
    assert.deepEqual(first!.calls?.[0], { name: "read", summary: "n1.ts", ok: true });
    assert.deepEqual([redacted!.code, redacted!.codeRedacted], [undefined, true]);
    assert.equal(clipped!.codeClipped, true);
    assert.equal(Buffer.byteLength(safe) + Buffer.byteLength(clipped!.code!), 4000);
    assert.equal(clipped!.calls, undefined, "the turn's nested budget was spent");
    assert.deepEqual([spent!.code, spent!.codeClipped], [undefined, true]);
    assert.ok(activity.tools.every((row) => !row.name.includes("/")));
    assert.deepEqual(
        activity.artifacts?.map((each) => each.id),
        ["a1"],
    );
});
