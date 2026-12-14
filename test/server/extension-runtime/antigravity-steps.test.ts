// Unit tests for Antigravity live viewer step parsing (`steps.ts`) and view state helpers (`run-view.js`).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
    createStepParser,
    foldSummary,
    MAX_OUTPUT,
    parseAgySteps,
    reportOf,
    toolOutput,
} from "../../../src/server/extensions/antigravity/steps.ts";

const RUN_VIEW_MODULE: string = "../../../src/server/extensions/antigravity/run-view.js";
const { mergeRun, planStatus, nextSince } = (await import(RUN_VIEW_MODULE)) as {
    mergeRun(before: unknown, data: Record<string, unknown>): Record<string, unknown>;
    planStatus(status: unknown): string;
    nextSince(data: { more?: boolean; rev: number }, full: boolean): number;
};

const CID = "11111111-2222-4333-8444-555555555555";

test("toolOutput strips timestamps and extracts exit code", () => {
    const raw =
        "Created At: 2026-12-06T00:00:00Z\r\nCompleted At: 2026-12-06T00:00:01Z\r\nCommand exited with code 0.\r\n\r\nCommand output:\r\nok 1\r\n";

    assert.deepEqual(toolOutput(raw), { said: "ok 1\n", exit: 0 });
    assert.deepEqual(toolOutput("plain text"), { said: "plain text" });
    assert.deepEqual(toolOutput("Command exited with code 2.\nCommand output:\nfailed\n"), {
        said: "failed\n",
        exit: 2,
    });
});

test("reportOf parses fenced agy-report JSON, handles streaming/invalid blocks, and keeps trailing notes", () => {
    const good = [
        "Done implementing.",
        "```agy-report",
        '{"status":"done","summary":"Shipped feature."}',
        "```",
        "Extra markdown note.",
    ].join("\n");

    assert.deepEqual(reportOf(good), {
        report: { status: "done", summary: "Shipped feature." },
        notes: "Extra markdown note.",
    });

    const invalid = "```agy-report\n{not json\n```";
    const parsedInvalid = reportOf(invalid);

    assert.equal(parsedInvalid.report, undefined);
    assert.match(parsedInvalid.error ?? "", /not valid JSON/);

    assert.deepEqual(reportOf("No report here, just mentions ```agy-report inline."), {});
});

