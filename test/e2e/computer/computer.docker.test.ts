// The shared computer for real: Docker, the computer image, pi-env over `docker exec`. Opt-in, as it needs Docker and
// builds or starts a container: NADI_TEST_DOCKER=docker node --test test/e2e/computer/computer.docker.test.ts. Without
// NADI_TEST_DOCKER the engine-dependent tests are skipped. Each run owns a unique computer, image and volumes.
import {
    type App,
    cleanUp,
    context,
    home,
    loadTools,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
    appendFileSync,
    chmodSync,
    cpSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { type TestContext, after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../../../src/server/browser.ts";
import { findBrowser } from "../../../src/server/browser/discovery.ts";
import type { BrowserPage } from "../../../src/server/browser/page.ts";
import { createHandler } from "../../../src/server/http.ts";
import { Computer, dockerCommand } from "../../../src/server/nadi/computer/computer.ts";
import { folderScanLimit } from "../../../src/server/nadi/computer/computer-binds.ts";
import { ComputerImages } from "../../../src/server/nadi/computer/computer-image.ts";
import { moveBot, type MovePreview } from "../../../src/server/nadi/bots/bot-move.ts";
import { dockerFixture, dockerTestEnabled, guardedDocker } from "../../computer-docker-fixture.ts";
import { route } from "../../computer-route.ts";

const enabled = dockerTestEnabled();
const fixture = dockerFixture("nadi-computer-test", root);
const { name: NAME, docker, options } = fixture;
const skip = enabled ? false : "set NADI_TEST_DOCKER to run the shared computer's Docker tests";
const openDockerApp = (data: string) =>
    openApp(scriptedModel(route), data, undefined, { computer: options });
/** A run of this file has its own folders on the computer, so runs never see each other's files. */
const run = randomUUID().slice(0, 8);
const folder = (name: string) => `/home/nadi/bots/test-${run}-${name}`;
const onComputer = (script: string) => docker(["exec", NAME, "sh", "-c", script]);
let app: App | undefined;

test("only the dedicated test settings opt into the guarded Docker fixture", async () => {
    const env = {
        NADI_DOCKER: "not-the-test-binary",
        NOID_DOCKER: "not-the-old-test-binary",
        NADI_DOCKER_HOST: "runtime-only.invalid",
    };
    const off = dockerFixture("nadi-opt-in", root, env);

    assert.equal(dockerTestEnabled(env), false);
    assert.equal(off.options.docker, "false");
    assert.equal(off.options.dockerHost, "");
    const testEnv = {
        ...env,
        NADI_TEST_DOCKER: "echo",
        NADI_TEST_DOCKER_HOST: "fixture-engine.invalid",
    };
    const on = dockerFixture("nadi-opt-in", root, testEnv);

    assert.equal(dockerTestEnabled(testEnv), true);
    assert.equal(
        await on.docker(["inspect", on.name]),
        `-H fixture-engine.invalid inspect ${on.name}`,
    );
    await assert.rejects(
        on.docker(["inspect", "nadi-computer"]),
        /refuses a live Computer resource/,
    );
});

test("the Docker test executable refuses the live Computer and forwards fixture resources", async () => {
    const run = dockerCommand(guardedDocker("echo", join(root, "guard-test")));
    const pin = new ComputerImages("nadi-computer", run).pin;

    assert.equal(
        await run(["network", "connect", "--alias", "nadi-computer", "fixture-apps", "fixture"]),
        "network connect --alias nadi-computer fixture-apps fixture",
    );

    for (const args of [
        ["rm", "-f", "/nadi-computer"],
        ["rm", "-f", "/noid-computer"],
        ["volume", "rm", "noid-computer-linuxbrew"],
        ["create", "--mount", "type=volume,source=noid-computer-home,target=/home/noid"],
        ["network", "connect", "--alias", "nadi-computer", "example-stack_noid_apps", "fixture"],
        ["image", "rm", "docker.io/library/noid-computer:latest"],
        ["image", "rm", pin],
    ]) {
        await assert.rejects(run(args), /Docker test refuses a live Computer resource name/);
    }
});

before(async () => {
    if (enabled) {
        await fixture.warm();
        app = await openDockerApp(join(root, "docker-data"));
    }
});

after(async () => {
    try {
        await app?.close();

        if (enabled) {
            console.log(`computer fixture ${await fixture.identity()}`);
        }
    } finally {
        if (enabled) {
            await fixture.cleanup();
        }

        cleanUp();
    }
});

test(
    "Recreate changes the container ID but keeps its home and renews the existing environment",
    { skip },
    async () => {
        const computer = app!.computer;
        const env = computer.env("/home/nadi");
        const before = await computer.start();
        const wrote = await env.writeFile(".c1b-sentinel", "kept", context);

        assert.ok(wrote.ok);
        const outcome = await computer.recreate();

        assert.equal(outcome.state, "done");
        const after = await computer.start();
        const read = await env.readTextFile(".c1b-sentinel", context);

        assert.notEqual(after, before);
        assert.ok(read.ok);
        assert.equal(read.value, "kept");
        console.log(`Recreate ${before} -> ${after}, home sentinel kept`);
    },
);

async function assertOverLimitRecreate(computer: Computer, ro: string, predecessor: string) {
    const extra = join(ro, "after-save");

    writeFileSync(extra, "second entry");
    await assert.rejects(computer.recreate(), /scan limit of 1 /i);
    assert.equal(await computer.start(), predecessor, "over-limit recreate kept the predecessor");
    rmSync(extra);
}

test(
    "folder binds apply only on Recreate and preserve both host files and the computer home",
    { skip },
    async (t) => {
        const scratch = mkdtempSync("/tmp/c2.");
        const ro = join(scratch, "read only");
        const rw = join(scratch, "exchange");

        t.after(() => rmSync(scratch, { recursive: true, force: true }));
        mkdirSync(ro);
        mkdirSync(rw);
        chmodSync(rw, 0o777);
        writeFileSync(join(ro, "sentinel"), "host read only\n");
        const computer = app!.computer;
        const id = await computer.start();
        const shell = (argv: string[]) => docker(["exec", "--user", "nadi", NAME, ...argv]);

        await shell(["touch", "/home/nadi/c2-home"]);
        const binds = [
            { source: ro, target: "/mnt/c2-read", mode: "ro" },
            { source: rw, target: "/mnt/c2-write", mode: "rw" },
        ];
        const edit = { revision: 0, binds, confirmedWritable: [rw] };

        await assert.rejects(computer.saveBinds({ ...edit, scanLimit: 0 }), /whole number/i);
        const saved = await computer.saveBinds({ ...edit, scanLimit: 1 });

        assert.equal(await computer.start(), id);
        assert.deepEqual((await computer.status()).folders?.active, []);
        await assertOverLimitRecreate(computer, ro, id);
        const first = await computer.recreate();

        assert.equal(first.state, "done", first.message);
        const next = await computer.start();

        assert.notEqual(next, id);
        assert.equal((await computer.status()).folders?.pending, false);
        assert.equal(await shell(["cat", "/mnt/c2-read/sentinel"]), "host read only");
        await assert.rejects(shell(["touch", "/mnt/c2-read/denied"]), /read-only file system/i);
        await shell(["touch", "/mnt/c2-write/from-computer"]);
        assert.equal(readFileSync(join(rw, "from-computer"), "utf8"), "");
        await shell(["test", "-f", "/home/nadi/c2-home"]);
        await computer.saveBinds({
            revision: saved.revision,
            binds: binds.slice(1),
            confirmedWritable: [rw],
        });
        const removed = await computer.recreate();

        assert.equal(removed.state, "done", removed.message);
        const after = await computer.start();

        assert.notEqual(after, next);
        await shell(["test", "!", "-e", "/mnt/c2-read/sentinel"]);
        assert.equal(readFileSync(join(ro, "sentinel"), "utf8"), "host read only\n");
        const moved = join(scratch, "moved");

        mkdirSync(moved);
        const { revision } = await computer.saveBinds({
            revision: saved.revision + 1,
            binds: [{ source: moved, target: "/mnt/c2-moved" }],
        });

        rmSync(moved, { recursive: true });
        await assert.rejects(computer.recreate(), /source folder does not exist/i);
        const running = () => fixture.inspect(NAME, "{{.Id}} {{.State.Running}}");

        assert.equal(
            await running(),
            `${after} true`,
            "failed validation leaves the active container alone",
        );
        const away = join(scratch, "exchange-away");

        renameSync(rw, away);

        try {
            await assert.rejects(computer.restart(), /source folder does not exist/i);
            assert.equal(
                await running(),
                `${after} true`,
                "Restart validates before stopping the predecessor",
            );
            await computer.stop();
            await assert.rejects(computer.start(), /source folder does not exist/i);
            assert.equal(await running(), `${after} false`, "wake does not mount a missing source");
        } finally {
            renameSync(away, rw);
        }

        assert.equal(await computer.start(), after);
        await computer.saveBinds({ revision, binds: [], scanLimit: folderScanLimit() });
        assert.equal((await computer.recreate()).state, "done");
        t.diagnostic(
            `C2 fixture ${id} → ${next} → ${after}; RO denied writes, RW and home survived, removed RO stayed on host`,
        );
    },
);

test(
    "a read-only /opt/skills bind supplies slash skills until Recreate removes it",
    { skip },
    async (t) => {
        const scratch = mkdtempSync("/tmp/c3.");
        const computer = app!.computer;
        const before = await computer.start();

        t.after(() => rmSync(scratch, { recursive: true, force: true }));
        chmodSync(scratch, 0o755);
        mkdirSync(join(scratch, "sample"));
        writeFileSync(
            join(scratch, "sample/SKILL.md"),
            "---\nname: sample\ndescription: C3 sample\n---\ncontainer skill body\n",
        );
        const saved = await computer.saveBinds({
            revision: app!.config.computerBinds.revision,
            binds: [{ source: scratch, target: "/opt/skills", mode: "ro" }],
        });

        assert.equal((await computer.recreate()).state, "done");
        const mounted = await computer.start();

        assert.notEqual(mounted, before);
        await assert.rejects(
            docker(["exec", "--user", "nadi", NAME, "touch", "/opt/skills/denied"]),
            /read-only file system/i,
        );
        const cwd = folder("bound-skills");
        const id = await newSession(app!, cwd);

        await say(app!, id, "/skill:sample hi");
        assert.match(
            await answer(id),
            /location="\/opt\/skills\/sample\/SKILL.md"[\s\S]*container skill body\n<\/skill>\n\nhi/,
        );
        await computer.saveBinds({ revision: saved.revision, binds: [] });
        assert.equal((await computer.recreate()).state, "done");
        const removed = await computer.start();

        assert.notEqual(removed, mounted);
        assert.deepEqual(await app!.computerResources(cwd).skills(), []);
        await assert.rejects(
            app!.commands.submit(id, owner(app!), {
                text: "/skill:sample hi",
                requestId: randomUUID(),
            }),
            /not found on the computer/,
        );
        t.diagnostic(
            `C3 ${before} → ${mounted} → ${removed}; RO enforced, model got container skill, removal invalidated the catalogue`,
        );
    },
);

async function answer(id: ConversationId): Promise<string> {
    const entries = await app!.transcripts.allEntries(id, true);
    const last = entries.findLast((entry) => entry.kind === "assistant");

    return last?.kind === "assistant"
        ? last.blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("")
        : "";
}

test(
    "Pi's tools, ! commands, and the viewer run in the session's folder on the computer",
    { skip },
    async () => {
        const id = await newSession(app!, folder("tools"));

        await say(app!, id, "run pwd && whoami && echo from-pi > made-by-pi.txt");
        assert.match(await answer(id), new RegExp(`ok: ${folder("tools")}\\s+nadi`));
        assert.equal(await onComputer(`cat ${folder("tools")}/made-by-pi.txt`), "from-pi");

        await app!.shell.start(id, owner(app!), { command: "cat made-by-pi.txt && pwd" });

        const shellOutput = async () => {
            const shell = (await app!.transcripts.history(id, Number.MAX_SAFE_INTEGER)).find(
                (entry) => entry.kind === "shell",
            );

            return shell?.kind === "shell" ? shell.output : undefined;
        };

        await until(
            async () => (await shellOutput()) !== undefined,
            "the ! command's entry",
            30_000,
        );
        assert.equal(await shellOutput(), `from-pi\n${folder("tools")}\n`);
        assert.match(
            (await modelTexts(app!, id)).join("\n"),
            /from-pi/,
            "Pi sees the ! command's output",
        );

        const view = await app!.workspace.viewFile(id, owner(app!), "made-by-pi.txt");

        assert.equal(view.kind === "text" && view.text, "from-pi\n");
        assert.deepEqual((await app!.workspace.fileList(id, owner(app!))).files, [
            "made-by-pi.txt",
        ]);
    },
);

test(
    "a server killed mid-command resumes: the call is interrupted and nothing is left running",
    { skip },
    async () => {
        const data = join(root, "docker-crash");
        const place = folder("crash");
        const child = spawn(
            process.execPath,
            [
                join(import.meta.dirname, "../../computer-crash-child.ts"),
                data,
                place,
                NAME,
                fixture.image,
                options.lifecycleDir!,
            ],
            {
                stdio: ["ignore", "pipe", "inherit"],
                env: { ...process.env, NADI_TEST_DOCKER: options.docker, NODE_NO_WARNINGS: "1" },
            },
        );
        let said = "";

        child.stdout.on("data", (chunk) => (said += String(chunk)));
        await until(() => said.includes("requestId"), "the child to start the command", 60_000);
        await until(
            async () => (await onComputer(`cat ${place}/marker 2>/dev/null || true`)) === "started",
            "the command to be running",
            30_000,
        );
        assert.equal(await onComputer("ps -eo args | grep -c '^sleep 30$' || true"), "1");

        child.kill("SIGKILL");
        await new Promise((resolve) => child.once("exit", resolve));
        await until(
            async () => (await onComputer("ps -eo args | grep -c '^sleep 30$' || true")) === "0",
            "the command to stop with the server",
            15_000,
        );

        // The next server: the same request is the same submission, and the cut-off call comes back interrupted.
        const { id, requestId } = JSON.parse(said.trim()) as {
            id: ConversationId;
            requestId: string;
        };
        const next = await openDockerApp(data);

        try {
            next.harness.resume();
            const { submissionId } = await next.commands.submit(id, owner(next), {
                text: "run echo started > marker && sleep 30 && echo finished >> marker",
                requestId,
            });

            await (await next.harness.submission(submissionId, context))!.wait(context);
            assert.match(
                (await modelTexts(next, id)).join("\n"),
                /interrupted and may have partially run/,
            );
            assert.equal(await onComputer(`cat ${place}/marker`), "started");
        } finally {
            await next.close();
        }
    },
);

test(
    "after a container restart, the next call reconnects and the files are still there",
    { skip },
    async () => {
        const id = await newSession(app!, folder("restart"));

        await say(app!, id, "run echo kept > kept.txt");
        await docker(["restart", "--time", "2", NAME]);
        await say(app!, id, "run cat kept.txt");
        assert.equal((await answer(id)).trim(), "ok: kept");
    },
);

test(
    "the computer stops after its idle time and starts again on the next call",
    { skip },
    async () => {
        const computer = new Computer({ ...options, idleMs: 1500 });
        const stopWatching = computer.watchIdle(250);

        try {
            const env = computer.env("/home/nadi");

            assert.ok((await env.exec("true", undefined, context)).ok);
            await until(
                async () => (await computer.state()) === "stopped",
                "the idle stop",
                30_000,
            );

            let output = "";
            const again = await env.exec(
                "echo back",
                { onOutput: (text) => void (output += text) },
                context,
            );

            assert.ok(again.ok);
            assert.equal(output.trim(), "back");
            assert.equal(await computer.state(), "running");
        } finally {
            stopWatching();
            await computer.close(context);
        }
    },
);

test(
    "two bots share the computer: one leaves a file in shared/, the other reads it",
    { skip },
    async () => {
        const made = async (name: string) => {
            const { id } = await app!.bots.create(owner(app!), { name: `${name} ${run}` });

            await app!.commands.configure(id, owner(app!), {
                model: { provider: "faux", modelId: "faux-1" },
                thinkingLevel: "off",
            });

            return id;
        };

        const writer = await made("Writer");
        const reader = await made("Reader");

        await say(
            app!,
            writer,
            `run pwd && echo from-the-writer > /home/nadi/shared/handoff-${run}.txt`,
        );
        assert.match(await answer(writer), new RegExp(`/home/nadi/bots/writer-${run}`));
        await say(app!, reader, `run pwd && cat ../../shared/handoff-${run}.txt`);
        assert.match(
            await answer(reader),
            new RegExp(`/home/nadi/bots/reader-${run}\\s+from-the-writer`),
        );
    },
);

test(
    "bots share the computer's one browser on its desktop: a tab each, one login for all, live frames",
    { skip },
    async () => {
        const made = async (name: string) =>
            (await app!.bots.create(owner(app!), { name: `${name} ${run}` })).id;
        const first = await made("Browser One");
        const second = await made("Browser Two");

        // A site on the computer, as a dev server a bot starts would be.
        await docker([
            "exec",
            "-d",
            NAME,
            "sh",
            "-c",
            "cd /tmp && python3 -m http.server 8765 --bind 127.0.0.1",
        ]);
        await until(
            async () =>
                (await onComputer(
                    "python3 -c \"import urllib.request as u; print(u.urlopen('http://127.0.0.1:8765/').status)\"",
                )) === "200",
            "the site to answer",
            20_000,
        );

        // This fixture checks the concrete CDP targets as well as the public browser behavior.
        const one = (await app!.browsers.open(Number(first))) as BrowserPage;
        const two = (await app!.browsers.open(Number(second))) as BrowserPage;

        assert.ok(one.shared && two.shared, "tabs of the shared browser");
        assert.notEqual(one.targetId, two.targetId);
        assert.equal(one.contextId, two.contextId, "one context: one set of logins");

        await one.navigate("http://127.0.0.1:8765/");
        await one.evaluate(`document.cookie = "nadi_fixture=${run}; max-age=86400; path=/"`);
        await two.navigate("http://127.0.0.1:8765/");
        assert.match(await two.evaluate("document.cookie"), new RegExp(`nadi_fixture=${run}`));

        // Neither tab took the other for its popup.
        assert.ok(!one.closed && !two.closed);

        // People watch through the panel: frames keep coming for both, though one tab is behind the other.
        const firstFrame = await one.frame(0);
        const secondFrame = await two.frame(0);

        assert.ok(firstFrame !== undefined && secondFrame !== undefined, "frames for both tabs");

        await app!.browsers.close(Number(first));
        assert.ok(!two.closed, "closing one bot's tab leaves the other's");
        await app!.browsers.close(Number(second));
    },
);

test(
    "the computer's browser starts on a stopped computer, and outlives the bots letting go of it",
    { skip },
    async () => {
        const id = (await app!.bots.create(owner(app!), { name: `Cold ${run}` })).id;

        // A stopped computer: its display starts in the background as the browser asks for it.
        await app!.browsers.closeAll();
        await docker(["stop", "--time", "2", NAME]);

        const page = await app!.browsers.open(Number(id));

        assert.ok(page.shared);
        await page.navigate("about:blank");
        await page.evaluate("1 + 1");

        // Let go of and reached again at once: the desktop's browser kept running, its login with it.
        await docker([
            "exec",
            "-d",
            NAME,
            "sh",
            "-c",
            "cd /tmp && python3 -m http.server 8766 --bind 127.0.0.1",
        ]);
        await until(
            async () =>
                (await onComputer(
                    "python3 -c \"import urllib.request as u; print(u.urlopen('http://127.0.0.1:8766/').status)\"",
                )) === "200",
            "the site to answer",
            20_000,
        );
        await page.navigate("http://127.0.0.1:8766/");
        await page.evaluate(`document.cookie = "quick=${run}; max-age=86400; path=/"`);
        await app!.browsers.closeAll();

        const again = await app!.browsers.open(Number(id));

        await again.navigate("http://127.0.0.1:8766/");
        assert.match(await again.evaluate("document.cookie"), new RegExp(`quick=${run}`));
        assert.equal(
            await onComputer("pgrep -c -x chromium >/dev/null && echo running"),
            "running",
        );
        await app!.browsers.close(Number(id));
    },
);

test(
    "a frozen browser is started again: the call that found it frozen fails, the next one works",
    { skip },
    async () => {
        const id = (await app!.bots.create(owner(app!), { name: `Frozen ${run}` })).id;
        const page = await app!.browsers.open(Number(id));
        const browserPid = () =>
            onComputer(
                `pgrep -a -f '^/usr/lib/chromium/chromium' | grep -v -- --type= | cut -d' ' -f1`,
            );

        await page.navigate("about:blank");
        const frozen = await browserPid();

        assert.match(frozen, /^\d+$/);

        try {
            await onComputer(`kill -STOP ${frozen}`);
            await assert.rejects(page.evaluate("1 + 1"), /in time|stopped answering|closed/);

            const again = await app!.browsers.open(Number(id));

            await again.navigate("about:blank");
            assert.equal(await again.evaluate("1 + 1"), "2");
            assert.notEqual(await browserPid(), frozen, "a new browser");
            await app!.browsers.close(Number(id));
        } finally {
            await onComputer(`kill -CONT ${frozen} 2>/dev/null; true`);
        }
    },
);

test("the owner's terminal is a shell in a folder on the computer", { skip }, async () => {
    const terminals = app!.terminals;
    const { id, cwd } = await terminals.open(owner(app!), {
        cwd: folder("terminal"),
        cols: 100,
        rows: 30,
    });

    assert.equal(cwd, folder("terminal"));
    terminals.write(owner(app!), id, "echo hello-$((6*7)) && pwd && tput cols\n");

    let seen = "";
    let from = 0;

    await until(async () => {
        const read = await terminals.read(owner(app!), id, from);

        seen += Buffer.from(read.data, "base64").toString();
        from = read.next;

        return (
            seen.includes("hello-42") && seen.includes(folder("terminal")) && /\b100\b/.test(seen)
        );
    }, "the shell's answer");

    terminals.write(owner(app!), id, "exit 3\n");
    await until(async () => {
        const read = await terminals.read(owner(app!), id, from);

        from = read.next;

        return read.ended === "exited with code 3";
    }, "the shell to exit");
});

test("skills every bot shares, and git, work on the real computer", { skip }, async () => {
    const skill = `/home/nadi/.agents/skills/test-${run}`;

    await onComputer(
        `mkdir -p ${skill} && printf -- '---\\nname: test-${run}\\ndescription: Marmot-${run} helper\\n---\\nBody\\n' > ${skill}/SKILL.md`,
    );

    try {
        const id = await newSession(app!, folder("skills"));

        await say(app!, id, `prompt has Marmot-${run}`);
        assert.equal(await answer(id), `has Marmot-${run}: true`);
        // Where it is: its folder once, for every skill there, and the skill by name (the compact list, pp 3d2e96b4).
        await say(app!, id, "prompt has In /home/nadi/.agents/skills/<name>/SKILL.md:");
        assert.equal(await answer(id), "has In /home/nadi/.agents/skills/<name>/SKILL.md:: true");
        await say(app!, id, `prompt has - test-${run}: Marmot-${run}`);
        assert.equal(await answer(id), `has - test-${run}: Marmot-${run}: true`);
    } finally {
        await onComputer(`rm -rf ${skill}`);
    }

    const repo = folder("git");

    await onComputer(
        `mkdir -p ${repo} && cd ${repo} && git init -q -b main && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m first && echo hi > note.txt`,
    );
    const id = await newSession(app!, repo);

    await until(() => app!.workspace.head(id) !== undefined, "the branch from git there");
    assert.deepEqual(app!.workspace.head(id), { branch: "main" });
    assert.deepEqual(
        (await app!.workspace.changes(id, owner(app!))).files.map((file) => [file.path, file.kind]),
        [["note.txt", "new"]],
    );
    assert.match(await app!.workspace.changeDiff(id, owner(app!), "note.txt"), /^\+hi$/m);
});

test(
    "a bot drives a program on the desktop, one bot at a time, and the owner watches",
    { skip },
    async () => {
        const make = async (name: string) => {
            const { id } = await app!.bots.create(owner(app!), {
                name: `${name}-${run}`,
                kind: "computer",
            });

            await app!.commands.configure(id, owner(app!), {
                model: { provider: "faux", modelId: "faux-1" },
                thinkingLevel: "off",
            });

            await loadTools(app!, id, "desktop");

            return id;
        };

        const painter = await make("Painter");
        const sculptor = await make("Sculptor");
        const mark = `desk-ok-${run}`;

        // A run cut short earlier may have left one open.
        await onComputer(`pkill -x xterm; rm -f /tmp/${mark}; true`);
        await say(app!, painter, 'desk {"action":"open","command":"xterm -geometry 80x24+0+0"}');
        assert.match(await answer(painter), /Did open\. Take a screenshot/);
        await say(app!, painter, 'desk {"action":"screenshot"}');
        assert.match(await answer(painter), /The desktop, 1280×800/);
        await say(app!, painter, 'desk {"action":"click","x":100,"y":100}');
        await say(app!, painter, `desk {"action":"type","text":"echo ok > /tmp/${mark}"}`);
        await say(app!, painter, 'desk {"action":"key","keys":"Return"}');
        await until(
            async () => (await onComputer(`cat /tmp/${mark} 2>/dev/null || true`)).trim() === "ok",
            "the typed command to run in xterm",
        );

        // xterm stayed open across Painter's turns (each run ended). While Painter holds it, Sculptor may look, not act.
        app!.desktop.lease.take({ id: String(painter), name: `Painter-${run}` });
        await say(app!, sculptor, 'desk {"action":"screenshot"}');
        assert.match(await answer(sculptor), new RegExp(`\\(Painter-${run} is using it\\)`));
        await say(app!, sculptor, 'desk {"action":"click","x":5,"y":5}');
        assert.match(await answer(sculptor), new RegExp(`Painter-${run} is using the desktop now`));

        const view = await app!.desktop.view(owner(app!));

        assert.ok(view.image.startsWith("iVBORw0KGgo"), "a PNG");
        // Released, what Painter opened closes.
        await say(app!, painter, 'desk {"action":"release"}');
        await until(
            async () => (await onComputer("pgrep -x xterm || true")).trim() === "",
            "Painter's xterm to close",
        );
        await onComputer(`rm -f /tmp/${mark}`);
    },
);

test(
    "a display or desktop that stops comes back by itself, and the desktop works again",
    { skip },
    async () => {
        const pid = async (name: string) => (await onComputer(`pgrep -x ${name} || true`)).trim();

        // Seen once (the owner's view starts the computer if a test before stopped it): what runs now.
        await app!.desktop.view(owner(app!));
        const display = await pid("Xvfb");
        const desktop = await pid("fluxbox");

        assert.notEqual(display, "");
        await onComputer("pkill -9 -x Xvfb");
        await until(async () => {
            const now = await pid("Xvfb");

            return now !== "" && now !== display && (await pid("fluxbox")) !== "";
        }, "the display and desktop to start again");
        assert.ok(
            (await app!.desktop.view(owner(app!))).image.startsWith("iVBORw0KGgo"),
            "a PNG, from the new display",
        );
        assert.notEqual(await pid("fluxbox"), desktop, "the desktop started again with it");

        const before = await pid("fluxbox");

        await onComputer("pkill -9 -x fluxbox");
        await until(
            async () => ![before, ""].includes(await pid("fluxbox")),
            "the desktop to start again",
        );
        assert.match(
            await onComputer(
                "tail -n 1 /tmp/nadi/fluxbox.log; grep -c 'starting it again' /tmp/nadi/xvfb.log",
            ),
            /^1$/m,
        );
    },
);

test(
    "the owner shows a task on the desktop, and every bot gets it as a skill",
    { skip },
    async () => {
        let desktop = app!.desktop;
        const name = `Stamp ${run}`;
        const slug = `stamp-${run}`;
        const skillDir = `/home/nadi/.agents/skills/${slug}`;

        await onComputer(`pkill -x xterm; rm -rf ${skillDir}; true`);
        await desktop.teach(owner(app!), { name, goal: `Write a stamp file for run ${run}` });
        await desktop.act(owner(app!), { action: "open", command: "xterm -geometry 80x24+0+0" });
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await desktop.act(owner(app!), { action: "click", x: 100, y: 100 });
        await desktop.act(owner(app!), { action: "type", text: `touch /tmp/${slug}` });

        // The server restarts in the middle of the lesson: it goes on where it was.
        await app!.close();
        app = await openDockerApp(join(root, "docker-data"));
        assert.equal((await app.desktop.view(owner(app))).teaching?.steps, 3);
        desktop = app.desktop;
        await desktop.act(owner(app), { action: "key", keys: "Return" });
        assert.equal((await desktop.view(owner(app!))).teaching?.steps, 4);

        // While the owner shows it, no bot acts on the desktop.
        assert.equal(desktop.lease.holder?.name, owner(app!).name);

        const saved = await desktop.learned(owner(app!), true);

        assert.deepEqual(saved, { folder: skillDir });
        assert.match(await onComputer(`cat ${skillDir}/SKILL.md`), /3\. Type "touch \/tmp\/stamp-/);
        assert.match(
            await onComputer(`ls ${skillDir}`),
            /end\.png[\s\S]*start\.png|start\.png[\s\S]*end\.png/,
        );

        // A second lesson of the same name would overwrite it: refused.
        await assert.rejects(desktop.teach(owner(app!), { name, goal: "again" }), /already/);

        // A bot on the computer finds it with its skills.
        const id = await newSession(app!, folder("skill-user"));

        await say(app!, id, "prompt has In /home/nadi/.agents/skills/<name>/SKILL.md:");
        assert.equal(await answer(id), "has In /home/nadi/.agents/skills/<name>/SKILL.md:: true");
        await say(app!, id, `prompt has - ${slug}:`);
        assert.equal(await answer(id), `has - ${slug}:: true`);
        await desktop.act(owner(app!), { action: "release" });
        await onComputer(`rm -rf ${skillDir} /tmp/${slug}; pkill -x xterm; true`);
    },
);

test(
    "a link that opens a new tab, with or without noopener, opens in the bot's own tab",
    { skip },
    async () => {
        const { id } = await app!.bots.create(owner(app!), { name: `Popper ${run}` });
        const site = `/tmp/popups-${run}`;
        // A port of this run's own: a server another run left behind would answer for it.
        const port = 20_000 + Math.floor(Math.random() * 20_000);

        await onComputer(
            `mkdir -p ${site} && printf '%s' '<a id="plain" target="_blank" href="/plain.html">plain</a> <a id="noopener" target="_blank" rel="noopener noreferrer" href="/noopener.html">noopener</a>' > ${site}/index.html && echo plain > ${site}/plain.html && echo noopener > ${site}/noopener.html`,
        );
        await docker([
            "exec",
            "-d",
            NAME,
            "sh",
            "-c",
            `echo $$ > ${site}/pid && exec python3 -m http.server ${port} --bind 127.0.0.1 --directory ${site}`,
        ]);
        await until(
            async () =>
                (await onComputer(
                    `python3 -c "import urllib.request as u; print(u.urlopen('http://127.0.0.1:${port}/').status)" 2>/dev/null || true`,
                )) === "200",
            "the site to answer",
            20_000,
        );

        const page = await app!.browsers.open(Number(id));

        for (const link of ["plain", "noopener"]) {
            await page.navigate(`http://127.0.0.1:${port}/`);
            await page.click({ selector: `#${link}` });
            await until(
                () => page.url === `http://127.0.0.1:${port}/${link}.html`,
                `the ${link} link to open in the bot's tab`,
                15_000,
            );
        }

        await app!.browsers.close(Number(id));
        await onComputer(`kill $(cat ${site}/pid) 2>/dev/null; rm -rf ${site}; true`);
    },
);

test("the Computer includes Node 26 and ripgrep for UID 1000", { skip }, async () => {
    await app!.computer.start();
    const versions = await onComputer('test "$(id -u)" = 1000 && node --version && rg --version');

    assert.match(versions, /^v26\.\d+\.\d+\nripgrep \d/m);
});

const PACKAGE_STORE = "/home/nadi/.local/share/nadi-packages";
const SHARED_COMMANDS = `test "$(id -u)" = 1000 && cowsay c5-shared && pygmentize -V && hello --version | head -1`;

async function refuseShared(spec: string, code: string) {
    const result = await onComputer(`nadi-packages ${spec}; rc=$?; test "$rc" = 1`);

    assert.equal(JSON.parse(result).result, code);
}

async function verifySharedRefusals(initialImage: string) {
    await onComputer(
        "mkdir /home/linuxbrew/.linuxbrew; echo legacy >/home/linuxbrew/.linuxbrew/keep",
    );
    await refuseShared("setup brew", "brew-existing");
    assert.equal(await onComputer("cat /home/linuxbrew/.linuxbrew/keep"), "legacy");
    await onComputer(
        "rm /home/linuxbrew/.linuxbrew/keep; rmdir /home/linuxbrew/.linuxbrew; mkdir /home/linuxbrew/.nadi-packages-seed; echo interrupted >/home/linuxbrew/.nadi-packages-seed/keep",
    );
    await refuseShared("setup brew", "seed-interrupted");
    assert.equal(await onComputer("cat /home/linuxbrew/.nadi-packages-seed/keep"), "interrupted");
    await onComputer(
        "test ! -e /home/linuxbrew/.linuxbrew && rm /home/linuxbrew/.nadi-packages-seed/keep && rmdir /home/linuxbrew/.nadi-packages-seed",
    );
    await assert.rejects(onComputer("nadi-packages install npm https://registry.npmjs.org/cowsay"));
    await refuseShared("install npm noid-c5-not-a-real-package-843733", "failed");
    await refuseShared("install uv httpie==3.2.4", "failed");
    assert.equal(await onComputer("command -v http || echo not-installed"), "not-installed");
    await onComputer(
        `touch ${PACKAGE_STORE}/c5-limit && fallocate -n -l 2147483648 ${PACKAGE_STORE}/c5-limit`,
    );

    try {
        await refuseShared("install npm cowsay@1.6.0", "store-full");
        assert.ok(JSON.parse(await onComputer("nadi-packages list")).disk.used >= 2 * 1024 ** 3);
    } finally {
        await onComputer(`rm ${PACKAGE_STORE}/c5-limit`);
    }

    const low = await docker([
        "run",
        "--rm",
        "--name",
        `${NAME}-low-space`,
        "--network",
        "none",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--tmpfs",
        "/tmp:size=16m,mode=1777",
        "--entrypoint",
        "/bin/sh",
        initialImage,
        "-c",
        'nadi-packages install npm cowsay@1.6.0; rc=$?; test "$rc" = 1',
    ]);

    assert.equal(JSON.parse(low).result, "low-space");
}

async function installSharedThroughBot(id: ConversationId) {
    await say(app!, id, "prompt has nadi-packages install npm");
    assert.match(await answer(id), /: true$/);
    await say(
        app!,
        id,
        `run npm_config_registry=http://127.0.0.1:9 nadi-packages install npm cowsay@1.6.0 && UV_DEFAULT_INDEX=http://127.0.0.1:9 nadi-packages install uv pygments==2.19.2 && nadi-packages install brew hello && ${SHARED_COMMANDS}`,
    );
    assert.match(await answer(id), /c5-shared[\s\S]*Pygments version 2\.19\.2[\s\S]*GNU Hello/);
    assert.match(await onComputer("brew --version"), /^Homebrew /);
    await refuseShared("install brew jq", "unsupported-source");
}

async function verifyInventoryBounds() {
    const log = `${PACKAGE_STORE}/results.json`;

    await onComputer(
        `cp ${log} ${log}.c5-real && node -e 'const f=require("node:fs"), rows=Array.from({length:45}, (_,i)=>[1700000000+i,"install","npm","fixture-tool","ok",0,0]); rows[44][4]="SYNTHETIC_RAW_OUTPUT"; f.writeFileSync(process.argv[1],JSON.stringify(rows))' ${log}`,
    );

    try {
        const output = await onComputer("nadi-packages list");

        assert.equal(JSON.parse(output).results.length, 39);
        assert.doesNotMatch(output, /SYNTHETIC_RAW_OUTPUT/);
        await onComputer(`rm ${log}; ln -s ${log}.c5-real ${log}`);
        assert.deepEqual(JSON.parse(await onComputer("nadi-packages list")).results, []);
    } finally {
        await onComputer(`mv -Tf ${log}.c5-real ${log}`);
    }
}

async function terminalShared() {
    const terminals = app!.terminals;
    const actor = owner(app!);
    const { id } = await terminals.open(actor, { cwd: folder("shared-tools") });
    let from = 0;
    let output = "";

    try {
        terminals.write(actor, id, `\n${SHARED_COMMANDS} && echo ":$((20+5)):"\n`);
        await until(
            async () => {
                const read = await terminals.read(actor, id, from);

                output += Buffer.from(read.data, "base64").toString();
                from = read.next;

                return /^:25:\r?$/m.test(output);
            },
            "shared tools ran through Terminal login PATH",
            15_000,
        );
        assert.match(output, /c5-shared[\s\S]*Pygments version 2\.19\.2[\s\S]*GNU Hello/);
    } finally {
        terminals.close(actor, id);
    }
}

async function refreshInstalledTools(page: Awaited<ReturnType<Browsers["open"]>>) {
    const selector = '[aria-label="Installed tools"] button:not([disabled])';

    assert.ok(await page.waitFor({ selector }));
    // Use the real button handler, not coordinates that move as the status row and mobile sheet settle.
    await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
}

async function checkIncompleteOnPhone(page: Awaited<ReturnType<Browsers["open"]>>) {
    const published = `${PACKAGE_STORE}/bin/cowsay`;

    await onComputer(`mv ${published} ${published}.c5-hidden`);

    try {
        await refreshInstalledTools(page);
        assert.ok(
            await page.waitFor({ text: "Incomplete install. Remove and reinstall this tool." }),
        );
        assert.equal(
            await page.evaluate(
                `document.querySelector('[aria-label="Installed tools"]').innerText.includes(${JSON.stringify(published)})`,
            ),
            "false",
        );
    } finally {
        await onComputer(`mv ${published}.c5-hidden ${published}`);
    }
}

async function readInstalledOnPhone(t: TestContext, id: ConversationId) {
    const chromium = findBrowser();

    assert.ok(chromium, "Chromium is required for the phone width journey");
    const server = createServer(
        createHandler({
            app: app!,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
            localOwner: true,
        }),
    );
    const browsers = new Browsers({
        dataDir: join(root, "c5-browser"),
        executable: chromium,
        load: async () => undefined,
        save: () => {},
    });

    t.after(async () => {
        await browsers.closeAll({ final: true });
        server.closeAllConnections();
        server.close();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const page = await browsers.open(1);

    await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
    await page.navigate(`http://127.0.0.1:${port}/s/${id}`);
    assert.ok(await page.waitFor({ selector: '[data-part="app"]' }));
    await page.evaluate(`(await import('/sessions/stream/store.js')).openSettings()`);
    await page.click({ label: "Computer" });
    await until(
        async () =>
            (await page.evaluate(
                `Array.from(document.querySelectorAll('.settings-row-title')).some(row => row.textContent.trim() === 'Running')`,
            )) === "true",
        "Computer settings reports the running instance",
    );
    await refreshInstalledTools(page);

    if (!(await page.waitFor({ text: "Shared tools (3)" }))) {
        const actual = await page.evaluate(
            `document.querySelector('[aria-label="Installed tools"]')?.innerText`,
        );
        const state = await page.evaluate(
            `(await (await fetch('/api/computer/installed-tools')).json()).state`,
        );

        assert.fail(`Installed tools did not load: view=${actual}; api=${state}`);
    }

    await page.evaluate(
        `[...document.querySelectorAll('[aria-label="Installed tools"] summary')].find(node => node.textContent === 'Shared tools (3)').click()`,
    );
    assert.ok(await page.waitFor({ text: "2.19.2" }));
    assert.equal(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"), "true");
    await checkIncompleteOnPhone(page);
    await onComputer(
        `nadi-packages remove npm cowsay && test ! -e ${PACKAGE_STORE}/bin/cowsay && cowsay image-still-works`,
    );
    await refreshInstalledTools(page);
    assert.ok(await page.waitFor({ text: "Shared tools (2)" }));
    await docker(["stop", NAME]);
    assert.ok(await page.waitFor({ text: "Stopped" }));
    await refreshInstalledTools(page);
    assert.ok(await page.waitFor({ text: "Refresh did not start it" }));
    assert.equal(await fixture.inspect(NAME, "{{.State.Running}}"), "false");
}

async function rebuildWithSharedTools(t: TestContext) {
    const recipe = join(root, "c5-incompatible-recipe");

    cpSync(join(import.meta.dirname, "..", "..", "..", "computer"), recipe, { recursive: true });
    const compatible = app!.computer;
    const draft = compatible.savePackages({
        revision: app!.config.computerPackages.revision,
        npm: ["cowsay@1.6.0"],
        apt: [],
        python: [],
    });
    const unwatch = compatible.watchIdle(100);

    try {
        compatible.requestRebuild(draft.revision);
        await until(
            async () => (await compatible.status()).outcome?.state === "done",
            "compatible rebuild",
            90_000,
        );
    } finally {
        unwatch();
    }

    const current = await fixture.identity();

    t.diagnostic(`compatible=${current}`);
    assert.match(await onComputer(SHARED_COMMANDS), /Pygments version 2\.19\.2[\s\S]*GNU Hello/);
    assert.match(await onComputer(`${PACKAGE_STORE}/bin/cowsay kept`), /kept/);
    const managed = JSON.parse(await onComputer("nadi-packages list"));

    assert.ok(
        managed.image.some(
            ({ name, version }: { name: string; version: string }) =>
                name === "cowsay" && version === "1.6.0",
        ),
    );
    assert.ok(
        managed.tools
            .find(({ name }: { name: string }) => name === "cowsay")
            .commands[0].shadowedBy.startsWith("/opt/nadi/image-tools/"),
    );
    appendFileSync(
        join(recipe, "Dockerfile"),
        "\nUSER root\nRUN cp /usr/bin/python3.11 /usr/bin/python3.71 && ln -sf python3.71 /usr/bin/python3\nUSER 1000:1000\n",
    );
    const incompatible = new Computer({
        ...options,
        buildContext: recipe,
        packageConfig: app!.config,
    });
    const stop = incompatible.watchIdle(100);

    try {
        incompatible.requestRebuild(draft.revision);
        await until(
            async () => (await incompatible.status()).outcome?.state === "kept",
            "incompatible rebuild refused",
            90_000,
        );
        assert.match((await incompatible.status()).outcome?.message ?? "", /compatib|ABI/i);
        assert.equal(await fixture.identity(), current);
        assert.match(await onComputer("pygmentize -V"), /2\.19\.2/);
    } finally {
        stop();
        await incompatible.close();
    }
}

test(
    "shared Computer installs survive Recreate and compatible Rebuild and appear on the owner's phone",
    { skip, timeout: 260_000 },
    async (t) => {
        const computer = app!.computer;
        const before = await computer.start();
        const image = await fixture.inspect(NAME, "{{.Image}}");
        const disk = await onComputer("df -k /home/nadi /home/linuxbrew /tmp");

        t.diagnostic(`before=${before} ${image}\n${disk}`);
        await verifySharedRefusals(image);
        app!.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
        const { id } = await app!.bots.create(owner(app!), { name: `Shared tools ${run}` });

        await installSharedThroughBot(id);
        await verifyInventoryBounds();
        const read = JSON.parse(await onComputer("nadi-packages list"));

        assert.deepEqual(
            read.tools.map(({ manager, name }: { manager: string; name: string }) => [
                manager,
                name,
            ]),
            [
                ["npm", "cowsay"],
                ["uv", "pygments"],
                ["brew", "hello"],
            ],
        );
        assert.ok(
            read.base.some(
                ({ name, version }: { name: string; version: string }) =>
                    name === "node" && version.startsWith("26."),
            ),
        );
        assert.equal((await computer.recreate()).state, "done");
        assert.notEqual(await computer.start(), before);
        await terminalShared();
        await rebuildWithSharedTools(t);
        await readInstalledOnPhone(t, id);
    },
);

test(
    "managed npm refuses a different package's bin and marks missing published links incomplete",
    { skip },
    async () => {
        await app!.computer.start();
        const outcome = await onComputer(`/usr/bin/python3 -I - <<'PY'
import json, runpy, tempfile
from pathlib import Path
m = runpy.run_path('/opt/nadi/nadi-packages')
with tempfile.TemporaryDirectory() as tmp:
    store = Path(tmp)
    stage, slots, links = (store / part for part in ('stage', 'npm', 'bin'))
    for path in (slots, links):
        path.mkdir()
    m['npm_tool'].__globals__.update(STORE=store, NPM=slots, NPM_BIN=links)
    name = 'c5-fixture-cli'
    modules = stage / 'node_modules'
    package, sibling, bins = (modules / part for part in (name, 'fixture-library', '.bin'))
    for path in (package, sibling, bins):
        path.mkdir(parents=True)
    for path in (package / 'main', package / 'extra', sibling / 'main'):
        path.write_text('#!/bin/sh\\nexit 0\\n')
        path.chmod(0o755)
    (package / 'package.json').write_text(json.dumps(dict(name=name, version='1.2.3', bin={'c5-primary': 'main', 'c5-extra': 'extra'})))
    (stage / 'package-lock.json').write_text('{"packages":{}}')
    (bins / 'c5-primary').symlink_to('../fixture-library/main')
    (bins / 'c5-extra').symlink_to('../c5-fixture-cli/extra')
    try:
        m['npm_tool'](lambda argv: None, stage, 'install', name, name)
        raise AssertionError('Published a different package executable')
    except m['Refused'] as error:
        assert str(error) == 'invalid-state', error
    slot = slots / name
    assert not slot.exists() and not list(links.iterdir())
    (stage / '.nadi-name').write_text(name)
    stage.rename(slot)
    primary_bin = slot / 'node_modules/.bin/c5-primary'
    (links / 'c5-primary').symlink_to(primary_bin)
    row, = [item for item in m['inventory']()['tools'] if item['name'] == name]
    assert row['incomplete'] and row['commands'] == [], row
    primary_bin.unlink()
    primary_bin.symlink_to('../c5-fixture-cli/main')
    row, = [item for item in m['inventory']()['tools'] if item['name'] == name]
    assert row['incomplete'] and row['commands'] == [{'path': str(links / 'c5-primary')}], row
    print('mismatched executable refused; only the verified published link was shown')
PY`);

        assert.match(outcome, /mismatched executable refused/);
    },
);

test(
    "managed Brew removal preserves an unrelated orphan on both valid and unknown requests",
    { skip, timeout: 120_000 },
    async () => {
        await app!.computer.start();
        await onComputer(
            "nadi-packages install brew zopfli && nadi-packages install brew libdeflate",
        );
        const cellar = "/home/linuxbrew/.linuxbrew/Cellar";
        const receipt = `${cellar}/libdeflate/*/INSTALL_RECEIPT.json`;

        // A harmless real keg with a native dependency receipt: Brew's own dry run must identify it as removable.
        await onComputer(
            `node -e 'const fs=require("node:fs"), p=process.argv[1], j=JSON.parse(fs.readFileSync(p)); j.installed_on_request=false; j.installed_as_dependency=true; fs.writeFileSync(p,JSON.stringify(j))' ${receipt}`,
        );
        assert.match(
            await onComputer(
                `HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ANALYTICS=1 HOMEBREW_CACHE=${PACKAGE_STORE}/cache/brew brew autoremove --dry-run`,
            ),
            /Would autoremove[\s\S]*libdeflate/,
        );
        const original = await onComputer(`sha256sum ${receipt}`);

        await refuseShared("remove brew noid-c5-rack-not-installed", "not-installed");
        assert.equal(await onComputer(`sha256sum ${receipt}`), original);
        const opt = "/home/linuxbrew/.linuxbrew/opt/zopfli";

        await onComputer(`mv ${opt} ${opt}.c5-saved && ln -s ${cellar}/libdeflate/* ${opt}`);

        try {
            await refuseShared("remove brew zopfli", "invalid-state");
            assert.equal(await onComputer(`sha256sum ${receipt}`), original);
        } finally {
            await onComputer(`mv -Tf ${opt}.c5-saved ${opt}`);
        }

        await onComputer(`nadi-packages remove brew zopfli && test ! -e ${cellar}/zopfli`);
        assert.equal(await onComputer(`sha256sum ${receipt}`), original);
    },
);

test(
    "BOT-MOVE: a Computer bot moves to Host and back across isolated ~/Nadi/bots and /nadi/bots roots",
    { skip },
    async () => {
        const computer = app!.computer;
        const user = owner(app!);
        const name = `Mv ${run}`;
        const slug = `mv-${run}`;
        const host = join(home, "Nadi", "bots", slug);

        assert.equal((await computer.recreate()).state, "done");
        await computer.start();
        assert.ok(await computer.hasWorkspaceBind(), "the fixture has the managed /nadi mount");
        app!.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
        const id = (await app!.bots.create(user, { name })).id;

        const move = async () => {
            const shown = (await moveBot(app!, user, id, { preview: true })) as MovePreview;

            assert.deepEqual(shown.blockers, []);
            await moveBot(app!, user, id, { ...shown, pause: [] });
        };

        assert.equal(app!.cwdOf(id), `/nadi/bots/${slug}`);
        await say(app!, id, "run echo from-computer > computer.txt");
        await move();
        assert.equal(app!.cwdOf(id), host);
        assert.equal(readFileSync(join(host, "computer.txt"), "utf8"), "from-computer\n");
        await say(app!, id, "run echo from-host > host.txt; pwd");
        assert.match((await modelTexts(app!, id)).at(-1)!, new RegExp(host), "pwd on Host");
        await move();
        await say(app!, id, "run cat host.txt; pwd");
        assert.match(
            (await modelTexts(app!, id)).at(-1)!,
            new RegExp(`from-host[\\s\\S]*/nadi/bots/${slug}`),
            "pwd in the Computer",
        );
        assert.equal(app!.onHost(id), false);
    },
);
