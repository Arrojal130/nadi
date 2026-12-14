import { root, until } from "../../../helpers.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type TaskRef, taskProcesses } from "../../../../src/server/runtime/processes.ts";
import {
    WindowsProcesses,
    windowsLaunchStderr,
} from "../../../../src/server/runtime/windows-processes.ts";
import { minimalSpawnEnv } from "../../../../src/server/sessions/runs/background.ts";

const reference = (pid: number): TaskRef => ({
    pid,
    windowsJob: `v2-${randomUUID()}`,
    marker: "test",
    files: root,
    startedAt: Date.now(),
});

test("Windows restart uses the reserved job identity, never the persisted PID", async () => {
    const task = reference(999);
    const name = `Global\\NadiBackground-${task.windowsJob}`;
    const jobs = new Map([
        [name, 222],
        ["unrelated", task.pid],
    ]);
    const stops: string[] = [];
    const backend = new WindowsProcesses({
        shell: async () => "C:\\Program Files\\Git\\bin\\bash.exe",
        probe: async () => {},
        launch: async () => assert.fail("adoption must not spawn"),
        member: async (job) => {
            if (!jobs.has(job)) {
                throw new Error("cannot inspect job");
            }

            return jobs.get(job)!;
        },
        stop: async (job) => {
            stops.push(job);
            jobs.set(job, 0);
        },
    });
    const { windowsJob: _job, ...pidOnly } = task;

    assert.equal(await backend.members(pidOnly), undefined);
    assert.equal(await backend.find(reference(task.pid)), undefined);
    await backend.signal(pidOnly, "SIGKILL");
    const old = { ...task, windowsJob: task.windowsJob!.slice(3) };

    assert.equal(await backend.members(old), undefined);
    await backend.signal(old, "SIGKILL");
    assert.deepEqual(await backend.find(task), { pid: 222 });
    await assert.rejects(
        backend.signal(task, "SIGKILL", () => assert.fail("not private")),
        /not private/,
    );
    assert.deepEqual(stops, [], "no stop from a PID-only record or a refused request");
    await backend.signal(task, "SIGKILL");
    assert.deepEqual(stops, [name]);
    assert.deepEqual(await backend.members(task, true), []);
    assert.equal(jobs.get("unrelated"), 999);

    const failing = new WindowsProcesses({
        shell: async () => "C:\\Program Files\\Git\\bin\\bash.exe",
        probe: async () => {},
        launch: async () => assert.fail("unused"),
        member: async () => 222,
        stop: async () => {
            throw new Error("transient helper error");
        },
    });

    await assert.rejects(failing.signal(task, "SIGKILL"), /transient helper error/);
});

test("Windows environment preserves mixed-case PATH and system keys, not shell startup hooks or secrets", () => {
    assert.deepEqual(
        minimalSpawnEnv("win32", {
            Path: "path",
            SystemRoot: "system",
            UserProfile: "profile",
            TEMP: "temp",
            BASH_ENV: "startup",
            NADI_BACKGROUND_COMMAND: "outer",
            TEST_SERVICE_SECRET: "secret",
        }),
        { PATH: "path", SYSTEMROOT: "system", USERPROFILE: "profile", TEMP: "temp" },
    );
});

test("failed launcher diagnostics retain the actual error, not PowerShell CLIXML progress", () => {
    assert.equal(
        windowsLaunchStderr(
            '…cut>progress</S></Objs>\r\n#< CLIXML\r\n<Objs><S S="progress">Loading modules</S></Objs>\r\nAccess is denied.\r\n',
        ),
        "Access is denied.",
    );
});

test("an unsupported PowerShell probe retains bounded policy diagnostics", async () => {
    const reason = "Add-Type cannot run in Constrained Language mode.";
    const backend = new WindowsProcesses({
        shell: async () => "C:\\Program Files\\Git\\bin\\bash.exe",
        probe: async () => {
            throw new Error(reason + "x".repeat(5000));
        },
        launch: async () => assert.fail("probe failed before launch"),
        member: async () => 0,
        stop: async () => {},
    });
    const error = await backend.unsupported();

    assert.match(error ?? "", /cannot run in Constrained Language mode/);
    assert.ok(error!.length < 640);
    assert.equal(
        windowsLaunchStderr(`#< CLIXML\r\n<Objs><S S="Error">${reason}_x000D__x000A_</S></Objs>`),
        reason,
    );
});

