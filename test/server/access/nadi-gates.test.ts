// B1-pilot + GATE (P1 server): Host gate runner safety/bounds, decide-persist-act across restarts,
// pending wake promotion/failure/busy, webhook claim/dedupe/rate-limit/admission, routine create
// receipts/caps/sidebar projection, and owner-only permissions.
import {
    type App,
    cleanUp,
    context,
    home,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { gateLimits } from "../../../src/server/access/gates.ts";
import { defaultLimit } from "../../../src/server/runtime/limits.ts";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, UsageDoc } from "@earendil-works/pi-durable";
import { HooksDoc, ScheduleDoc, SessionsDoc } from "../../../src/server/storage/docs.ts";
import {
    checkGateScript,
    forbiddenGateRoots,
    GATE_CONTEXT_OPEN,
    runGate,
} from "../../../src/server/access/gates.ts";
import { hostWorkspacesDir } from "../../../src/server/nadi/computer/computer.ts";
import { deliveryKeyOf } from "../../../src/server/triggers/hooks.ts";
import { createHandler } from "../../../src/server/http.ts";
import { requestFor, requestPerson } from "../../../src/server/sessions/submissions/requests.ts";

const holdFlag = join(work, "b1-hold.flag");

const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "user" && text.includes("HOLD_TURN")) {
        return fauxAssistantMessage(
            [
                fauxToolCall("bash", {
                    command: `while [ -e ${JSON.stringify(holdFlag)} ]; do sleep 0.05; done`,
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    if (text.includes("FORCE_ERROR")) {
        return fauxAssistantMessage([], { stopReason: "error", errorMessage: "Model boom" });
    }

    if (text.includes("FORCE_LENGTH")) {
        return fauxAssistantMessage([fauxText("cut short")], { stopReason: "length" });
    }

    return fauxAssistantMessage([fauxText(`ok: ${text}`)]);
};

const model = scriptedModel(route);
const dataDir = join(root, "b1-gates-data");
let app: App;
let server: Server;
let base: string;
let clockOffset = 0;

function later(minutes: number): void {
    clockOffset += minutes * 60_000;
    app.harness.resume();
}

function writeGate(dir: string, name: string, body: string, mode = 0o700): string {
    const gatesDir = join(dir, "gates");

    mkdirSync(gatesDir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    chmodSync(gatesDir, 0o700);
    const file = join(gatesDir, name);

    writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode });
    chmodSync(file, mode);

    return file;
}

async function restart(advanceMs = 0): Promise<void> {
    clockOffset += advanceMs;
    server?.close();
    await app?.close();
    app = await openApp(model, dataDir, () => Date.now() + clockOffset);
    app.schedules.gateTimeoutMs = 2_000;
    app.hooks.gateTimeoutMs = 2_000;
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function apiJson(
    path: string,
    {
        method = "GET",
        body,
        cookie = `pocket_auth=${encodeURIComponent(app.config.ownerToken)}`,
    }: { method?: string; body?: unknown; cookie?: string } = {},
) {
    const headers: Record<string, string> = {};

    if (method !== "GET") {
        headers["x-pocket"] = "1";
    }

    if (body !== undefined) {
        headers["content-type"] = "application/json";
    }

    if (cookie !== undefined) {
        headers.cookie = cookie;
    }

    const res = await fetch(`${base}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();

    return {
        status: res.status,
        headers: res.headers,
        body: text === "" ? null : JSON.parse(text),
    };
}

before(async () => {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    await restart(0);
});

after(async () => {
    server?.close();
    await app?.close();
    cleanUp();
});

function writeDecisionGate(dir: string) {
    writeGate(
        dir,
        "decide",
        `const fs = require("node:fs");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const map = {
    skip: () => process.stdout.write(JSON.stringify({ wake: false, state: { n: 1 } })),
    "bad-json": () => { process.stderr.write("SECRET_STDERR\\n"); process.stdout.write("not json"); },
    "extra-key": () => process.stdout.write(JSON.stringify({ wake: true, bogus: 1 })),
    "big-out": () => process.stdout.write("x".repeat(1100000)),
    "object-context": () => process.stdout.write(JSON.stringify({ wake: true, context: { items: ["a"] } })),
    "long-context": () => process.stdout.write(JSON.stringify({ wake: true, context: "HEAD" + "x".repeat(90000) + "TAIL" })),
    "number-context": () => process.stdout.write(JSON.stringify({ wake: true, context: 7 })),
    "big-state": () => process.stdout.write(JSON.stringify({ wake: false, state: { pad: "a".repeat(20000) } })),
    env: () => process.stdout.write(JSON.stringify({ wake: true, context: Object.keys(process.env).sort().join(",") })),
    exit7: () => { process.stderr.write("PRIVATE_ERR\\n"); process.exit(7); },
};
(map[input.event.name] || (() => process.stdout.write(JSON.stringify({ wake: true, context: "hi", state: { n: 2 } }))))();`,
    );
}

test("gate runner: wake/skip/error, bounds, stderr logging and scrubbed env", async () => {
    const dir = join(root, "gate-unit-data");

    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const opts = { dataDir: dir, home };

    writeDecisionGate(dir);

    const wake = await runGate({
        ...opts,
        name: "decide",
        state: null,
        event: { kind: "schedule", name: "wake", at: 1 },
    });

    assert.equal(wake.outcome, "woke");
    assert.deepEqual(wake.state, { n: 2 });
    const skip = await runGate({
        ...opts,
        name: "decide",
        state: null,
        event: { kind: "schedule", name: "skip", at: 2 },
    });

    assert.equal(skip.outcome, "skipped");
    assert.deepEqual(skip.state, { n: 1 });
    const logged: string[] = [];
    const badExit = await runGate({
        ...opts,
        name: "decide",
        state: null,
        event: { kind: "schedule", name: "exit7", at: 3 },
        log: (l) => logged.push(l),
    });

    assert.deepEqual(badExit, {
        outcome: "error",
        reason: "exit 7",
        stdout: "",
        stderr: "PRIVATE_ERR",
    });
    assert.ok(logged.some((line) => line.includes("PRIVATE_ERR")));

    for (const name of ["bad-json", "extra-key", "big-out", "big-state", "number-context"]) {
        const result = await runGate({
            ...opts,
            name: "decide",
            state: null,
            event: { kind: "schedule", name, at: 4 },
            limits: gateLimits((key) => (key === "gateStateBytes" ? 16 * 1024 : defaultLimit(key))),
        });

        assert.equal(result.outcome, "error");
        assert.equal(result.reason, "invalid output");
    }

    const asContext = async (name: string) => {
        const result = await runGate({
            ...opts,
            name: "decide",
            state: null,
            event: { kind: "schedule", name, at: 5 },
            limits: gateLimits((key) => (key === "gateContextChars" ? 50_000 : defaultLimit(key))),
        });

        assert.equal(result.outcome, "woke");

        return result.outcome === "woke" ? result.context! : "";
    };

    assert.deepEqual(JSON.parse(await asContext("object-context")), { items: ["a"] });

    const long = await asContext("long-context");

    assert.ok(long.length <= 50_000 && long.startsWith("HEAD") && long.endsWith("TAIL"));
    assert.match(long, /\[… \d+ characters left out …\]/);

    process.env.NOID_TEST_GATE_SECRET = "must-not-leak";

    try {
        const envRes = await runGate({
            ...opts,
            name: "decide",
            state: null,
            event: { kind: "schedule", name: "env", at: 5 },
        });

        assert.equal(envRes.outcome, "woke");
        assert.equal(envRes.context, "HOME,LANG,PATH");
    } finally {
        delete process.env.NOID_TEST_GATE_SECRET;
    }
});

test("gate runner: timeout kills process group and rejects unsafe paths/modes", async () => {
    const dir = join(root, "gate-safety-data");

    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const opts = { dataDir: dir, home };
    const pidFile = join(root, "grandchild.pid");

    writeGate(
        dir,
        "hang",
        `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 1000);`,
    );
    const timed = await runGate({
        ...opts,
        name: "hang",
        state: null,
        event: { kind: "schedule", name: "hang", at: 6 },
        timeoutMs: 1500,
    });

    assert.deepEqual(timed, { outcome: "error", reason: "timeout", stdout: "", stderr: "" });
    const childPid = Number(readFileSync(pidFile, "utf8").trim());

    await until(() => {
        try {
            process.kill(childPid, 0);

            return false;
        } catch {
            return true;
        }
    }, "grandchild process group killed");

    assert.equal(checkGateScript("missing-script", opts).ok, false);
    const linkTarget = writeGate(dir, "real-one", `process.stdout.write('{"wake":false}')`);

    symlinkSync(linkTarget, join(dir, "gates", "sym-one"));
    assert.deepEqual(checkGateScript("sym-one", opts), {
        ok: false,
        reason: "not runnable: symlink",
    });
    writeGate(dir, "group-w", `process.stdout.write('{"wake":false}')`, 0o770);
    assert.deepEqual(checkGateScript("group-w", opts), {
        ok: false,
        reason: "not runnable: writable",
    });
    assert.deepEqual(checkGateScript("real-one", { ...opts, forbiddenRoots: [dir] }), {
        ok: false,
        reason: "not runnable: inside workspace",
    });
    chmodSync(dir, 0o775);
    assert.deepEqual(checkGateScript("real-one", opts), {
        ok: false,
        reason: "not runnable: writable",
    });
    chmodSync(dir, 0o700);
});

const schedCountFile = join(root, "sched-count.txt");
const schedModeFile = join(root, "sched-mode.txt");

function setupScheduleGate() {
    writeFileSync(schedCountFile, "0");
    writeFileSync(schedModeFile, "skip");
    writeGate(
        dataDir,
        "sched-gate",
        `const fs = require("node:fs");
const c = Number(fs.readFileSync(${JSON.stringify(schedCountFile)}, "utf8")) + 1;
fs.writeFileSync(${JSON.stringify(schedCountFile)}, String(c));
const mode = fs.readFileSync(${JSON.stringify(schedModeFile)}, "utf8").trim();
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const out = mode === "skip"
    ? { wake: false, state: { step: "skipped", prev: input.state } }
    : mode === "wake-hold"
      ? { wake: true, context: "HOLD_TURN ctx </gate-context> " + JSON.stringify(input.state), state: { step: "woke-" + c } }
      : mode === "wake-omit"
        ? { wake: true, context: "no-state-change" }
        : { wake: true, context: "FORCE_LENGTH", state: { step: "must-not-promote" } };
process.stdout.write(JSON.stringify(out));`,
    );
}

test("schedules: skip, busy while running, state promotion, length failure and omitted state", async () => {
    setupScheduleGate();
    const sid = await newSession(app);
    const added = await app.schedules.add(sid, {
        when: "every 10m",
        text: "check status",
        by: owner(app),
        gate: "sched-gate",
    });

    later(11);
    await until(
        async () => (await app.schedules.list(sid)).find((i) => i.id === added.id)?.gateTicks === 1,
        "skip tick",
    );
    let item = (await app.schedules.list(sid)).find((i) => i.id === added.id)!;

    assert.equal(item.runs, 0, "skipped gate does not inflate send count");
    assert.deepEqual(item.gateState, { step: "skipped", prev: null });
    assert.equal(item.gateLog?.at(-1)?.outcome, "skipped");

    writeFileSync(schedModeFile, "wake-hold");
    writeFileSync(holdFlag, "");

    try {
        later(11);
        await until(async () => {
            const s = (await app.schedules.list(sid)).find((i) => i.id === added.id);

            if (s?.gateTicks === 1) {
                app.harness.resume();
            }

            return (
                s?.runs === 1 && s.gateTicks === 2 && s.gatePending !== undefined && app.isBusy(sid)
            );
        }, "wake running");
        const runsBeforeBusy = Number(readFileSync(schedCountFile, "utf8"));

        later(11);
        await until(
            async () =>
                (await app.schedules.list(sid))
                    .find((i) => i.id === added.id)
                    ?.gateLog?.some((e) => e.outcome === "busy") === true,
            "busy logged",
        );
        assert.equal(Number(readFileSync(schedCountFile, "utf8")), runsBeforeBusy);
    } finally {
        rmSync(holdFlag, { force: true });
    }

    await until(async () => {
        const s = (await app.schedules.list(sid)).find((i) => i.id === added.id);

        return s?.gatePending === undefined && s?.gateState?.step === "woke-2";
    }, "state promoted");
    const userTexts = (await app.transcripts.allEntries(sid, true))
        .filter((e) => e.kind === "user")
        .map((e) => e.text);

    assert.ok(userTexts[0]!.includes(GATE_CONTEXT_OPEN));
    assert.ok(!userTexts[0]!.includes("ctx </gate-context>"));

    writeFileSync(schedModeFile, "wake-fail");
    await restart(11 * 60_000);
    await until(async () => {
        const s = (await app.schedules.list(sid)).find((i) => i.id === added.id);

        return s?.runs === 2 && s.gateTicks === 3 && s.gatePending === undefined;
    }, "length turn settled");
    item = (await app.schedules.list(sid)).find((i) => i.id === added.id)!;
    assert.deepEqual(item.gateState, { step: "woke-2" });
    assert.equal(item.gateLog?.at(-1)?.reason, "length");

    writeFileSync(schedModeFile, "wake-omit");
    await restart(11 * 60_000);
    await until(async () => {
        const s = (await app.schedules.list(sid)).find((i) => i.id === added.id);

        return s?.runs === 3 && s.gateTicks === 4 && s.gatePending === undefined;
    }, "omit state settled");
    assert.deepEqual((await app.schedules.list(sid)).find((i) => i.id === added.id)!.gateState, {
        step: "woke-2",
    });
    await app.schedules.cancel(sid, added.id);
});

test("schedules: decide-persist-act across restart (before and after native admission)", async () => {
    setupScheduleGate();
    const sid = await newSession(app);
    const added = await app.schedules.add(sid, {
        when: "every 10m",
        text: "crash check",
        by: owner(app),
        gate: "sched-gate",
    });
    const countBefore = Number(readFileSync(schedCountFile, "utf8"));

    await app.harness.commit(async (tx) => {
        const s = (await tx.doc(ScheduleDoc, sid)).items[added.id]!;
        const tickKey = String(s.gateTicks ?? 0);
        const reqId = requestFor(owner(app).id, `schedule-${String(s.taskId)}-g${tickKey}`);

        assert.equal(requestPerson(reqId)?.wrote, false);
        s.gateDecision = {
            key: tickKey,
            outcome: "wake",
            context: "persisted",
            proposedState: { step: "d1" },
            requestId: reqId,
            phase: "decided",
            at: app.now(),
        };
    }, context);
    await restart(11 * 60_000);
    await until(async () => {
        const s = (await app.schedules.list(sid)).find((i) => i.id === added.id);

        return s?.runs === 1 && s.gatePending === undefined;
    }, "persisted decision admitted");

    assert.equal(Number(readFileSync(schedCountFile, "utf8")), countBefore, "gate NOT re-run");
    let item = (await app.schedules.list(sid)).find((i) => i.id === added.id)!;

    assert.deepEqual(item.gateState, { step: "d1" });
    assert.equal(item.gateDecision?.phase, "admitted");
    assert.equal(requestPerson(item.history?.at(-1)?.requestId)?.wrote, false);

    // Crash after native admission: no second send, no second gate run.
    const sendsBefore = (await app.transcripts.allEntries(sid, true)).filter(
        (e) => e.kind === "user",
    ).length;
    const tickKey2 = String(item.gateTicks ?? 0);
    const reqId2 = requestFor(owner(app).id, `schedule-${String(item.taskId)}-g${tickKey2}`);

    await (await app.harness.conversation(sid, context))!.submit(
        { type: "input", content: "[scheduled] admitted", whenBusy: "followUp", requestId: reqId2 },
        context,
    );
    await app.harness.commit(async (tx) => {
        const s = (await tx.doc(ScheduleDoc, sid)).items[added.id]!;

        s.gateDecision = {
            key: tickKey2,
            outcome: "wake",
            proposedState: { step: "d2" },
            requestId: reqId2,
            phase: "decided",
            at: app.now(),
        };
    }, context);
    await restart(11 * 60_000);
    await until(async () => {
        const s = (await app.schedules.list(sid)).find((i) => i.id === added.id);

        return s?.runs === 2 && s.gatePending === undefined;
    }, "post-admission crash reconciled");

    assert.equal(Number(readFileSync(schedCountFile, "utf8")), countBefore);
    assert.equal(
        (await app.transcripts.allEntries(sid, true)).filter((e) => e.kind === "user").length,
        sendsBefore + 1,
    );
    item = (await app.schedules.list(sid)).find((i) => i.id === added.id)!;
    assert.deepEqual(item.gateState, { step: "d2" });
    assert.equal(item.gateDecision?.phase, "admitted");
    await app.schedules.cancel(sid, added.id);
});

const hookStdinDump = join(root, "hook-stdin.json");
const hookRunsFile = join(root, "hook-gate-runs.txt");

function setupHookGate() {
    writeFileSync(hookRunsFile, "0");
    writeGate(
        dataDir,
        "hook-gate",
        `const fs = require("node:fs");
const c = Number(fs.readFileSync(${JSON.stringify(hookRunsFile)}, "utf8")) + 1;
fs.writeFileSync(${JSON.stringify(hookRunsFile)}, String(c));
const raw = fs.readFileSync(0, "utf8");
fs.writeFileSync(${JSON.stringify(hookStdinDump)}, raw);
const action = JSON.parse(raw).event.payload?.action;
if (action === "slow") { setTimeout(() => process.stdout.write(JSON.stringify({ wake: false, state: { slow: c } })), 250); }
else if (action === "skip") { process.stdout.write(JSON.stringify({ wake: false, state: { seen: "skip" } })); }
else if (action === "err") { process.stderr.write("HOOK_STDERR_SECRET\\n"); process.exit(2); }
else if (action === "wake-hold") { process.stdout.write(JSON.stringify({ wake: true, context: "HOLD_TURN ctx", state: { seen: "wake" } })); }
else { process.stdout.write(JSON.stringify({ wake: true, context: "hook-ctx", state: { seen: "wake" } })); }`,
    );
}

const postToHook = (path: string, key: string, payload: object) =>
    fetch(`${base}${path}`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "idempotency-key": key,
            "x-custom-secret": "top-secret-header",
        },
        body: JSON.stringify(payload),
    });

test("webhooks: signed rejected, simultaneous dedupe, skip/error receipts, no header/secret/stderr leaks", async () => {
    setupHookGate();
    const sid = await newSession(app);
    const signedHook = await app.hooks.add(owner(app), sid, {
        name: "gh",
        instructions: "hi",
        signed: true,
    });

    assert.equal(
        (
            await apiJson(`/api/hooks/${signedHook.id}/gate`, {
                method: "PUT",
                body: { gate: "hook-gate" },
            })
        ).status,
        400,
    );
    const hook = await app.hooks.add(owner(app), sid, {
        name: "deploy",
        instructions: "check",
        gate: "hook-gate",
    });
    const [r1, r2] = await Promise.all([
        postToHook(hook.path, "dup-1", { action: "slow" }),
        postToHook(hook.path, "dup-1", { action: "slow" }),
    ]);

    assert.deepEqual([r1.status, r2.status].sort(), [202, 503]);
    assert.equal((r1.status === 503 ? r1 : r2).headers.get("retry-after"), "10");
    assert.equal(Number(readFileSync(hookRunsFile, "utf8")), 1);

    const dumped = readFileSync(hookStdinDump, "utf8");

    assert.ok(
        !dumped.includes("top-secret-header") &&
            !dumped.includes("dup-1") &&
            !dumped.includes(hook.path),
    );
    assert.equal((await postToHook(hook.path, "skip-1", { action: "skip" })).status, 202);
    const skipAgain = await postToHook(hook.path, "skip-1", { action: "skip" });

    assert.equal(skipAgain.status, 200);
    assert.match((await skipAgain.json()).message, /Already handled/i);
    assert.equal((await postToHook(hook.path, "err-1", { action: "err" })).status, 202);
    const errAgain = await postToHook(hook.path, "err-1", { action: "err" });

    assert.equal(errAgain.status, 200);
    assert.ok(
        !JSON.stringify(await app.harness.snapshot(HooksDoc, context)).includes(
            "HOOK_STDERR_SECRET",
        ),
    );
    const hookRow = (await apiJson("/api/hooks")).body.hooks.find(
        (h: { id: string }) => h.id === hook.id,
    );

    assert.equal(hookRow.gate, "hook-gate");
    assert.equal(hookRow.gateState, undefined);
    assert.equal(hookRow.gateReceipts, undefined);
    assert.equal(hookRow.gateClaim, undefined);
});

test("webhooks: a claim holds for the time it was given; one without a recorded expiry, a minute", async (t) => {
    setupHookGate();
    const shortened = app.hooks.gateTimeoutMs;

    app.hooks.gateTimeoutMs = undefined;
    t.after(() => {
        app.hooks.gateTimeoutMs = shortened;
    });
    const sid = await newSession(app);
    const hook = await app.hooks.add(owner(app), sid, { name: "claims", gate: "hook-gate" });

    const claim = async (name: string, expiresAt?: number) => {
        const key = deliveryKeyOf(hook.id, {
            headers: { "idempotency-key": name },
            body: Buffer.alloc(0),
        });

        await app.harness.commit(async (tx) => {
            (await tx.doc(HooksDoc)).items[hook.id]!.gateClaim = {
                key,
                at: app.now() - 61_000,
                ...(expiresAt === undefined ? {} : { expiresAt }),
            };
        }, context);

        return (await postToHook(hook.path, name, { action: "skip" })).status;
    };

    assert.equal(await claim("held", app.now() + 200_000), 503);
    assert.notEqual(await claim("legacy"), 503);
});

test("webhooks: busy refusal leaves no claim, stale claim takeover (>60s) and rate limit", async () => {
    setupHookGate();
    const sid = await newSession(app);
    const hook = await app.hooks.add(owner(app), sid, {
        name: "alerts",
        instructions: "check",
        gate: "hook-gate",
    });

    writeFileSync(holdFlag, "");

    try {
        assert.equal((await postToHook(hook.path, "wake-1", { action: "wake-hold" })).status, 202);
        await until(() => app.isBusy(sid), "hook wake-1 running");
        const busyRes = await postToHook(hook.path, "wake-2", { action: "wake" });

        assert.equal(busyRes.status, 503);
        assert.equal(busyRes.headers.get("retry-after"), "10");
        assert.equal(
            (await app.harness.snapshot(HooksDoc, context))!.items[hook.id]!.gateClaim,
            undefined,
        );
    } finally {
        rmSync(holdFlag, { force: true });
    }

    await until(
        async () =>
            (await app.harness.snapshot(HooksDoc, context))!.items[hook.id]!.gatePending ===
            undefined,
        "wake-1 settled",
    );
    assert.equal((await postToHook(hook.path, "wake-2", { action: "wake" })).status, 202);
    await until(
        async () =>
            (await app.harness.snapshot(HooksDoc, context))!.items[hook.id]!.gatePending ===
            undefined,
        "wake-2 settled",
    );

    const staleKey = deliveryKeyOf(hook.id, {
        headers: { "idempotency-key": "stale-delivery" },
        body: Buffer.alloc(0),
    });

    await app.harness.commit(async (tx) => {
        (await tx.doc(HooksDoc)).items[hook.id]!.gateClaim = {
            key: staleKey,
            at: app.now() - 61_000,
        };
    }, context);
    assert.equal((await postToHook(hook.path, "stale-delivery", { action: "wake" })).status, 202);
    await until(async () => {
        const h = (await app.harness.snapshot(HooksDoc, context))!.items[hook.id]!;

        return h.gatePending === undefined && h.gateClaim === undefined;
    }, "stale claim taken over");

    let hit429 = false;

    for (let i = 0; i < 32; i++) {
        if ((await postToHook(hook.path, `flood-${i}`, { action: "skip" })).status === 429) {
            hit429 = true;
            break;
        }
    }

    assert.equal(hit429, true);
    const runsAtLimit = Number(readFileSync(hookRunsFile, "utf8"));

    assert.equal((await postToHook(hook.path, "over-limit", { action: "skip" })).status, 429);
    assert.equal(Number(readFileSync(hookRunsFile, "utf8")), runsAtLimit);
    assert.equal(
        (await app.harness.snapshot(HooksDoc, context))!.items[hook.id]!.gateClaim,
        undefined,
    );
});

test("routines API: idempotent attemptId, bad input arms nothing, token cap and sidebar list", async () => {
    writeGate(dataDir, "routine-gate", `process.stdout.write(JSON.stringify({ wake: false }))`);
    const bot = await app.bots.create(owner(app), {
        name: "ScoutBot",
        instructions: "Monitor.",
        kind: "host",
        folder: work,
    });
    const beforeCount = Object.keys(app.sessionCatalogue()).length;

    for (const bad of [
        { attemptId: "bad-1", bot: bot.id, text: "p", when: "every 1h", gate: "missing" },
        { attemptId: "bad-2", bot: bot.id, text: "p", when: "in 10m", gate: "routine-gate" },
        {
            attemptId: "bad-3",
            bot: bot.id,
            text: "p",
            when: "every 1h",
            budget: { unit: "tokens", limit: 0 },
        },
    ]) {
        assert.equal((await apiJson("/api/routines", { method: "POST", body: bad })).status, 400);
    }

    assert.equal(Object.keys(app.sessionCatalogue()).length, beforeCount);
    const payload = {
        attemptId: "smoke-attempt-1",
        bot: bot.id,
        title: "Daily Smoke",
        text: "Run daily smoke",
        when: "every day 9:00",
        gate: "routine-gate",
        budget: { unit: "tokens", limit: 1000 },
    };
    const c1 = await apiJson("/api/routines", { method: "POST", body: payload });
    const c2 = await apiJson("/api/routines", { method: "POST", body: payload });

    assert.equal(c1.status, 200);
    assert.equal(c1.body.sessionLink, `/s/${c1.body.sessionId}`);
    assert.equal(c2.body.sessionId, c1.body.sessionId);
    assert.equal(c2.body.schedule.id, c1.body.schedule.id);
    assert.equal(
        (await apiJson("/api/routines", { method: "POST", body: { ...payload, text: "Other" } }))
            .status,
        409,
    );

    const routineSid = c1.body.sessionId as unknown as ConversationId;

    assert.equal(app.sessionMeta(routineSid)?.routine, c1.body.schedule.id);
    assert.ok(
        (await apiJson("/api/routines")).body.cron.some(
            (r: { sessionId: number }) => r.sessionId === c1.body.sessionId,
        ),
    );

    await app.harness.commit(async (tx) => {
        (await tx.doc(UsageDoc, routineSid)).models["faux/faux-1"] = {
            input: 600,
            output: 500,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 1100,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
    }, context);
    assert.match(app.spend.heldBack(routineSid) ?? "", /1,000 token spend limit/);
    await app.schedules.cancel(routineSid, c1.body.schedule.id);
    assert.equal((await apiJson("/api/routines", { method: "POST", body: payload })).status, 410);
    assert.equal((await app.schedules.list(routineSid)).length, 0);
});

test("permissions: owner Run now works on gated rows, tools cannot set/cancel, guests refused", async () => {
    writeGate(dataDir, "perm-gate", `process.stdout.write(JSON.stringify({ wake: false }))`);
    const sharedSid = await newSession(app);
    const sharedSched = await app.schedules.add(sharedSid, {
        when: "every 1h",
        text: "shared gated",
        by: owner(app),
        gate: "perm-gate",
    });
    const ungatedRepeat = await app.schedules.add(sharedSid, {
        when: "every 2h",
        text: "agent repeat",
        requestedBy: owner(app).id,
    });

    const oneShotChat = await app.schedules.add(sharedSid, {
        when: "in 2h",
        text: "one-shot follow-up",
        requestedBy: owner(app).id,
    });
    const listRes = (await apiJson("/api/routines")).body;

    assert.ok(
        listRes.schedules.some((r: { scheduleId: string }) => r.scheduleId === ungatedRepeat.id),
        "ordinary repeating schedules appear in Routines -> Schedules",
    );
    assert.ok(
        listRes.schedules.some((r: { scheduleId: string }) => r.scheduleId === oneShotChat.id),
        "one-shot in-session schedules appear in Routines -> Schedules",
    );
    assert.equal(
        listRes.cron.some((r: { scheduleId: string }) => r.scheduleId === ungatedRepeat.id),
        false,
        "in-session schedules do not duplicate into Cron",
    );
    // Archived bot chat (chatArchived) and schedules on a routine home or per-run chat stay out of Schedules.
    const archivedBotChat = await newSession(app);

    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(SessionsDoc);

        doc.items[String(archivedBotChat)]!.chatArchived = true;
    }, context);
    const archivedSched = await app.schedules.add(archivedBotChat, {
        when: "in 2h",
        text: "hidden archived bot schedule",
        requestedBy: owner(app).id,
    });
    const perRunChat = await newSession(app);

    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(SessionsDoc);

        doc.items[String(perRunChat)]!.routineRun = {
            home: Number(sharedSid),
            schedule: "r1",
            key: "k1",
            admitted: true,
        };
    }, context);
    const perRunSched = await app.schedules.add(perRunChat, {
        when: "in 2h",
        text: "hidden per-run follow-up",
        requestedBy: owner(app).id,
    });
    const filteredList = (await apiJson("/api/routines")).body;

    assert.equal(
        filteredList.schedules.some(
            (r: { scheduleId: string }) => r.scheduleId === archivedSched.id,
        ),
        false,
        "chatArchived bot sessions stay out of Schedules",
    );
    assert.equal(
        filteredList.schedules.some((r: { scheduleId: string }) => r.scheduleId === perRunSched.id),
        false,
        "routineRun per-run chats stay out of Schedules",
    );
    await app.schedules.cancel(perRunChat, perRunSched.id);
    await app.schedules.cancel(archivedBotChat, archivedSched.id);
    await app.schedules.cancel(sharedSid, oneShotChat.id);
    await app.schedules.cancel(sharedSid, ungatedRepeat.id);

    const ownerRun = await apiJson(`/api/c/${String(sharedSid)}/schedules/${sharedSched.id}/run`, {
        method: "POST",
    });

    assert.equal(ownerRun.status, 200);
    await until(
        async () =>
            (await app.schedules.list(sharedSid)).find((i) => i.id === sharedSched.id)
                ?.gatePending === undefined,
        "manual run settled",
    );
    const afterManual = (await app.schedules.list(sharedSid)).find((i) => i.id === sharedSched.id)!;

    assert.equal(afterManual.gateLog?.at(-1)?.reason, "manual run");
    assert.equal(afterManual.gateState, undefined);
    assert.equal(requestPerson(afterManual.history?.at(-1)?.requestId)?.wrote, false);

    await assert.rejects(
        () => app.schedules.cancel(sharedSid, sharedSched.id, { fromTool: true }),
        /Only the owner can cancel a gated schedule/,
    );
    const schedTool = app.registeredTools().find(({ tool }) => tool.name === "schedule")!.tool;

    await assert.rejects(
        () =>
            (schedTool.execute as (args: unknown, api: unknown) => Promise<unknown>)(
                { action: "add", when: "every 1h", message: "x", gate: "perm-gate" },
                { conversationId: sharedSid, taskId: 1, callId: "c1" },
            ),
        /Tools cannot set or modify schedule gates/,
    );

    const { token: guestToken } = app.config.addUser("Guest", "guest", [String(sharedSid)]);
    const guestCookie = `pocket_auth=${encodeURIComponent(guestToken)}`;

    assert.equal((await apiJson("/api/gates", { cookie: guestCookie })).status, 403);
    assert.equal((await apiJson("/api/routines", { cookie: guestCookie })).status, 403);
    const prefix = `/api/c/${String(sharedSid)}/schedules`;
    const gated = `${prefix}/${sharedSched.id}`;
    const guestRequests = [
        { path: `${gated}/run`, method: "POST" },
        { path: `${gated}/gate`, method: "PUT", body: { gate: null } },
        { path: `${gated}/cancel`, method: "POST" },
        { path: prefix, method: "POST", body: { when: "every 1h test", gate: "perm-gate" } },
    ];

    for (const { path, method, body } of guestRequests) {
        const result = await apiJson(path, { method, cookie: guestCookie, body });

        assert.equal(result.status, 403, `${method} ${path}`);
    }

    await app.schedules.cancel(sharedSid, sharedSched.id);
});

test("schedules: cancelling while gate runs signals process group before timeout", async () => {
    const pidFile = join(root, "cancel-gate-grandchild.pid");

    rmSync(pidFile, { force: true });
    writeGate(
        dataDir,
        "cancel-hang",
        `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 1000);`,
    );
    app.schedules.gateTimeoutMs = 15_000;
    const sid = await newSession(app);

    try {
        const added = await app.schedules.add(sid, {
            when: "every 10m",
            text: "cancel hang",
            by: owner(app),
            gate: "cancel-hang",
        });

        later(11);
        await until(() => {
            try {
                return Number(readFileSync(pidFile, "utf8").trim()) > 0;
            } catch {
                return false;
            }
        }, "hanging gate started");
        const childPid = Number(readFileSync(pidFile, "utf8").trim());
        const startedCancel = Date.now();

        await app.schedules.cancel(sid, added.id);
        await until(() => {
            try {
                process.kill(childPid, 0);

                return false;
            } catch {
                return true;
            }
        }, "cancelled gate process group killed");
        assert.ok(Date.now() - startedCancel < 5_000, "killed promptly, not by 15s timeout");
    } finally {
        app.schedules.gateTimeoutMs = 2_000;
    }
});

const altRunsFile = join(root, "alt-gate-runs.txt");

function setupAltGate() {
    writeFileSync(altRunsFile, "0");
    writeGate(
        dataDir,
        "alt-gate",
        `const fs = require("node:fs");
const c = Number(fs.readFileSync(${JSON.stringify(altRunsFile)}, "utf8")) + 1;
fs.writeFileSync(${JSON.stringify(altRunsFile)}, String(c));
process.stdout.write(JSON.stringify({ wake: false, state: { alt: c } }));`,
    );
}

test("schedules: gate replacement keeps active pending wake and discards old proposed state", async () => {
    setupScheduleGate();
    setupAltGate();
    const sid = await newSession(app);
    const sched = await app.schedules.add(sid, {
        when: "every 10m",
        text: "replace check",
        by: owner(app),
        gate: "sched-gate",
    });

    writeFileSync(schedModeFile, "wake-hold");
    writeFileSync(holdFlag, "");

    try {
        later(11);
        await until(
            async () =>
                (await app.schedules.list(sid)).find((i) => i.id === sched.id)?.gatePending !==
                undefined,
            "schedule wake active",
        );
        assert.equal(
            (
                await apiJson(`/api/c/${String(sid)}/schedules/${sched.id}/gate`, {
                    method: "PUT",
                    body: { gate: "alt-gate" },
                })
            ).status,
            200,
        );
        later(11);
        await until(
            async () =>
                (await app.schedules.list(sid))
                    .find((i) => i.id === sched.id)
                    ?.gateLog?.some((e) => e.outcome === "busy") === true,
            "replaced schedule still busy",
        );
        assert.equal(Number(readFileSync(altRunsFile, "utf8")), 0);
    } finally {
        rmSync(holdFlag, { force: true });
    }

    await until(
        async () =>
            (await app.schedules.list(sid)).find((i) => i.id === sched.id)?.gatePending ===
            undefined,
        "schedule wake settled",
    );
    assert.equal(
        (await app.schedules.list(sid)).find((i) => i.id === sched.id)?.gateState,
        undefined,
    );
    await app.schedules.cancel(sid, sched.id);
});

test("webhooks: gate replacement keeps active pending wake and discards old proposed state", async () => {
    setupHookGate();
    setupAltGate();
    const sid = await newSession(app);
    const hook = await app.hooks.add(owner(app), sid, {
        name: "replace-hook",
        instructions: "check",
        gate: "hook-gate",
    });

    writeFileSync(holdFlag, "");

    try {
        assert.equal((await postToHook(hook.path, "rep-1", { action: "wake-hold" })).status, 202);
        await until(() => app.isBusy(sid), "hook wake active");
        assert.equal(
            (
                await apiJson(`/api/hooks/${hook.id}/gate`, {
                    method: "PUT",
                    body: { gate: "alt-gate" },
                })
            ).status,
            200,
        );
        assert.equal((await postToHook(hook.path, "rep-2", { action: "skip" })).status, 503);
        assert.equal(Number(readFileSync(altRunsFile, "utf8")), 0);
    } finally {
        rmSync(holdFlag, { force: true });
    }

    await until(
        async () =>
            (await app.harness.snapshot(HooksDoc, context))!.items[hook.id]!.gatePending ===
            undefined,
        "hook wake settled",
    );
    assert.equal(
        (await app.harness.snapshot(HooksDoc, context))!.items[hook.id]!.gateState,
        undefined,
    );
});

test("webhooks: crash recovery before and after native admission protects A from delivery B", async () => {
    setupHookGate();
    const sid = await newSession(app);
    const hook = await app.hooks.add(owner(app), sid, {
        name: "recover-hook",
        instructions: "check",
        gate: "hook-gate",
    });
    const keyA = deliveryKeyOf(hook.id, {
        headers: { "idempotency-key": "rec-A" },
        body: Buffer.alloc(0),
    });
    const reqA = requestFor(owner(app).id, keyA);
    const runs0 = Number(readFileSync(hookRunsFile, "utf8"));

    // Pre-admission crash: B gets 503, A resumes without re-running gate and promotes state.
    await app.harness.commit(async (tx) => {
        (await tx.doc(HooksDoc)).items[hook.id]!.gateDecision = {
            key: keyA,
            outcome: "wake",
            context: "from-A",
            proposedState: { from: "A" },
            requestId: reqA,
            phase: "decided",
            at: app.now(),
        };
    }, context);
    await restart(0);
    assert.equal((await postToHook(hook.path, "rec-B", { action: "skip" })).status, 503);
    assert.equal((await postToHook(hook.path, "rec-A", { action: "wake" })).status, 202);
    assert.equal(Number(readFileSync(hookRunsFile, "utf8")), runs0);
    await until(
        async () =>
            (await app.harness.snapshot(HooksDoc, context))!.items[hook.id]!.gatePending ===
            undefined,
        "A settled",
    );
    assert.deepEqual((await app.harness.snapshot(HooksDoc, context))!.items[hook.id]!.gateState, {
        from: "A",
    });

    // Post-admission crash: native submission exists for A2 without gatePending; B2 sees busy, then A2 state promotes.
    const keyA2 = deliveryKeyOf(hook.id, {
        headers: { "idempotency-key": "rec-A2" },
        body: Buffer.alloc(0),
    });
    const reqA2 = requestFor(owner(app).id, keyA2);

    writeFileSync(holdFlag, "");

    try {
        await (await app.harness.conversation(sid, context))!.submit(
            { type: "input", content: "HOLD_TURN from A2", whenBusy: "followUp", requestId: reqA2 },
            context,
        );
        await app.harness.commit(async (tx) => {
            (await tx.doc(HooksDoc)).items[hook.id]!.gateDecision = {
                key: keyA2,
                outcome: "wake",
                proposedState: { from: "A2" },
                requestId: reqA2,
                phase: "decided",
                at: app.now(),
            };
        }, context);
        await restart(0);
        await until(() => app.isBusy(sid), "A2 running after restart");
        assert.equal((await postToHook(hook.path, "rec-B2", { action: "skip" })).status, 503);
        assert.equal(Number(readFileSync(hookRunsFile, "utf8")), runs0);
    } finally {
        rmSync(holdFlag, { force: true });
    }

    await until(
        async () =>
            (await app.harness.snapshot(HooksDoc, context))!.items[hook.id]!.gatePending ===
            undefined,
        "A2 settled",
    );
    assert.deepEqual((await app.harness.snapshot(HooksDoc, context))!.items[hook.id]!.gateState, {
        from: "A2",
    });
    assert.equal((await postToHook(hook.path, "rec-A2", { action: "wake" })).status, 200);
});

test("webhooks: admission refusal records terminal receipt and consumes hourly gate quota", async () => {
    setupHookGate();
    const sid = await newSession(app);
    const hook = await app.hooks.add(owner(app), sid, {
        name: "refuse-hook",
        instructions: "check",
        gate: "hook-gate",
    });

    await app.spend.setSessionBudget(owner(app), sid, 0.01);
    await app.harness.commit(async (tx) => {
        (await tx.doc(UsageDoc, sid)).models["faux/faux-1"] = {
            input: 10,
            output: 10,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 20,
            cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 },
        };
    }, context);

    assert.equal((await postToHook(hook.path, "ref-1", { action: "wake" })).status, 409);
    const afterFirst = Number(readFileSync(hookRunsFile, "utf8"));
    const retrySame = await postToHook(hook.path, "ref-1", { action: "wake" });

    assert.equal(retrySame.status, 200);
    assert.equal(Number(readFileSync(hookRunsFile, "utf8")), afterFirst);

    let hit429 = false;

    for (let i = 0; i < 31; i++) {
        if ((await postToHook(hook.path, `ref-flood-${i}`, { action: "wake" })).status === 429) {
            hit429 = true;
            break;
        }
    }

    assert.equal(hit429, true);
    assert.equal(Number(readFileSync(hookRunsFile, "utf8")), 30);
});

test("Om schedules and webhooks execute their gate scripts", async () => {
    setupScheduleGate();
    setupHookGate();
    const sid = await app.bots.ensureMainBot();
    const user = owner(app);

    await app.commands.configure(sid, user, { model: { provider: "faux", modelId: "faux-1" } });
    const added = await app.schedules.add(sid, {
        when: "every 10m",
        text: "check status",
        by: user,
        gate: "sched-gate",
    });
    const hook = await app.hooks.add(user, sid, { name: "Om gate", gate: "hook-gate" });

    const schedule = async () =>
        (await app.schedules.list(sid)).find((item) => item.id === added.id);

    const accepted = await postToHook(hook.path, "same-delivery", { action: "wake" });

    assert.equal(accepted.status, 202);
    assert.equal((await accepted.json()).message, "Sent to Pi.");
    assert.equal(readFileSync(hookRunsFile, "utf8"), "1");
    await app.harness.waitForIdle(context);
    later(11);
    await until(async () => (await schedule())?.gateTicks === 1, "working Om's gated tick");
    assert.equal(readFileSync(schedCountFile, "utf8"), "1");
    await app.schedules.cancel(sid, added.id);
});

test("forbiddenGateRoots unconditionally includes ~/Nadi/computer and retains last verified active Computer binds after draft removal", (t) => {
    const activeOnly = join(root, "active-bind-before-recreate");
    const savedBind = join(root, "saved-bind");

    mkdirSync(activeOnly, { recursive: true });
    mkdirSync(savedBind, { recursive: true });
    app.config.saveComputerBinds(app.config.computerBinds.revision, [
        { source: savedBind, target: "/mnt/saved", mode: "ro" },
    ]);
    t.mock.method(app.computer, "lastActiveBindMounts", () => [
        { source: activeOnly, target: "/mnt/active", mode: "rw" as const },
    ]);

    const roots = forbiddenGateRoots(app);

    assert.ok(roots.includes(hostWorkspacesDir(app.home)), "unconditional ~/Nadi/computer root");
    assert.ok(roots.includes(savedBind), "saved bind source");
    assert.ok(roots.includes(activeOnly), "active bind retained even after draft change");
});
