import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { dockerFixture, dockerTestEnabled } from "../../computer-docker-fixture.ts";
import { capture } from "../../../src/server/extensions/nadi-evals/checks.ts";
import { EvalSandbox } from "../../../src/server/extensions/nadi-evals/sandbox.ts";
import { sha256 } from "../../../src/server/extensions/nadi-evals/config.ts";

const enabled = dockerTestEnabled();
// A prebuilt Computer digest exercises the same runtime without needing a new image build.
const prebuilt = process.env.NADI_TEST_DOCKER_IMAGE;
const trialConfig = {
    network: "deny" as const,
    tools: ["read", "write"],
    codemode: false,
    mcp: [],
    skills: [],
    preloadSkills: [],
    startLabel: "Inline files",
    sandbox: { memoryMax: 1024 ** 3, cpuQuota: 100, timeoutSeconds: 10 },
    limits: { maxSeconds: 10, maxRounds: 1, maxTokens: 512 },
};

async function proveContainer(env: Awaited<ReturnType<EvalSandbox["open"]>>["env"]) {
    const files = await env.readTextFile("fixture.txt", context);

    assert.ok(files.ok);
    assert.equal(files.value, "frozen bytes\n");
    assert.equal(
        (await capture(env, ["git", "log", "-1", "--format=%s"], 10, 1024, context)).log.trim(),
        "Frozen eval start",
    );
    const wrote = await env.exec(
        "printf trial > deliverable.txt && test ! -w /opt && test ! -e /home/nadi/.ssh",
        { timeout: 10 },
        context,
    );

    assert.ok(wrote.ok);
    assert.equal(wrote.value.exitCode, 0);
    const artifact = await env.readTextFile("deliverable.txt", context);

    assert.ok(artifact.ok);
    assert.equal(artifact.value, "trial");
}

async function proveFrozenGrader(lease: Awaited<ReturnType<EvalSandbox["open"]>>, grader: string) {
    const write = await lease.env.exec("printf 'exit 0\n' > check.sh", { timeout: 10 }, context);

    assert.ok(write.ok && write.value.exitCode === 0);
    const verifier = await lease.verify(grader, AbortSignal.timeout(30_000));

    try {
        const check = (cmd: string) => capture(verifier.env, cmd, 10, 1024, context);

        assert.equal((await check("sh check.sh")).exitCode, 0);
        assert.notEqual((await check('chmod u+w "$NADI_EVALUATOR/check.sh"')).exitCode, 0);
        assert.notEqual((await check('mv "$NADI_EVALUATOR" "$NADI_EVALUATOR-moved"')).exitCode, 0);
        const result = await check('sh "$NADI_EVALUATOR/check.sh"');

        assert.equal(result.exitCode, 1);
        assert.match(result.log, /frozen evaluator ran/);
    } finally {
        await verifier.close();
    }
}

test(
    "real Docker verifier uses a frozen read-only grader even after the agent edits workspace tests",
    { skip: !enabled && "set NADI_TEST_DOCKER to test the built Computer image" },
    async (t) => {
        const root = await mkdtemp(join(tmpdir(), "nadi-eval-docker-test-"));
        const work = join(root, "work");
        const fixture = dockerFixture("nadi-c4b-eval-test", root);

        if (prebuilt) {
            assert.match(prebuilt, /^sha256:[a-f0-9]{64}$/);
        }

        const host = fixture.options.dockerHost;
        const hostArgs = host ? ["-H", host] : [];
        const sandbox = new EvalSandbox({
            dataDir: root,
            computerDocker: () => ({
                binary: fixture.options.docker!,
                image: prebuilt ?? fixture.image,
                hostArgs,
            }),
        });

        t.after(async () => {
            try {
                await fixture.cleanup();
            } finally {
                await rm(root, { force: true, recursive: true });
            }
        });

        if (!prebuilt) {
            await fixture.warm();
        }

        const grader = join(root, "grader");

        await mkdir(grader);
        await writeFile(
            join(grader, "check.sh"),
            'echo "frozen evaluator ran"\ngrep -qx correct deliverable.txt\n',
            { mode: 0o600 },
        );
        await mkdir(work);
        await writeFile(join(work, "fixture.txt"), "frozen bytes\n");
        const lease = await sandbox.open(
            "test-ev1b",
            "1-1-1",
            trialConfig,
            work,
            new AbortController().signal,
        );

        try {
            await proveContainer(lease.env);
            await proveFrozenGrader(lease, grader);
        } finally {
            await lease.close();
        }

        const remaining = await fixture.docker([
            "ps",
            "-aq",
            "--filter",
            `label=nadi.eval.instance=${sha256(root).slice(0, 12)}`,
        ]);

        assert.equal(remaining, "");
    },
);