const nativeWindowsOnly = {
    skip:
        process.platform === "win32"
            ? false
            : "requires Windows PowerShell, Git Bash and kernel jobs",
};
const childCommand = `"$NADI_TEST_NODE" -e 'require("node:fs").writeFileSync(process.env.NADI_TEST_PID_FILE, String(process.pid)); setInterval(() => {}, 1000)'`;

function childEnv(file: string): NodeJS.ProcessEnv {
    return {
        ...minimalSpawnEnv(),
        NADI_TEST_NODE: process.execPath.replaceAll("\\", "/"),
        NADI_TEST_PID_FILE: file.replaceAll("\\", "/"),
    };
}

function readPid(file: string): number {
    try {
        return Number(readFileSync(file, "utf8"));
    } catch {
        return 0;
    }
}

function spawnNodeParent(task: TaskRef, file: string, receipt: string) {
    const module = new URL("../../../../src/server/runtime/processes.ts", import.meta.url).href;
    const code = `
        import { taskProcesses } from ${JSON.stringify(module)};
        import { writeFileSync } from "node:fs";
        const backend = taskProcesses();
        const unsupported = await backend.unsupported();
        if (unsupported) throw new Error(unsupported);
        const { pid } = await backend.spawn(...${JSON.stringify([
            `${childCommand}; exit $?`,
            root,
            childEnv(file),
            task,
        ])});
        writeFileSync(${JSON.stringify(receipt)}, String(pid));
        setInterval(() => {}, 1000);
    `;

    return spawn(process.execPath, ["--input-type=module", "--eval", code], {
        stdio: ["ignore", "ignore", "inherit"],
    });
}

test(
    "native Windows adopts after killing the Node launcher; stop reaches descendants but not a reused PID",
    nativeWindowsOnly,
    async (t) => {
        const adopted = taskProcesses();
        const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
            stdio: "ignore",
        });
        const task = reference(unrelated.pid!);
        const file = join(root, "descendant pid.txt");
        const receipt = join(root, "launcher receipt.txt");
        const parent = spawnNodeParent(task, file, receipt);
        const parentExited = once(parent, "exit");

        t.after(async () => {
            parent.kill();
            unrelated.kill();
            await adopted.signal(task, "SIGKILL");
        });
        await until(
            () => {
                assert.equal(parent.exitCode, null, "Node launcher exited before handing off Bash");

                return readPid(file) > 0 && readPid(receipt) > 0;
            },
            "Bash and descendant PIDs",
            20_000,
        );
        const descendant = readPid(file);

        assert.notEqual(descendant, readPid(receipt));
        assert.equal(parent.kill("SIGKILL"), true);
        await parentExited;

        // Deliberately keep the unrelated PID in the adopted row: it is not the stop target.
        assert.ok(await adopted.find(task));
        assert.equal(await adopted.unsupported(), undefined);
        await assert.rejects(
            adopted.spawn("exit 0", root, minimalSpawnEnv(), task, () => {
                assert.fail("duplicate job creation must not reach launch authorization");
            }),
            /Could not start Git Bash.*job: .+/,
        );
        await adopted.signal(task, "SIGKILL");
        await until(
            async () => (await adopted.members(task, true))?.length === 0,
            "empty job after stop",
        );
        assert.throws(() => process.kill(descendant, 0), { code: "ESRCH" });
        assert.equal(process.kill(unrelated.pid!, 0), true);
    },
);

test(
    "native Windows closes a task's job and kills a leftover child when Bash exits",
    nativeWindowsOnly,
    async (t) => {
        const backend = taskProcesses();
        const task = reference(0);
        const file = join(root, "orphan pid.txt");

        t.after(() => backend.signal(task, "SIGKILL"));
        assert.equal(await backend.unsupported(), undefined);
        await backend.spawn(
            `${childCommand} & while [ ! -s "$NADI_TEST_PID_FILE" ]; do sleep 0.1; done; exit 0`,
            root,
            childEnv(file),
            task,
        );
        await until(() => readPid(file) > 0, "leftover child PID");
        await until(
            async () => (await backend.members(task, true))?.length === 0,
            "closed job after Bash exit",
        );
        assert.throws(() => process.kill(readPid(file), 0), { code: "ESRCH" });
    },
);
