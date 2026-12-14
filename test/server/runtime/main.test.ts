// The server process: how it starts and stops. Each test runs `src/server/main.ts` with its own data and Pi folders.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = mkdtempSync(join(tmpdir(), "nadi-main-"));

after(() => rmSync(root, { recursive: true, force: true }));
const MAIN = fileURLToPath(new URL("../../../src/server/main.ts", import.meta.url));
const LAUNCHER = fileURLToPath(new URL("../../../bin/nadi.js", import.meta.url));
const LEGACY_LAUNCHER = fileURLToPath(new URL("../../../bin/pi-pocket.js", import.meta.url));
/** Windows has no SIGUSR2 or SIGHUP to send: the launcher stops and starts the server there instead. */
const posix = process.platform === "win32" ? "POSIX signals only" : false;

/** A free port on this machine. */
async function freePort(): Promise<number> {
    const probe = createServer();

    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;

    await new Promise((resolve) => probe.close(resolve));

    return port;
}

function start(entry: string, home: string, args: string[], env: NodeJS.ProcessEnv, ipc = false) {
    mkdirSync(home, { recursive: true });
    const proc = spawn(process.execPath, [entry, "--cwd", home, ...args], {
        cwd: home,
        env: {
            HOME: home,
            PATH: home,
            PI_CODING_AGENT_DIR: join(home, "agent"),
            PI_POCKET_GUARD: "off",
            NOID_DOCKER: "false",
            ...env,
        },
        stdio: ipc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
    });
    let text = "";

    proc.stdout!.on("data", (chunk) => (text += chunk));
    proc.stderr!.on("data", (chunk) => (text += chunk));

    return { proc, output: () => text };
}

const bindArgs = (port: number, data: string) => ["--port", String(port), "--data", data];
const localEnv = (port: number, data: string) => ({
    NADI_HOST: "127.0.0.1",
    NADI_PORT: String(port),
    NADI_DIR: data,
});

function server(name: string, port: number | undefined, env: NodeJS.ProcessEnv = {}, ipc = false) {
    const home = join(root, name);
    const data = join(home, "data");
    const args = port === undefined ? [] : bindArgs(port, data);

    return { ...start(MAIN, home, args, env, ipc), data };
}

async function exit(
    proc: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    const [code, signal] = (await once(proc, "exit")) as [number | null, NodeJS.Signals | null];

    return { code, signal };
}