test("createStepParser tracks incremental revisions, plans, tools, thinking, notices, reports, and ended()", () => {
    const parser = createStepParser({ cwd: "/repo" });

    parser.line("plain stderr notice");
    parser.line(
        JSON.stringify({
            event: "init",
            conversation_id: CID,
            init: {
                model: "gemini-4-neon-high",
                agent: "pi-worker",
                permission_mode: "auto",
                cwd: "/repo",
            },
        }),
    );
    parser.line(
        JSON.stringify({
            event: "step_update",
            step_update: { step_index: 0, step_type: "user_input", state: "DONE" },
        }),
    );
    parser.line(
        JSON.stringify({
            event: "step_update",
            step_update: {
                step_index: 1,
                step_type: "tool",
                state: "ACTIVE",
                tool_name: "update_steps",
                tool_info: {
                    name: "update_steps",
                    parameters: {
                        steps: [
                            { title: "Read code", status: "done" },
                            { title: "Run tests", status: "in_progress" },
                        ],
                    },
                },
            },
        }),
    );
    parser.line(
        JSON.stringify({
            event: "step_update",
            step_update: {
                step_index: 2,
                step_type: "tool",
                state: "DONE",
                duration_seconds: 1.4,
                tool_info: {
                    name: "edit_file",
                    parameters: { Path: "/repo/src/app.ts" },
                    output:
                        "Created At: now\nCommand exited with code 0.\n\nCommand output:\n" +
                        "x".repeat(MAX_OUTPUT + 200),
                },
            },
        }),
    );

    const mid = parser.since(0);

    assert.equal(mid.meta.conversationId, CID);
    assert.equal(mid.meta.agent, "pi-worker");
    assert.equal(mid.steps[0]?.kind, "notice");
    assert.equal(mid.steps[1]?.opening, true);
    assert.equal(mid.steps[2]?.kind, "plan");
    assert.equal(mid.steps[2]?.plan?.length, 2);
    assert.equal(mid.steps[3]?.detail, "src/app.ts");
    assert.equal(mid.steps[3]?.path, "/repo/src/app.ts");
    assert.equal(mid.steps[3]?.exit, 0);
    assert.ok((mid.steps[3]?.outputCut ?? 0) > 0, "long tool output is clipped");

    const revBefore = mid.rev;

    // Agent text with embedded agy-report strips report block from visible text.
    parser.line(
        JSON.stringify({
            event: "step_update",
            step_update: {
                step_index: 3,
                step_type: "agent_response",
                state: "DONE",
                duration_seconds: 2.5,
                text_delta:
                    'Summary.\n```agy-report\n{"status":"done","summary":"All green."}\n```',
                usage: {
                    input_tokens: 100,
                    output_tokens: 50,
                    thinking_tokens: 25,
                    cache_read_tokens: 500,
                    total_tokens: 175,
                },
            },
        }),
    );

    const delta = parser.since(revBefore);

    assert.equal(delta.steps.length, 1);
    assert.equal(delta.steps[0]?.text, "Summary.");
    assert.equal(delta.steps[0]?.hasReport, true);
    assert.equal(delta.steps[0]?.thinking, 25);
    assert.equal(delta.meta.usage.total, 175);

    // Calling ended() marks remaining ACTIVE steps STOPPED and bumps rev.
    const revBeforeEnd = delta.rev;

    parser.ended();
    const afterEnd = parser.since(revBeforeEnd);

    assert.equal(afterEnd.steps.length, 1);
    assert.equal(afterEnd.steps[0]?.key, "s1");
    assert.equal(afterEnd.steps[0]?.state, "STOPPED");

    // Result event parses agy-report and summarizes fold counts.
    parser.line(
        JSON.stringify({
            event: "result",
            result: {
                status: "SUCCESS",
                num_turns: 1,
                duration_seconds: 4.2,
                response: '```agy-report\n{"status":"done","summary":"All green."}\n```',
            },
        }),
    );

    const final = parser.since(0);

    assert.deepEqual(final.meta.report, { status: "done", summary: "All green." });
    assert.match(foldSummary(final.steps), /1 edits/);
    assert.match(foldSummary(final.steps), /1 model calls/);

    const whole = parseAgySteps(
        '{"event":"init","conversation_id":"' + CID + '","init":{"model":"m1"}}\n',
    );

    assert.equal(whole.meta.model, "m1");
});

test("run-view helpers mergeRun, planStatus, and nextSince work cleanly", () => {
    assert.equal(planStatus("completed"), "done");
    assert.equal(planStatus("canceled"), "skipped");
    assert.equal(planStatus("error"), "failed");
    assert.equal(planStatus(""), "pending");

    assert.equal(nextSince({ more: true, rev: 12 }, false), 0);
    assert.equal(nextSince({ more: true, rev: 12 }, true), 12);
    assert.equal(nextSince({ more: false, rev: 12 }, false), 12);

    const initial = mergeRun(null, {
        fresh: true,
        earlier: { count: 5, summary: "5 reads" },
        brief: "Do the task",
        gone: 0,
        steps: [
            { key: "s5", seq: 5, rev: 5, kind: "tool", state: "ACTIVE" },
            { key: "s6", seq: 6, rev: 6, kind: "text", state: "ACTIVE" },
        ],
        meta: { steps: 2, usage: { total: 0 } },
        run: { id: "1000001", status: "running" },
        steer: { can: true },
        steers: [],
        more: false,
    });

    const updated = mergeRun(initial, {
        fresh: false,
        steps: [
            // Behind the fold: ignored so it stays folded.
            { key: "s2", seq: 2, rev: 7, kind: "tool", state: "STOPPED" },
            { key: "s5", seq: 5, rev: 8, kind: "tool", state: "DONE" },
        ],
        meta: { steps: 2, usage: { total: 10 } },
        run: { id: "1000001", status: "running" },
        steer: { can: true },
        steers: [],
        more: false,
    }) as { order: { key: string; state: string }[]; brief: string };

    assert.deepEqual(
        updated.order.map((s) => `${s.key}:${s.state}`),
        ["s5:DONE", "s6:ACTIVE"],
    );
    assert.equal(updated.brief, "Do the task");
});