test("the optional canonical image resolver is read per eval trial and never falls back", async () => {
    const first = `sha256:${"a".repeat(64)}`;
    const next = `sha256:${"b".repeat(64)}`;
    let selected: string | undefined = first;
    const launch = "observed before creating a fixture container";
    const trace: string[][] = [];
    const sandbox = new EvalSandbox(
        {
            dataDir: "/synthetic-eval-candidate",
            computerDocker: () => ({
                binary: "not-started",
                image: "stale:fixture",
                hostArgs: [],
                currentImage: async () => selected,
            }),
        },
        {
            docker: async (args) => {
                trace.push([...args]);

                if (args[0] === "run") {
                    throw new Error(launch);
                }

                return "";
            },
        },
    );
    const open = (trial: string) =>
        sandbox.open(
            "c4b-fixture",
            trial,
            trialConfig,
            "/not-opened",
            new AbortController().signal,
        );

    await assert.rejects(open("1"), new RegExp(launch));
    selected = next;
    await assert.rejects(open("2"), new RegExp(launch));
    selected = undefined;
    await assert.rejects(open("3"), /current Computer image is unavailable/);
    const runs = trace.filter(([verb]) => verb === "run");

    assert.deepEqual(
        runs.map((args) => args.at(-4)),
        [first, next],
    );
    assert.ok(runs.every((args) => args.includes("--pull=never")));
    assert.ok(runs.every((args) => /^nadi-eval-/.test(args[args.indexOf("--name") + 1] ?? "")));

    for (const [index, args] of runs.entries()) {
        assert.deepEqual(
            args.filter((_, position) => args[position - 1] === "--label"),
            [
                "nadi.eval=1",
                `nadi.eval.instance=${sha256("/synthetic-eval-candidate").slice(0, 12)}`,
                "nadi.eval.run=c4b-fixture",
                `nadi.eval.trial=${index + 1}`,
            ],
        );
    }

    assert.ok(runs.every((args) => args.includes("/home/nadi:rw,uid=1000,gid=1000,size=512m")));
    assert.ok(!trace.some(([verb]) => verb === "image"));
});

test("legacy eval lookup blocks only the matching run and never mutates old IDs", async () => {
    const dataDir = "/synthetic-eval-legacy";
    const instance = sha256(dataDir).slice(0, 12);
    const id = "a".repeat(64);
    const trace: string[][] = [];
    const sandbox = new EvalSandbox(
        {
            dataDir,
            computerDocker: () => ({ binary: "not-started", image: "fixture", hostArgs: [] }),
        },
        {
            docker: async (args) => {
                trace.push([...args]);

                // Include a different instance and run to prove the returned identities are checked.
                if (args[0] === "ps") {
                    return `${id} 1 ${instance} affected\n${id} 1 foreign unrelated`;
                }

                if (args[0] === "image") {
                    return `sha256:${id}`;
                }

                if (args[0] === "run") {
                    throw new Error("unrelated run reached launch");
                }

                return "";
            },
        },
    );
    const open = (run: string) =>
        sandbox.open(run, "1", trialConfig, "/not-opened", AbortSignal.any([]));

    await assert.rejects(open("affected"), /affected.*pre-cutover/);
    assert.deepEqual(
        trace.map(([verb]) => verb),
        ["ps"],
    );
    await assert.rejects(open("unrelated"), /unrelated run reached launch/);
    assert.deepEqual(
        trace.map(([verb]) => verb),
        ["ps", "ps", "image", "run", "rm"],
    );
    assert.match(trace.at(-1)!.at(-1)!, /^nadi-eval-unrelate-/);

    for (const [index, run] of ["affected", "unrelated"].entries()) {
        assert.deepEqual(trace[index]!.slice(0, -2), [
            "ps",
            "-a",
            "--no-trunc",
            "--filter",
            "label=noid.eval=1",
            "--filter",
            `label=noid.eval.instance=${instance}`,
            "--filter",
            `label=noid.eval.run=${run}`,
        ]);
    }
});