async function until(check: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
    const started = Date.now();

    while (!check()) {
        if (Date.now() - started > timeoutMs) {
            throw new Error(`Timed out waiting for ${what}`);
        }

        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}

async function stopChild(proc: ChildProcess, closed: Promise<unknown[]>) {
    proc.kill("SIGTERM");
    const timer = setTimeout(() => proc.kill("SIGKILL"), 15_000);

    try {
        return await closed;
    } finally {
        clearTimeout(timer);
    }
}

// The actual server's Claude discovery runs an executable at startup. Record only its data and cache paths.
function startupProbe(home: string): string {
    const probe = join(home, "claude-probe");

    mkdirSync(home, { recursive: true });
    writeFileSync(
        probe,
        `#!/bin/sh
legacy="$NOID_DIR$PI_POCKET_DIR$PI_POCKET_ACCESS$PI_POCKET_HOST$PI_POCKET_PORT"
legacy="$legacy$PI_POCKET_LAUNCHER$PI_POCKET_SUPERVISED$NOID_HOST_CUTOVER_UNTIL"
printf '%s\\n' "$NADI_DIR" "$legacy" "$NODE_COMPILE_CACHE" "$NADI_COMPILE_CACHE" "$NOID_COMPILE_CACHE" > "$HOME/startup-env"
echo '9.9.9 (Claude Code)'
`,
        { mode: 0o700 },
    );

    return probe;
}

function conflictingDataRoots(home: string) {
    return {
        NADI_DIR: join(home, "nadi-env"),
        NOID_DIR: join(home, "noid-env"),
        PI_POCKET_DIR: join(home, "pi-pocket-env"),
    };
}

function assertStartup(home: string, data: string, cache = "") {
    assert.ok(existsSync(join(data, "pocket.sqlite")), "database is in the selected root");
    assert.equal(
        readFileSync(join(home, "startup-env"), "utf8"),
        `${data}\n\n${cache}\n\n\n`,
        "only the canonical data variable is set at startup; only an operator cache reaches child commands",
    );
    assert.ok(Object.values(conflictingDataRoots(home)).every((other) => !existsSync(other)));
}

const legacyFlags = {
    PI_POCKET_LAUNCHER: "1",
    PI_POCKET_SUPERVISED: "1",
    NOID_COMPILE_CACHE: "1",
    PI_POCKET_ACCESS: "local",
    PI_POCKET_HOST: "127.0.0.1",
    PI_POCKET_PORT: "invalid",
};
const conflictingFlags = {
    ...legacyFlags,
    NADI_LAUNCHER: "0",
    NADI_SUPERVISED: "0",
    NADI_COMPILE_CACHE: "0",
};

for (const [name, flags, managed] of [
    ["legacy flags", legacyFlags, true],
    ["Nadi flags overriding legacy flags", conflictingFlags, false],
] as const) {
    test(`direct server launch with IPC and ${name}`, { skip: posix }, async () => {
        const home = join(root, name);
        const cache = join(home, "compile");
        const port = await freePort();
        const { proc, data, output } = server(
            name,
            port,
            {
                ...flags,
                ...conflictingDataRoots(home),
                NODE_COMPILE_CACHE: cache,
                NOID_CLAUDE_CLI: startupProbe(home),
            },
            true,
        );
        const closed = once(proc, "close");
        let ready = false;

        proc.on("message", (message: { type?: string }) => (ready = message.type === "ready"));

        try {
            await until(() => ready || output().includes("/login?token="), "server startup");
            assert.equal(ready, managed, "owned startup handshake");
            assertStartup(home, data, managed ? "" : cache);
            const restart = await fetch(`http://127.0.0.1:${port}/api/restart`, {
                method: "POST",
                headers: { "x-pocket": "1" },
            });

            assert.equal(restart.status, managed ? 200 : 409);

            if (managed) {
                assert.deepEqual(await closed, [75, null]);
            }
        } finally {
            await stopChild(proc, closed);
        }

        assert.equal(output().includes("/login?token="), !managed, "owner link display");
    });
}

function launcher(home: string, port: number, environmentOnly: boolean) {
    const data = join(home, "data");
    const args = environmentOnly
        ? ["--no-owner-link"]
        : ["--access", "local", "--host", "127.0.0.1", ...bindArgs(port, data)];
    const externalCache = environmentOnly ? join(home, "external-compile") : undefined;
    const flags = environmentOnly
        ? { NADI_ACCESS: "local", ...localEnv(port, data) }
        : {
              ...conflictingDataRoots(home),
              NADI_ACCESS: "tailscale-serve",
              NADI_HOST: "127.0.0.2",
              NADI_PORT: "invalid",
          };

    return {
        ...start(environmentOnly ? LAUNCHER : LEGACY_LAUNCHER, home, args, {
            ...flags,
            NO_COLOR: "1",
            ...conflictingFlags,
            NADI_COMPILE_CACHE: externalCache === undefined ? "0" : "1",
            NODE_COMPILE_CACHE: externalCache,
            NOID_CLAUDE_CLI: startupProbe(home),
        }),
        data,
        externalCache,
    };
}

for (const hideOwnerLink of [false, true]) {
    const mode = hideOwnerLink ? "with --no-owner-link" : "by default";

    test(
        `the launcher keeps its sign-in output policy across a restart ${mode}`,
        { skip: process.platform !== "linux" && "Linux user-service fixture" },
        async () => {
            const home = mkdtempSync(join(root, "launcher-"));
            const port = await freePort();
            const url = `http://127.0.0.1:${port}`;
            const { proc, output, data, externalCache } = launcher(home, port, hideOwnerLink);
            const lock = join(data, "harness.lock");
            const closed = once(proc, "close");
            let restartFrom = 0;

            try {
                await until(
                    () => output().includes("● running") || proc.exitCode !== null,
                    "the launcher to show its running panel",
                );
                assert.ok(
                    output().includes("Nadi  ● running"),
                    "the launcher shows its Nadi running panel",
                );
                assert.ok(output().includes("Starting Nadi ("), "the start status names Nadi");
                assert.ok(output().includes(url), "the panel shows the local address");
                assertStartup(home, data, externalCache);
                assert.ok(!output().includes("Nadi is running."), "no standalone server banner");
                assert.equal(
                    existsSync(join(data, "cache", "compile")),
                    externalCache === undefined,
                );
                const me = await fetch(`${url}/api/me`);

                assert.equal(me.status, 200);
                assert.equal((await me.json()).user.role, "owner");

                await assert.rejects(
                    fetch(`http://127.0.0.2:${port}/api/me`),
                    (error: Error) =>
                        (error.cause as NodeJS.ErrnoException)?.code === "ECONNREFUSED",
                );

                const childPid = Number(readFileSync(lock, "utf8"));
                const { ownerToken } = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
                const login = `/login?token=${encodeURIComponent(ownerToken)}`;

                assert.equal(
                    output().includes(login),
                    !hideOwnerLink,
                    "initial owner link visibility",
                );
                restartFrom = output().length;
                const restart = await fetch(`${url}/api/restart`, {
                    method: "POST",
                    headers: { "x-pocket": "1" },
                });

                assert.equal(restart.status, 200);
                await until(
                    () => output().slice(restartFrom).includes("Server restarted."),
                    "the replacement child to be ready",
                );
                assert.notEqual(Number(readFileSync(lock, "utf8")), childPid);
                assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
                assert.equal((await fetch(`${url}/api/me`)).status, 200);
            } finally {
                assert.deepEqual(await stopChild(proc, closed), [0, null]);
            }

            assert.ok(
                !output().slice(restartFrom).includes("/login?token="),
                "no link during restart and shutdown",
            );
            assert.ok(output().includes("Stopping Nadi…"), "the stop status names Nadi");
            assert.ok(!existsSync(lock), "the server released its lock");
            assert.ok(!existsSync(join(data, "launcher.lock")), "the launcher released its lock");
        },
    );
}

test("Tailscale Serve rejects an explicit host from the environment", async () => {
    const home = mkdtempSync(join(root, "serve-host-"));
    const data = join(home, "data");
    const { proc, output } = start(LAUNCHER, home, bindArgs(await freePort(), data), {
        NADI_ACCESS: "tailscale-serve",
        NADI_HOST: "127.0.0.2",
    });
    const closed = once(proc, "close");

    try {
        await until(() => proc.exitCode !== null, "refusal before startup", 5000);
        assert.deepEqual(await closed, [1, null]);
        assert.match(output(), /tailscale-serve keeps the server on 127\.0\.0\.1/);
        assert.ok(!existsSync(join(data, "pocket.sqlite")));
    } finally {
        await stopChild(proc, closed);
    }
});

async function assertDuplicateLauncherRefused(home: string, args: string[]) {
    const competing = start(LAUNCHER, home, ["--port", String(await freePort()), ...args], {});
    const closed = once(competing.proc, "close");

    try {
        await until(() => competing.proc.exitCode !== null, "duplicate launcher refusal", 5000);
        assert.deepEqual(await closed, [1, null]);
        assert.match(competing.output(), /already running/);
    } finally {
        await stopChild(competing.proc, closed);
    }
}

test(
    "fresh and existing homes use one store, and explicit selection resolves a conflict",
    { skip: posix },
    async () => {
        const fresh = join(root, "fresh-default");
        const existing = join(root, "existing-default");
        const oldData = join(existing, ".noid");
        const newData = join(existing, ".nadi");
        const cli = ["--access", "local", "--no-owner-link"];

        async function open(
            entry: string,
            home: string,
            args: string[] = [],
            check?: () => Promise<void>,
        ) {
            const port = await freePort();
            const { proc, output } = start(entry, home, ["--port", String(port), ...args], {});
            const closed = once(proc, "close");

            try {
                await until(
                    () =>
                        output().includes("● running") ||
                        output().includes("Nadi is running.") ||
                        proc.exitCode !== null,
                    "ready server",
                );
                assert.equal(proc.exitCode, null, output());
                await check?.();
                const response = await fetch(`http://127.0.0.1:${port}/api/me`);

                assert.equal(response.status, 200);

                return (await response.json()).user.id;
            } finally {
                await stopChild(proc, closed);
            }
        }

        await open(MAIN, fresh);
        assert.ok(existsSync(join(fresh, ".nadi", "pocket.sqlite")));
        assert.ok(!existsSync(join(fresh, ".noid")));

        const owner = await open(MAIN, existing, ["--data", oldData]);

        const copiedUnit = [...cli, "--data", oldData];

        assert.equal(
            await open(LEGACY_LAUNCHER, existing, copiedUnit, () =>
                assertDuplicateLauncherRefused(existing, copiedUnit),
            ),
            owner,
        );
        assert.equal(await open(LAUNCHER, existing, cli), owner);
        assert.ok(!existsSync(newData));
        symlinkSync(oldData, newData, "dir");
        assert.equal(await open(LAUNCHER, existing, cli), owner);
        rmSync(newData);
        mkdirSync(newData);

        for (const [entry, args] of [
            [MAIN, []],
            [LAUNCHER, cli],
        ] as const) {
            const { proc, output } = start(entry, existing, [...args], {});

            assert.equal((await exit(proc)).code, 1);
            assert.match(output(), /two different data folders/);
        }

        assert.ok(!existsSync(join(newData, "pocket.sqlite")));
        assert.equal(await open(LAUNCHER, existing, [...cli, "--data", oldData]), owner);
    },
);

test("a taken port stops the server before it opens the database", async () => {
    const blocker = createServer();
    const port = await freePort();

    await new Promise<void>((resolve) => blocker.listen(port, "127.0.0.1", resolve));

    try {
        const { proc, data, output } = server("taken", undefined, {
            PI_POCKET_PORT: String(port),
            PI_POCKET_DIR: join(root, "taken", "data"),
        });

        assert.deepEqual(await exit(proc), { code: 78, signal: null });
        assert.match(output(), /already in use/);
        assert.equal(
            existsSync(join(data, "pocket.sqlite")),
            false,
            "no database was opened, so no work resumed",
        );
        assert.equal(existsSync(join(data, "harness.lock")), false);
    } finally {
        blocker.close();
    }
});

/**
 * Whether a process handles SIGUSR2 (signal 12) by now, from its caught-signal mask in Linux's /proc; undefined where
 * that cannot be read. Node takes a while to start on a busy machine: until then, the signal's default would end it.
 */
function catchesRestart(pid: number): boolean | undefined {
    try {
        const mask = /^SigCgt:\s*([0-9a-f]+)$/m.exec(
            readFileSync(`/proc/${pid}/status`, "utf8"),
        )?.[1];

        return mask === undefined ? undefined : (BigInt(`0x${mask}`) & (1n << 11n)) !== 0n;
    } catch {
        return undefined;
    }
}

test(
    "a restart asked for while starting waits for the start, then restarts",
    { skip: posix },
    async () => {
        const { proc, data } = server("early", await freePort());
        // As soon as the server listens for it, which is before it starts loading the app; elsewhere, a moment in.
        const until = Date.now() + 5000;

        while (catchesRestart(proc.pid!) === false && Date.now() < until) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }

        if (catchesRestart(proc.pid!) === undefined) {
            await new Promise((resolve) => setTimeout(resolve, 300));
        }

        proc.kill("SIGUSR2");
        assert.deepEqual(await exit(proc), { code: 75, signal: null });
        assert.equal(
            existsSync(join(data, "harness.lock")),
            false,
            "it closed the database on the way out",
        );
    },
);

test(
    "without IPC the server prints the standalone banner even with launcher flags and stops on SIGHUP",
    { skip: posix },
    async () => {
        const port = await freePort();
        const home = join(root, "hup");
        const { proc, data, output } = server("hup", undefined, {
            PI_POCKET_LAUNCHER: "1",
            NADI_LAUNCHER: "1",
            PI_POCKET_HOST: "127.0.0.2",
            PI_POCKET_PORT: "invalid",
            ...localEnv(port, join(home, "data")),
            NOID_CLAUDE_CLI: startupProbe(home),
        });
        const closed = once(proc, "close");

        try {
            await until(
                () => output().includes("Nadi is running.") || proc.exitCode !== null,
                "the server to start",
            );
            assert.ok(output().includes("Nadi is running."), "no IPC means standalone startup");
            assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
            assertStartup(home, data);
            proc.kill("SIGHUP");
            assert.deepEqual(await closed, [0, null]);
        } finally {
            await stopChild(proc, closed);
        }

        assert.equal(existsSync(join(data, "harness.lock")), false);
    },
);
