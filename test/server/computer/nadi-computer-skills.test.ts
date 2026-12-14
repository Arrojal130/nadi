// One claimed environment, with a separate fixture filesystem even where the host has the same path.
import {
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, relative } from "node:path";
import { after, test } from "node:test";
import { withAbortSignal } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, PromptInput, SubmissionId } from "@earendil-works/pi-durable";
import { FileError, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import createPrompt from "../../../src/server/extensions/prompt.ts";
import type { NadiHost } from "../../../src/server/extension-runtime/host.ts";
import { createHandler } from "../../../src/server/http.ts";
import { ComputerSkills } from "../../../src/server/nadi/skills/computer-skills.ts";

const backing = join(root, "c3-files");
const remote = (path: string) => join(backing, path);
const claimed = join(work, "claimed");
const project = `${claimed}/.pi/skills/sample/SKILL.md`;
const shared = "/opt/skills/sample/SKILL.md";

const put = (file: string, content: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
};

const skill = (name: string, origin: string, disabled = false) =>
    `---\nname: ${name}\ndescription: ${origin} description\ndisable-model-invocation: ${disabled}\n---\n${origin} body\n`;

after(cleanUp);

test("an already-cancelled prompt does not start a shared computer skill scan", async (t) => {
    let scans = 0;
    const env = new NodeExecutionEnv({ cwd: backing });
    const resources = new ComputerSkills().resources(env, claimed);
    const cancelled = withAbortSignal(AbortSignal.abort(), context);

    t.mock.method(env, "openDirReader", async () => {
        scans++;

        return { ok: false as const, error: new FileError("not_found", "No skill folder") };
    });

    await assert.rejects(resources.skills(cancelled), { name: "AbortError" });
    assert.equal(scans, 0);
    assert.deepEqual(await resources.skills(), []);
});

test("the prompt fails closed without the computer environment or if its folder already changed", async () => {
    let onHost = false;
    const host: Pick<NadiHost, "onHost" | "cwdOf" | "skills" | "computerResources"> = {
        onHost: () => onHost,
        cwdOf: () => (onHost ? work : claimed),
        skills: () => assert.fail("host skill lookup"),
        computerResources: () => assert.fail("looked up an uncaptured environment"),
    };
    const { sections } = createPrompt(host as NadiHost);
    const missing = { agent: { cwd: claimed }, env: undefined } as PromptInput;
    const render = (key: string, input: PromptInput) =>
        sections!.find((section) => section.key === key)!.render(input, context);

    assert.match(
        String(await render("project_context", missing)),
        /project context is unavailable/,
    );
    onHost = true;
    assert.match(String(await render("skills", missing)), /computer's skills are unavailable/);
    const mismatched = { ...missing, env: new NodeExecutionEnv({ cwd: claimed }) };

    assert.equal(await render("nadi_docs", mismatched), undefined);
    assert.match(String(await render("skills", mismatched)), /computer's skills are unavailable/);
});

test("computer skill discovery, prompt and submit stay in the claimed environment", async (t) => {
    const now = Date.now;
    let clockOffset = 0;
    let beforeRead: (() => Promise<void>) | undefined;
    let failed = false;
    let received = "";
    let prompt = "";

    t.mock.method(Date, "now", () => now() + clockOffset);
    const app = await openApp(
        scriptedModel((request) => {
            received = lastText(request).text;
            prompt = JSON.stringify(request);

            return fauxAssistantMessage([fauxText(`echo: ${received}`)]);
        }),
    );
    const disk = new NodeExecutionEnv({ cwd: backing });
    const noFiles = () => ({
        ok: false as const,
        error: new FileError("unknown", "private computer connection details"),
    });
    const fixtureEnv = (cwd: string) =>
        ({
            id: "c3-fixture",
            cwd,
            createDir: (path, options, ctx) => disk.createDir(remote(path), options, ctx),
            fileInfo: (path, ctx) =>
                failed ? Promise.resolve(noFiles()) : disk.fileInfo(remote(path), ctx),
            readTextFile: (path, ctx) => disk.readTextFile(remote(path), ctx),
            canonicalPath: async (path, ctx) => {
                const real = await disk.canonicalPath(remote(path), ctx);

                return real.ok ? { ok: true, value: `/${relative(backing, real.value)}` } : real;
            },
            openBinaryReader: async (path, options, ctx) => {
                await beforeRead?.();

                return disk.openBinaryReader(remote(path), options, ctx);
            },
            openDirReader: async (path, ctx) => {
                const opened = failed ? noFiles() : await disk.openDirReader(remote(path), ctx);

                if (!opened.ok) {
                    return opened;
                }

                const dir = opened.value;

                return {
                    ok: true,
                    value: {
                        close: (ctx) => dir.close(ctx),
                        next: async (size, ctx) => {
                            const page = await dir.next(size, ctx);

                            if (page.ok) {
                                page.value.entries = page.value.entries.map((entry) => ({
                                    ...entry,
                                    path: join(path, entry.name),
                                }));
                            }

                            return page;
                        },
                    },
                };
            },
        }) satisfies Partial<ExecutionEnv> as ExecutionEnv;

    t.mock.method(app.computer, "env", fixtureEnv);
    const stop = app.provideEnvironment({
        claims: (cwd) => cwd.startsWith(claimed),
        env: fixtureEnv,
    });
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    t.after(async () => {
        server.closeAllConnections();
        server.close();
        stop();
        await app.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const agentDir = process.env.PI_CODING_AGENT_DIR!;

    put(join(agentDir, "skills/sample/SKILL.md"), skill("sample", "host"));
    put(join(agentDir, "skills/host-only/SKILL.md"), skill("host-only", "host only"));
    put(join(agentDir, "AGENTS.md"), "host agent context marker");
    put(join(agentDir, "prompts/global-template.md"), "global template");
    put(join(claimed, ".pi/prompts/host-project.md"), "host project template");
    put(remote(`${claimed}/AGENTS.md`), "computer agent context marker");
    put(remote(project), skill("sample", "project"));
    put(remote(shared), skill("sample", "shared", true));
    put(remote("/opt/noid/private.md"), skill("reserved", "reserved"));
    symlinkSync(remote("/opt/noid/private.md"), remote("/opt/skills/reserved.md"));
    const id = await newSession(app, claimed);
    const host = await newSession(app);
    const reader = app.config.addUser("Reader", "viewer", [String(id)]);
    const request = (path: string, body?: object, token = app.config.ownerToken) =>
        fetch(`http://127.0.0.1:${port}/api/${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    const call = (session: ConversationId, action: string, text?: string, token?: string) =>
        request(
            `c/${session}/${action}`,
            text === undefined ? undefined : { text, requestId: crypto.randomUUID() },
            token,
        );

    const send = async (session: ConversationId, text: string) => {
        const response = await call(session, "submit", text);

        assert.ok(response.ok, response.ok ? "ok" : await response.text());
        const { submissionId } = (await response.json()) as { submissionId: SubmissionId };

        await (await app.harness.submission(submissionId, context))!.wait(context);
    };

    const refused = async (response: Response, status: number, message: RegExp) => {
        assert.equal(response.status, status);
        assert.match(await response.text(), message);
    };

    const trustError = /Project trust is for folders on this machine/;

    await refused(await call(id, "trust"), 409, trustError);
    await refused(await request(`c/${id}/trust`, { choice: "trust" }), 409, trustError);
    assert.equal((await call(host, "trust")).status, 200);
    assert.ok(!existsSync(join(agentDir, "trust.json")));
    assert.deepEqual(await (await call(id, "prompts", undefined, reader.token)).json(), [
        { name: "global-template", description: "global template" },
        {
            name: "skill:sample",
            description: "project description",
            argumentHint: "[what to do]",
            skill: true,
        },
    ]);
    await refused(await call(id, "submit", "/skill:sample hi", reader.token), 403, /not steer/);
    await send(id, "/skill:sample hi");
    await checkPromptSources(await request(`sessions/${id}/prompt-sources`), received, prompt);

    // The original catalogue is cached; add the second fixture and advance its clock.
    clockOffset += 31_000;
    await checkProfileSkills(app, call, send, () => prompt);

    rmSync(remote(project));
    await refused(await call(id, "submit", "/skill:sample"), 409, /Could not read/);
    clockOffset += 31_000;
    const next = await newSession(app, claimed);

    await send(next, "/skill:sample hi");
    assert.match(received, /location="\/opt\/skills\/sample\/SKILL.md"/);
    assert.match(received, /shared body/);
    assert.doesNotMatch(prompt, /shared description/);
    await checkLiveComputerTools(app, request, send, () => received);
    await send(host, "/skill:sample hi");
    assert.match(received, /host body/);
    const state = app.agentState.bind(app);
    const move = t.mock.method(app, "agentState", async (session: ConversationId) => {
        move.mock.restore();
        await app.commands.configure(host, owner(app), { cwd: `${claimed}/from-host` });

        return state(session);
    });

    await refused(
        await call(host, "submit", "/skill:sample hi"),
        409,
        /session changed while its skill loaded/,
    );
    assert.ok(!existsSync(remote(`${claimed}/from-host/uploads`)));
    await refused(await call(id, "submit", "/skill:host-only"), 400, /not found on the computer/);
    put(remote(shared), skill("sample", "oversized") + "x".repeat(256 * 1024));
    await refused(await call(id, "submit", "/skill:sample"), 409, /256 KB/);

    put(remote(shared), skill("sample", "changed"));
    const sender = app.config.addUser("Sender", "guest", [String(id)]);

    beforeRead = async () => {
        app.config.updateUser(sender.user.id, { role: "viewer" });
    };

    await refused(
        await call(id, "submit", "/skill:sample", sender.token),
        409,
        /session changed while its skill loaded/,
    );

    beforeRead = async () => {
        beforeRead = undefined;
        await app.commands.configure(id, owner(app), { cwd: `${claimed}/moved` });
    };

    await refused(
        await call(id, "submit", "/skill:sample"),
        409,
        /session changed while its skill loaded/,
    );
    assert.equal(app.cwdOf(id), `${claimed}/moved`);
    assert.ok(
        !existsSync(remote(`${claimed}/moved/uploads`)),
        "refused expansion did no attachment I/O",
    );
    failed = true;
    await refused(await call(id, "prompts"), 503, /computer's skills are unavailable/);
    await refused(
        await call(id, "submit", "/skill:sample"),
        503,
        /computer's skills are unavailable/,
    );
    await say(app, id, "plain message while the computer is unavailable");
    assert.match(prompt, /computer's skills are unavailable/);
    assert.match(prompt, /computer's project context is unavailable/);
    assert.doesNotMatch(
        prompt,
        /host agent context marker|host description|oversized body|changed body/,
    );

    failed = false;
    const overflowing = remote(`${claimed}/moved/.pi/skills`);

    for (let n = 0; n < 501; n++) {
        put(join(overflowing, `.hidden-${n}`), "");
    }

    await refused(await call(id, "prompts"), 503, /computer's skills are unavailable/);
});

async function checkProfileSkills(
    app: import("../../helpers.ts").App,
    call: (id: ConversationId, route: string, text?: string) => Promise<Response>,
    send: (id: ConversationId, text: string) => Promise<void>,
    prompt: () => string,
) {
    put(remote("/opt/skills/other/SKILL.md"), skill("other", "other remote"));

    for (const [selected, denied] of [
        ["sample", "other"],
        ["other", "sample"],
    ] as const) {
        const { id: profile } = await app.bots.create(
            owner(app),
            { name: `Computer ${selected}` },
            `fixture-${selected}`,
            { skills: [selected] },
        );

        await app.commands.configure(profile, owner(app), { cwd: claimed });
        const entries = (await (await call(profile, "prompts")).json()) as {
            name: string;
            skill?: boolean;
        }[];

        assert.deepEqual(
            entries.filter(({ skill }) => skill).map(({ name }) => name),
            [`skill:${selected}`],
        );
        const refusal = await call(profile, "submit", `/skill:${denied}`);

        assert.equal(refusal.status, 403);
        assert.match(await refusal.text(), /not on this profile's list/);

        if (selected === "sample") {
            put(remote(project), skill("other", "replacement"));
            const renamed = await call(profile, "submit", "/skill:sample");

            assert.equal(renamed.status, 409);
            assert.match(await renamed.text(), /may have changed/);
            put(remote(project), skill("sample", "project"));
        }

        await send(profile, "show computer skills");
        assert.ok(
            prompt().includes(
                selected === "sample" ? "project description" : "other remote description",
            ),
        );
        assert.ok(
            !prompt().includes(
                denied === "sample" ? "project description" : "other remote description",
            ),
        );
    }
}

async function checkLiveComputerTools(
    app: import("../../helpers.ts").App,
    request: (path: string, body?: object) => Promise<Response>,
    send: (id: ConversationId, text: string) => Promise<void>,
    received: () => string,
) {
    const { id: anchor } = await app.bots.create(owner(app), {
        name: "C3 profile",
        kind: "computer",
    });

    await app.toolPolicies.save(owner(app), anchor, { tools: ["read"] });
    const created = await request(`profile-sessions/${anchor}`, { requestId: "c3-fresh" });

    assert.equal(created.status, 200);
    const { id: fresh } = (await created.json()) as { id: ConversationId };
    const chat = await app.conversation(fresh);
    const toolNames = async () => (await chat.agent(context)).tools.map(({ name }) => name);
    const before = await toolNames();

    assert.ok(before.includes("read") && !before.includes("write"), before.join(", "));
    await app.toolPolicies.save(owner(app), anchor, { tools: ["read", "write"] });
    await send(fresh, "/skill:sample hi");
    assert.match(received(), /shared body/);
    const after = await toolNames();

    assert.ok(after.includes("read") && after.includes("write"), after.join(", "));
}

async function checkPromptSources(sources: Response, received: string, prompt: string) {
    assert.ok(received.includes(`location="${project}"`));
    assert.match(received, /project body\n<\/skill>\n\nhi$/);
    assert.match(prompt, /project description/);
    assert.match(prompt, /computer agent context marker/);
    assert.doesNotMatch(
        prompt,
        /host agent context marker|host only description|shared description|reserved description/,
    );

    assert.equal(sources.status, 200);
    assert.deepEqual(await sources.json(), {
        bot: null,
        placement: "computer",
        cwd: claimed,
        stopRoot: null,
        contextFiles: [`${claimed}/AGENTS.md`],
        skillCount: 1,
        agentDirContextIgnored: true,
    });
}
