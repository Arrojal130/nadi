// Om's repeat guard: a bot that keeps making the same call, getting nothing new, is stopped; polling something that
// changes is not, nor is a person's own session.
import {
    type App,
    cleanUp,
    context,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { HookApi, ToolHooks } from "@earendil-works/pi-durable";
import { createRepeatGuard } from "../../../src/server/nadi/tools/repeat-guard.ts";

import { MAX_IDENTICAL_FAILING, MAX_SIMILAR } from "../../../src/server/nadi/tools/repeat-guard.ts";

/** How far a model goes round before it gives up by itself: past every limit the guard has. */
const GIVES_UP = MAX_SIMILAR + 10;
const polled = join(work, "polled.txt");
const book = join(work, "book.txt");
/** A batch: this many calls in one answer. */
const BATCH = 30;

writeFileSync(book, Array.from({ length: 500 }, (_, n) => `line ${n}`).join("\n"));

/** Each request the model got, as `<kind>:<results so far>`. */
const requests: string[] = [];

const respond: FauxResponseStep = (request) => {
    const { messages } = request;
    const asked = lastText({ messages: messages.filter((each) => each.role === "user") }).text;
    const calls = messages.filter((each) => each.role === "toolResult").length;
    const kind = /loop (\w+)/.exec(asked)?.[1];

    requests.push(`${kind}:${calls}`);

    if (getCurrentTools(messages).length === 0 && lastText(request).text.includes("Stopped:")) {
        return kind === "retry"
            ? fauxAssistantMessage([fauxToolCall("bash", { command: "echo should-not-run" })], {
                  stopReason: "toolUse",
              })
            : fauxAssistantMessage([fauxText(`I got stuck after ${calls} calls.`)]);
    }

    return route(kind === "retry" ? "failing" : kind, calls, asked);
};

/**
 * "loop failing" calls `cat` on a missing file again and again; "loop numbered" echoes noop-1, noop-2, …; "loop poll"
 * reads a file that changes before each read; "loop page" reads a file ten lines at a time, by offset; "loop told"
 * echoes noop-1, noop-2, … saying each time what it does. Each goes until it is stopped, or gives up after `GIVES_UP`
 * calls. "loop clicks" runs a new command each time (no digits) that always prints the same; "loop mixed" does that and
 * reads a page of the book in the same answer. "loop batch" echoes part-0 … part-29 in one answer; "loop jammed" cats a missing file five times in each answer.
 */
const route = (kind: string | undefined, calls: number, asked: string) => {
    if (kind === undefined || calls >= GIVES_UP || (kind === "batch" && calls > 0)) {
        return fauxAssistantMessage([fauxText(`done after ${calls}`)]);
    }

    if (kind === "prepared") {
        return fauxAssistantMessage(
            [fauxToolCall("prepared_poll", { query: "", fail: asked.endsWith("fail") })],
            { stopReason: "toolUse" },
        );
    }

    if (kind === "batch" || kind === "jammed") {
        const each = (n: number) => (kind === "batch" ? `echo part-${n}` : "cat /no/such/file");

        return fauxAssistantMessage(
            Array.from({ length: kind === "batch" ? BATCH : 5 }, (_, n) =>
                fauxToolCall("bash", { command: each(n) }),
            ),
            { stopReason: "toolUse" },
        );
    }

    /**
     * A different command each call, letters only, so no two have one shape: printf ignores the extra word and always
     * prints the same screenful ("clicks"), or nothing at all ("quiet", as mkdir or git add -q do).
     */
    const reworded = `printf ${"same".repeat(80)} ${"x".repeat(calls + 1)}`;
    const quiet = `true ${"x".repeat(calls + 1)}`;

    // A different command each call that always fails the same way, with a short error.
    if (kind === "broken") {
        return fauxAssistantMessage(
            [fauxToolCall("bash", { command: `false ${"x".repeat(calls + 1)}` })],
            { stopReason: "toolUse" },
        );
    }

    if (kind === "quiet") {
        return fauxAssistantMessage([fauxToolCall("bash", { command: quiet })], {
            stopReason: "toolUse",
        });
    }

    if (kind === "clicks") {
        return fauxAssistantMessage([fauxToolCall("bash", { command: reworded })], {
            stopReason: "toolUse",
        });
    }

    if (kind === "mixed") {
        return fauxAssistantMessage(
            [
                fauxToolCall("bash", { command: reworded }),
                fauxToolCall("read", { path: book, offset: calls * 10 + 1, limit: 10 }),
            ],
            { stopReason: "toolUse" },
        );
    }

    if (kind === "page") {
        return fauxAssistantMessage(
            [fauxToolCall("read", { path: book, offset: calls * 10 + 1, limit: 10 })],
            { stopReason: "toolUse" },
        );
    }

    if (kind === "told") {
        return fauxAssistantMessage(
            [
                fauxText(`Echoing ${calls}.`),
                fauxToolCall("bash", { command: `echo noop-${calls}` }),
            ],
            { stopReason: "toolUse" },
        );
    }

    if (kind === "poll") {
        writeFileSync(polled, `state ${calls}\n`);
    }

    const command =
        kind === "failing"
            ? "cat /no/such/file"
            : kind === "numbered"
              ? `echo noop-${calls}`
              : `cat ${polled}`;

    return fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" });
};

let app: App;
/** The notices the app posted. */
const notices: string[] = [];

before(async () => {
    app = await openApp(scriptedModel(respond, { pace: false }), join(root, "repeat-guard-data"));
    const notice = app.notice.bind(app);

    app.notice = (level, message, conversationId) => {
        notices.push(message);
        notice(level, message, conversationId);
    };
});

after(async () => {
    await app?.close();
    cleanUp();
});

async function hostBot(name: string): Promise<ConversationId> {
    const { id } = await app.bots.create(owner(app), {
        name,
        role: "Works here",
        kind: "host",
        folder: work,
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });

    return id;
}

async function send(id: ConversationId, text: string): Promise<void> {
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
    await app.harness.waitForIdle(context);
}

/** The `tool` results in `id`: how many ran, how many were refused, and the text of the last. */
async function results(id: ConversationId, tool = "bash") {
    const entries = await app.transcripts.allEntries(id, true);
    const found = entries.filter(
        (entry) => entry.kind === "toolResult" && entry.name === tool,
    ) as unknown as { text?: string }[];

    return {
        count: found.length,
        refused: found.filter((each) => /Stopped:/.test(each.text ?? "")).length,
        last: found.at(-1)?.text ?? "",
    };
}

async function assertExplanation(id: ConversationId, kind: string, count: number) {
    const entries = await app.transcripts.allEntries(id, true);
    const answer = entries.filter((entry) => entry.kind === "assistant").at(-1);

    assert.deepEqual(
        requests.filter((each) => each.startsWith(`${kind}:`)),
        Array.from({ length: count + 1 }, (_, step) => `${kind}:${step}`),
        "the model is asked exactly once after the refusal",
    );
    assert.ok(
        answer?.blocks.some(
            (block) => block.type === "text" && block.text === `I got stuck after ${count} calls.`,
        ),
        "the tool-less reply reaches the transcript",
    );
    assert.equal(app.isBusy(id), false, "its run stopped");
}

test("a bot that makes the same failing call explains after the third is refused", async () => {
    const id = await hostBot("Stuck");

    await send(id, "loop failing");
    const { count, refused, last } = await results(id);

    assert.equal(count, 3, "two that failed, and the third refused");
    assert.equal(refused, 1);
    assert.match(last, /same input 3 times in a row, and it failed each time/);
    await assertExplanation(id, "failing", count);
});

test("a tool call in the final request is refused without another model request", async () => {
    const id = await hostBot("Retries");

    await send(id, "loop retry");
    const { count, refused, last } = await results(id);

    assert.equal(count, 4, "two failures and both refusals");
    assert.equal(refused, 2);
    assert.match(last, /Stopped:/);
    assert.deepEqual(
        requests.filter((each) => each.startsWith("retry:")),
        ["retry:0", "retry:1", "retry:2", "retry:3"],
    );
    assert.equal(app.isBusy(id), false, "its run stopped");
});

test("a bot that numbers the same call is stopped at the 25th", async () => {
    const id = await hostBot("Counter");

    await send(id, "loop numbered");
    const { count, last } = await results(id);

    assert.equal(count, MAX_SIMILAR);
    assert.match(last, new RegExp(`bash ${MAX_SIMILAR} times in a row with nearly the same input`));
    await assertExplanation(id, "numbered", count);
});

test("a bot that gets the same answer from one tool whatever it passes is stopped at the 25th", async () => {
    const id = await hostBot("Clicker");

    await send(id, "loop clicks");
    const { count, last } = await results(id);

    assert.equal(count, MAX_SIMILAR);
    assert.match(last, new RegExp(`bash ${MAX_SIMILAR} times in a row and got the same result`));
    await assertExplanation(id, "clicks", count);
});

test("a bot whose quiet commands all print nothing is not stopped: an empty answer is no sign of a loop", async () => {
    const id = await hostBot("Quiet");

    await send(id, "loop quiet");
    const { refused } = await results(id);

    assert.equal(refused, 0);
});

test("a short error is the same answer whatever the input: a reworded failing call is stopped at the 25th", async () => {
    const id = await hostBot("Broken");

    await send(id, "loop broken");
    const { count, last } = await results(id);

    assert.equal(count, MAX_SIMILAR);
    assert.match(last, /got the same result/);
});

test("an answer that calls more than one tool is not a same-result step", async () => {
    const id = await hostBot("Mixer");

    await send(id, "loop mixed");
    const { refused } = await results(id);

    assert.equal(refused, 0);
    assert.equal((await results(id, "read")).refused, 0);
});

test("a bot polling something that changes is not stopped", async () => {
    const id = await hostBot("Patient");

    await send(id, "loop poll");
    const { count, last } = await results(id);

    assert.equal(count, GIVES_UP, "every read ran");
    assert.doesNotMatch(last, /Stopped/);
});

test("prepared calls track changed results and still stop identical failures", async () => {
    writeFileSync(
        join(app.dataDir, "extensions", "prepared-poll.ts"),
        `import { defineExtension, defineTool } from "@earendil-works/pi-durable";
         import { bool, obj, opt, str } from "@earendil-works/pi-schema";
         let polls = 0;
         export default () => defineExtension({ name: "prepared-poll", tools: [defineTool({
             name: "prepared_poll", description: "Poll a test counter.",
             parameters: obj({ query: opt(str()), fail: bool() }),
             prepareArguments: ({ query, ...args }) => query === "" ? args : { query, ...args },
             execute: ({ query, fail }) => {
                 if (query !== undefined) throw new Error("Expected the blank query to be omitted");
                 return { output: [{ type: "text", text: fail ? "Unavailable" : String(++polls) }], isError: fail };
             },
         })] });`,
    );
    await app.setExtensionEnabled(owner(app), "prepared-poll.ts", true);

    for (const fail of [false, true]) {
        const id = await hostBot(fail ? "PreparedFail" : "PreparedPoll");

        await app.toolPolicies.save(owner(app), id, { tools: ["prepared_poll"], toolGroups: [] });
        await loadTools(app, id, "prepared_poll");
        await send(id, fail ? "loop prepared fail" : "loop prepared");
        const { count, refused, last } = await results(id, "prepared_poll");

        assert.equal(count, fail ? MAX_IDENTICAL_FAILING : GIVES_UP, last);
        assert.equal(refused, fail ? 1 : 0, last);

        if (fail) {
            assert.match(last, /same input 3 times in a row, and it failed/);
        } else {
            assert.equal(last, String(GIVES_UP));
        }
    }
});

test("a person's own session is never stopped: they are watching", async () => {
    const id = await newSession(app);

    await send(id, "loop failing");
    const { count, last } = await results(id);

    assert.equal(count, GIVES_UP);
    assert.doesNotMatch(last, /Stopped/);
});

test("a bot paging through a file by offset is not stopped: its numbers are not text", async () => {
    const id = await hostBot("Reader");

    await send(id, "loop page");
    const { count, refused } = await results(id, "read");

    assert.equal(count, GIVES_UP, "every page was read");
    assert.equal(refused, 0);
});

test("a bot that says what it does between calls is not stopped", async () => {
    const id = await hostBot("Teller");

    await send(id, "loop told");
    const { count, refused } = await results(id);

    assert.equal(count, GIVES_UP);
    assert.equal(refused, 0);
});

test("many calls of one shape in one answer are one step", async () => {
    const id = await hostBot("Batcher");
    const before = notices.length;

    await send(id, "loop batch");
    const { count, refused } = await results(id);

    assert.equal(count, BATCH, "every call ran");
    assert.equal(refused, 0);
    assert.equal(notices.length, before, "no notice");
    assert.equal(requests.at(-1), `batch:${BATCH}`, "the model had every answer");
});

test("a stuck batch is stopped once: one notice, and every call left refused", async () => {
    const id = await hostBot("Jammed");
    const before = notices.length;

    await send(id, "loop jammed");
    const { count, refused } = await results(id);

    assert.equal(count, 15, "two answers of five that failed, and the third refused");
    assert.equal(refused, 5);
    assert.equal(notices.length - before, 1, "one notice");
    assert.match(notices.at(-1)!, /Jammed kept calling bash/);
    assert.equal(app.isBusy(id), false, "its run stopped");
});

test("a stopped bot's next run starts over: the stop is that run's alone", async () => {
    const id = await hostBot("Again");

    await send(id, "loop failing");
    assert.equal((await results(id)).refused, 1, "the first run was stopped");

    // The model counts every answer in the session, the first run's three too: it gives up at `GIVES_UP` in all.
    await send(id, "loop poll");
    const { count, refused, last } = await results(id);

    assert.equal(count, GIVES_UP, "every read of the next run ran");
    assert.equal(refused, 1, "only the first run's call was refused");
    assert.doesNotMatch(last, /Stopped/);
});

test("eval repeat guard stops only bot trials and never posts a live notice", async (t) => {
    const id = 1001 as ConversationId;
    const minimal = 1002 as ConversationId;

    t.mock.method(app, "isEvalConversation", () => true);
    t.mock.method(app.bots, "of", () => assert.fail("live bot"));
    t.mock.method(app, "trialEnvOptions", (trialId: ConversationId) =>
        trialId === id
            ? { bot: { id: "trial", name: "Trial Bot", role: "Worker", kind: "computer" } }
            : undefined,
    );
    const notice = t.mock.method(app, "notice");
    const { beforeTool, afterTool } = createRepeatGuard(app).hooks![1]!.handlers as ToolHooks;
    const call = fauxToolCall("read", { path: "missing.txt" });
    const error = { isError: true, output: [fauxText("not found")] };

    for (let taskId = 1; taskId <= MAX_IDENTICAL_FAILING; taskId++) {
        const api = { conversationId: id, taskId } as HookApi;
        const bareApi = { ...api, conversationId: minimal };
        const decision = await beforeTool(call, api, context);

        if (taskId === MAX_IDENTICAL_FAILING) {
            assert.match(decision?.block ?? "", /failed each time/);
        } else {
            assert.equal(decision, undefined);
            await afterTool(call, error, api, context);
        }

        assert.equal(await beforeTool(call, bareApi, context), undefined);
        await afterTool(call, error, bareApi, context);
    }

    assert.equal(notice.mock.callCount(), 0);
});
