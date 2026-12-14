import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
    symlinkSync,
    lstatSync,
    copyFileSync,
    cpSync,
    existsSync,
    mkdtempSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { shellCheck } from "../../../src/launcher/doctor.ts";
import {
    ESSENTIALS_CATALOG,
    formatEssentialsSummary,
    probeHostEssentials,
} from "../../../src/essentials.ts";
import { waitForNadiReady } from "../../../src/launcher/running.ts";
import { controlManagedService, inspectManagedService } from "../../../src/launcher/service.ts";
import { fileService } from "../../../src/launcher/service-files.ts";
import { launchOptions, type Execute } from "../../../src/launcher/service-launch.ts";
import { windowsService } from "../../../src/launcher/service-windows.ts";

const run = promisify(execFile);
const entry = resolve(import.meta.dirname, "../../../bin/nadi.js");
const success = { status: 0, stdout: "" };

function temp(t: TestContext): string {
    const folder = mkdtempSync(join(tmpdir(), "nadi setup é-"));

    t.after(() => rmSync(folder, { recursive: true, force: true }));

    return folder;
}

function useHome(t: TestContext, folder: string): void {
    const { HOME, XDG_CONFIG_HOME } = process.env;

    process.env.HOME = folder;
    process.env.XDG_CONFIG_HOME = folder;
    t.after(() => {
        for (const [key, value] of Object.entries({ HOME, XDG_CONFIG_HOME })) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    });
}

test("doctor is read-only, recognizes Nadi's local manifest, and fails for an unrelated listener", async (t) => {
    const home = temp(t);
    const data = join(home, "new data");
    const marker = "fixture-provider-presence-only";
    let nadi = true;
    const server = createServer((request, response) => {
        if (nadi && request.url === "/manifest.webmanifest") {
            response.setHeader("content-type", "application/manifest+json");
            response.end(JSON.stringify({ name: "Nadi", start_url: "/" }));
        } else {
            response.writeHead(404).end();
        }
    });

    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    t.after(() => server.close());
    const address = server.address();

    assert.ok(address && typeof address !== "string");
    const doctor = (provider?: string) =>
        run(
            process.execPath,
            [entry, "doctor", "--json", "--data", data, "--port", String(address.port)],
            {
                env: {
                    HOME: home,
                    USERPROFILE: home,
                    PI_CODING_AGENT_DIR: join(home, "pi"),
                    PATH: process.env.PATH,
                    SystemRoot: process.env.SystemRoot,
                    PROGRAMFILES: process.env.PROGRAMFILES,
                    NADI_BROWSER_PATH: process.execPath,
                    NADI_DOCKER: join(home, "no-docker"),
                    OPENAI_API_KEY: provider,
                },
            },
        );
    const { stdout } = await doctor();
    const { ok, checks } = JSON.parse(stdout);

    assert.equal(ok, true);
    assert.deepEqual(
        checks.map(({ id }: { id: string }) => id),
        [
            "node",
            "dependencies",
            "git",
            "shell",
            "provider",
            "browser",
            "docker",
            "tailscale",
            "port",
            "data",
        ],
    );
    assert.equal(checks.find(({ id }: { id: string }) => id === "provider").status, "optional");
    assert.match(checks.find(({ id }: { id: string }) => id === "port").detail, /already running/);
    const withKey = await doctor(marker);

    assert.ok(!withKey.stdout.includes(marker) && !withKey.stderr.includes(marker));
    assert.deepEqual(readdirSync(home), [], "doctor must not create data or Pi config");

    nadi = false;
    writeFileSync(data, "not a directory");
    await assert.rejects(doctor(), (error: { code: number; stdout: string }) => {
        assert.equal(error.code, 1);
        assert.deepEqual(
            JSON.parse(error.stdout)
                .checks.filter(({ blocking }: { blocking: boolean }) => blocking)
                .map(({ id }: { id: string }) => id),
            ["port", "data"],
        );
        assert.equal(readFileSync(data, "utf8"), "not a directory");

        return true;
    });
});

test("doctor reports blocking dependencies from an extracted tree before npm ci", async (t) => {
    const folder = temp(t);
    const checkout = join(folder, "uninstalled checkout");
    const repo = resolve(import.meta.dirname, "../../..");
    const data = join(folder, "uncopied data");
    const unrelated = createServer((_, response) => response.writeHead(404).end());

    await new Promise<void>((ready) => unrelated.listen(0, "127.0.0.1", ready));
    t.after(() => unrelated.close());
    const { port } = unrelated.address() as { port: number };

    mkdirSync(join(checkout, "src/server/browser"), { recursive: true });
    cpSync(join(repo, "bin"), join(checkout, "bin"), { recursive: true });
    cpSync(join(repo, "src/launcher"), join(checkout, "src/launcher"), { recursive: true });

    for (const path of [
        "package.json",
        "src/data-dir.ts",
        "src/essentials.ts",
        "src/npm-cli.ts",
        "src/restore-marker.ts",
        "src/server/browser/discovery.ts",
    ]) {
        copyFileSync(join(repo, path), join(checkout, path));
    }

    for (const flags of [[], ["--essentials"]]) {
        await assert.rejects(
            run(
                process.execPath,
                [
                    join(checkout, "bin/nadi.js"),
                    "doctor",
                    ...flags,
                    "--json",
                    "--data",
                    data,
                    "--port",
                    String(port),
                ],
                {
                    env: {
                        HOME: folder,
                        USERPROFILE: folder,
                        PI_CODING_AGENT_DIR: join(folder, "pi"),
                        SystemRoot: process.env.SystemRoot,
                        PATH: checkout,
                        NADI_DOCKER: join(folder, "no-docker"),
                        NADI_BROWSER_PATH: process.execPath,
                    },
                },
            ),
            (error: { code: number; stdout: string }) => {
                const report = JSON.parse(error.stdout);

                assert.equal(error.code, 1);
                assert.equal(report.ok, false);
                assert.ok(
                    report.checks.some(
                        ({ id, blocking }: { id: string; blocking: boolean }) =>
                            id === "dependencies" && blocking,
                    ),
                );
                assert.equal(existsSync(data), false);
                assert.equal("essentials" in report, flags.length > 0);

                if (flags.length) {
                    assert.equal(report.essentials.target, "host");
                    assert.equal(report.essentials.items.length, ESSENTIALS_CATALOG.length);
                    assert.match(report.essentials.summary, /^Runtime tools: host /);
                }

                return true;
            },
        );
    }
});

test(
    "systemd service uses the template, cannot replace a hand-written unit and leaves data behind",
    {
        skip: process.platform === "win32",
    },
    (t) => {
        const home = temp(t);

        useHome(t, home);
        const unit = join(home, "systemd", "user", "nadi.service");
        const data = join(home, "data é %h $FOO");
        const launch = launchOptions({ data, port: "49876" });
        const changes: string[][] = [];

        const fake: Execute = (binary, args) => {
            assert.equal(binary, "systemctl");
            assert.equal(args[0], "--user");

            if (args[1] === "show") {
                return existsSync(unit)
                    ? {
                          status: 0,
                          stdout: `LoadState=loaded\nFragmentPath=${unit}\nUnitFileState=enabled\nActiveState=inactive`,
                      }
                    : { status: 1, stdout: "LoadState=not-found\nActiveState=inactive" };
            }

            changes.push(args.slice(1));

            return success;
        };

        mkdirSync(dirname(unit), { recursive: true });
        mkdirSync(data);
        writeFileSync(join(data, "keep"), "owner data");
        writeFileSync(unit, "[Service]\nExecStart=/my/manual/nadi\n");

        for (const action of ["install", "uninstall"] as const) {
            assert.throws(() => fileService("linux", action, launch, fake), /not managed/);
        }

        assert.match(fileService("linux", "status", undefined, fake), /not managed/);
        assert.equal(readFileSync(unit, "utf8"), "[Service]\nExecStart=/my/manual/nadi\n");
        assert.deepEqual(changes, []);
        rmSync(unit);

        assert.match(fileService("linux", "install", launch, fake), /next login/);
        const installed = readFileSync(unit, "utf8");

        assert.match(installed, /Restart=on-failure/);
        assert.match(installed, /"--access" "local" "--host" "127\.0\.0\.1" "--no-owner-link"/);
        assert.match(installed, /data é %%h \$\$FOO" "--port" "49876"/);
        fileService("linux", "install", launch, fake);
        assert.equal(readFileSync(unit, "utf8"), installed);
        assert.match(fileService("linux", "status", undefined, fake), /enabled; inactive/);
        const wants = join(dirname(unit), "default.target.wants");
        const own = join(wants, "nadi.service");
        const added = join(dirname(unit), "assistant.service");

        mkdirSync(wants);
        symlinkSync(unit, own);
        symlinkSync(unit, added);
        fileService("linux", "uninstall", undefined, fake);
        assert.equal(existsSync(unit), false);
        assert.throws(() => lstatSync(own), /ENOENT/);
        assert.ok(lstatSync(added).isSymbolicLink(), "a link the owner added stays");
        assert.equal(readFileSync(join(data, "keep"), "utf8"), "owner data");
        assert.deepEqual(changes, [
            ["daemon-reload"],
            ["enable", "nadi.service"],
            ["daemon-reload"],
            ["enable", "nadi.service"],
            ["stop", "nadi.service"],
            ["daemon-reload"],
        ]);
    },
);

test(
    "launchd installs at login and generates XML-safe absolute arguments",
    {
        skip: process.platform === "win32",
    },
    (t) => {
        const home = temp(t);

        useHome(t, home);
        const launch = launchOptions({ data: join(home, "<a & b>"), port: "49876" });
        const calls: string[] = [];

        const fake: Execute = (binary, args) => {
            assert.equal(binary, "/bin/launchctl");
            calls.push(args[0]!);

            return args[0] === "print" ? { status: 113, stdout: "" } : success;
        };

        fileService("darwin", "install", launch, fake);
        const file = join(home, "Library", "LaunchAgents", "com.nadi.launcher.plist");
        const installed = readFileSync(file, "utf8");

        assert.match(installed, /<key>RunAtLoad<\/key><true\/>/);
        assert.match(installed, /<string>[^<]+&lt;a &amp; b&gt;<\/string>/);
        assert.match(installed, /<string>--port<\/string>\s+<string>49876<\/string>/);
        assert.deepEqual(calls, ["print-disabled", "print", "enable"]);
        fileService("darwin", "uninstall", undefined, fake);
        assert.equal(existsSync(file), false);
    },
);

for (const platform of ["linux", "darwin"] as const) {
    test(
        `${platform}: start, stop and restart keep the registration and refuse a foreign one`,
        { skip: process.platform === "win32" },
        (t) => {
            const home = temp(t);

            useHome(t, home);
            const linux = platform === "linux";
            const file = linux
                ? join(home, "systemd", "user", "nadi.service")
                : join(home, "Library", "LaunchAgents", "com.nadi.launcher.plist");
            const data = join(home, 'a "b" \\ %h $FOO & <é>');
            const launch = launchOptions({ data, port: "49876" });
            let running = false;
            let dropIn = "";
            let calls: string[] = [];

            const fake: Execute = (_, args) => {
                const [verb] = linux ? args.slice(1) : args;

                if (verb === "show") {
                    return {
                        status: 0,
                        stdout: `LoadState=loaded\nFragmentPath=${file}\nDropInPaths=${dropIn}\nActiveState=${running ? "active" : "inactive"}`,
                    };
                }

                if (verb === "print") {
                    return running
                        ? { status: 0, stdout: `\tpath = ${file}\n\tstate = running` }
                        : { status: 113, stdout: "" };
                }

                if (verb !== "print-disabled") {
                    calls.push((linux ? args.slice(1) : args).join(" "));
                }

                return success;
            };

            const inspect = () => inspectManagedService(fake, platform);

            const control = (action: "start" | "stop" | "restart") => {
                calls = [];
                controlManagedService(action, fake, platform);

                return calls;
            };

            assert.deepEqual(inspect(), { managed: false, foreign: false, active: false });
            assert.throws(() => control("start"), /not installed/);
            mkdirSync(dirname(file), { recursive: true });
            fileService(platform, "install", launch, fake);
            const installed = readFileSync(file, "utf8");
            const target = { checkout: launch.checkout, data, port: 49_876 };

            assert.deepEqual(inspect(), {
                managed: true,
                foreign: false,
                active: false,
                ...target,
            });
            const job = `gui/${process.getuid!()}`;

            assert.deepEqual(
                control("start"),
                linux ? ["start nadi.service"] : [`bootstrap ${job} ${file}`],
            );
            running = true;
            assert.equal(inspect().active, true);
            assert.deepEqual(
                control("restart"),
                linux ? ["restart nadi.service"] : [`kickstart -k ${job}/com.nadi.launcher`],
            );
            assert.deepEqual(
                control("stop"),
                linux ? ["stop nadi.service"] : [`bootout ${job}/com.nadi.launcher`],
            );
            assert.equal(readFileSync(file, "utf8"), installed);

            // Ours, but the service manager cannot be asked: not the same as no service.
            const offline: Execute = () => ({ status: 1, stdout: "" });

            assert.deepEqual(inspectManagedService(offline, platform), {
                ...{ managed: true, foreign: false, active: false, unknown: true },
                ...target,
            });

            if (linux) {
                dropIn = "/etc/override.conf";
                assert.deepEqual(inspect(), { managed: false, foreign: true, active: true });
                assert.throws(() => control("stop"), /not managed/);
                assert.deepEqual(calls, []);
                dropIn = "";
            }

            writeFileSync(file, "written by hand");
            assert.equal(inspect().foreign, true);

            for (const action of ["start", "stop", "restart"] as const) {
                assert.throws(() => control(action), /not managed/);
                assert.deepEqual(calls, []);
            }
        },
    );
}

test("Windows reads its task back, and stops Nadi without deleting the task", () => {
    const checkout = "C:\\User's Files\\été Nadi";
    const data = 'D:\\a "b"\\';
    const launch = {
        node: "C:\\node.exe",
        checkout,
        args: [`${checkout}\\bin\\nadi.js`, "--data", data, "--port", "49876"],
    };
    let script = "";
    let stdout = "";

    const fake: Execute = (_, args) => {
        script = Buffer.from(args[3]!, "base64").toString("utf16le");

        return { status: 0, stdout };
    };

    windowsService("install", launch, "C:\\Windows\\System32", fake);
    const task = { state: 4, checkout, arguments: /Arguments = '(.+)'/.exec(script)![1]! };

    stdout = Buffer.from(JSON.stringify(task)).toString("base64");
    assert.deepEqual(inspectManagedService(fake, "win32"), {
        ...{ managed: true, foreign: false, active: true },
        ...{ checkout, data, port: 49_876 },
    });
    stdout = "A registration exists but is not managed by nadi service.";
    assert.equal(inspectManagedService(fake, "win32").foreign, true);
    stdout = "absent";
    assert.equal(inspectManagedService(fake, "win32").unknown, undefined);
    assert.equal(inspectManagedService(() => ({ status: 1, stdout: "" }), "win32").unknown, true);

    for (const [action, kills, runs] of [
        ["start", false, true],
        ["stop", true, false],
        ["restart", true, true],
    ] as const) {
        controlManagedService(action, fake, "win32");
        assert.match(script, /-cne 'Managed by nadi service[^]*exit 1\n\}/);
        assert.equal(/taskkill\.exe' \/T \/F \/PID \$instance\.EnginePID/.test(script), kills);
        assert.equal(script.includes("$task.Run($null)"), runs);
        assert.doesNotMatch(script, /DeleteTask/);
    }
});

test("Nadi is ready only once its database is open, not when its static files answer", async (t) => {
    let status = 503;
    const server = createServer((request, response) => {
        if (request.url === "/manifest.webmanifest") {
            response.setHeader("content-type", "application/manifest+json");
            response.end(JSON.stringify({ name: "Nadi", start_url: "/" }));
        } else {
            response.writeHead(request.url === "/api/me" ? status : 404).end();
        }
    });

    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    t.after(() => server.close());
    const { port } = server.address() as { port: number };

    assert.equal(await waitForNadiReady(port, 300), false);
    setTimeout(() => (status = 401), 300);
    assert.equal(await waitForNadiReady(port, 10_000), true);
});

test("Windows generates a create-only, least-privilege task with a GUI script host", () => {
    const checkout = "C:\\User's Files\\été Nadi";
    const launch = {
        node: "C:\\Program Files\\nodejs\\node.exe",
        checkout,
        args: [`${checkout}\\bin\\nadi.js`, "--data", "D:\\données", "--port", "49876"],
    };

    const fake: Execute = (binary, args) => {
        assert.equal(binary, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
        const script = Buffer.from(args[3]!, "base64").toString("utf16le");

        assert.match(script, /\$name = "Nadi-\$sid"/);
        assert.match(script, /RunLevel = 0/);
        assert.match(script, /Triggers\.Create\(9\)/);
        assert.match(
            script,
            /RegisterTaskDefinition\(\$name, \$definition, 2, \$sid, \$null, 3, \$null\)/,
        );
        assert.match(script, /wscript\.exe/);
        assert.match(script, /User''s Files\\été Nadi/);
        // The task passes the command as hex: WScript would drop its quotes.
        const hex = /nadi-logon\.wsf" ([0-9a-f]+)'/.exec(script)![1]!;
        const command = String.fromCharCode(
            ...hex.match(/.{4}/g)!.map((unit) => Number.parseInt(unit, 16)),
        );

        assert.ok(command.startsWith('"C:\\Program Files\\nodejs\\node.exe" "'));
        assert.ok(command.endsWith('"--data" "D:\\données" "--port" "49876"'));

        return { status: 0, stdout: "Registered" };
    };

    assert.equal(windowsService("install", launch, "C:\\Windows\\System32", fake), "Registered");
});

test(
    "Unix installer locates its own folder and propagates doctor status after npm ci",
    {
        skip: process.platform === "win32",
    },
    async (t) => {
        const folder = temp(t);
        const stub = (name: string, script: string) =>
            writeFileSync(join(folder, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 });

        writeFileSync(
            join(folder, "install.sh"),
            readFileSync(new URL("../../../install.sh", import.meta.url)),
        );
        stub(
            "node",
            'case "$2" in --check-node) exit 0;; doctor) test -f npm-ran && exit 17;; esac; exit 99',
        );
        stub("npm", 'test "$1" = ci && echo ok > npm-ran');
        mkdirSync(join(folder, "bin"));
        writeFileSync(join(folder, "bin", "nadi.js"), "");
        await assert.rejects(
            run("sh", [join(folder, "install.sh"), "--data", join(folder, "unused")], {
                cwd: tmpdir(),
                env: { PATH: `${folder}:/usr/bin:/bin` },
            }),
            { code: 17 },
        );
        assert.equal(readFileSync(join(folder, "npm-ran"), "utf8"), "ok\n");
    },
);

test(
    "a piped install.sh ignores the current checkout, installs the newest release or main, and keeps other commands",
    { skip: process.platform === "win32" },
    async (t) => {
        const folder = temp(t);
        const [seed, other, home, fakes] = ["seed", "other", "it's $HOME", "fakes"].map((name) =>
            join(folder, name),
        ) as [string, string, string, string];
        const script = resolve(import.meta.dirname, "../../../install.sh");
        const env = {
            HOME: home,
            PATH: `${fakes}:${dirname(process.execPath)}:/usr/bin:/bin`,
            NADI_REPO_URL: join(folder, "remote.git"),
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
        };
        const author = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid"];

        const git = (cwd: string, ...args: string[]) =>
            execFileSync("git", [...author, ...args], { cwd, env, encoding: "utf8" }).trim();

        const install = (options: string, vars: object = {}) =>
            run("sh", ["-c", `sh -s -- ${options} < "$0"`, script], {
                cwd: other,
                env: { ...env, ...vars },
            });

        execFileSync("sh", ["-n", script]);

        for (const path of [seed, other]) {
            mkdirSync(join(path, "bin"), { recursive: true });
            writeFileSync(
                join(path, "bin", "nadi.js"),
                'console.log("ran", process.argv.slice(2).join(" "));',
            );
        }

        mkdirSync(home);
        mkdirSync(fakes);
        writeFileSync(
            join(fakes, "npm"),
            "#!/bin/sh\ntest ! -e ../npm-fails && mkdir node_modules\n",
            {
                mode: 0o700,
            },
        );
        git(seed, "init", "-q", "-b", "main");
        git(seed, "add", ".");
        git(seed, "commit", "-qm", "first");
        git(folder, "clone", "-q", "--bare", seed, env.NADI_REPO_URL);
        await assert.rejects(install(""), /no release[^]*--channel main/);

        for (const tag of ["v0.9.0", "v0.10.0", "v0.11.0-rc.1"]) {
            git(seed, "commit", "-q", "--allow-empty", "-m", tag);
            git(seed, "tag", "-am", tag, tag);
        }

        git(seed, "push", "-q", "--tags", env.NADI_REPO_URL, "main");
        const app = join(home, ".local", "share", "nadi");
        const shim = join(home, ".local", "bin", "nadi");

        // A failed installation leaves nothing that the next one would take for an installed Nadi.
        mkdirSync(dirname(app), { recursive: true });
        writeFileSync(join(dirname(app), "npm-fails"), "");
        await assert.rejects(install(""));
        assert.deepEqual(readdirSync(dirname(app)), ["npm-fails"]);
        rmSync(join(dirname(app), "npm-fails"));

        const stable = await install("");

        assert.match(stable.stdout, /Installing Nadi v0\.10\.0[^]*export PATH=[^]*ran doctor/);
        assert.doesNotMatch(stable.stdout, /set-channel/);
        assert.equal(git(app, "rev-parse", "HEAD"), git(seed, "rev-parse", "v0.10.0^{commit}"));
        assert.equal((await run(shim, ["a b"], { env })).stdout, "ran a b\n");
        assert.deepEqual(readdirSync(other), ["bin"]);
        assert.match((await install("")).stdout, /already installed[^]*nadi update/);
        // The printed command works when pasted, whatever the path has in it.
        const next = /^Next: (.+)$/m.exec(stable.stdout)![1]!;

        assert.equal((await run("sh", ["-c", next], { env })).stdout, "ran --access local\n");

        // A new terminal finds nadi, and a second installation adds nothing.
        const { PATH } = env;

        for (const [SHELL, ...profiles] of [
            ["", ".profile"],
            ["/bin/zsh", ".zshrc"],
            ["/bin/bash", ".bashrc", ".profile"],
            ["/bin/bash", ".bashrc", ".bash_profile"],
        ] as const) {
            const user = mkdtempSync(join(folder, "user "));

            if (profiles[1] === ".bash_profile") {
                writeFileSync(join(user, ".bash_profile"), "no_newline=1");
            }

            await install("--dir ../first", { HOME: user, SHELL });
            await install("--dir ../second", { HOME: user, SHELL });
            rmSync(join(folder, "first"), { recursive: true });
            rmSync(join(folder, "second"), { recursive: true });
            assert.deepEqual(readdirSync(user).sort(), [...profiles, ".local"].sort());

            for (const profile of profiles) {
                const file = join(user, profile);
                const { stdout } = await run("sh", ["-c", '. "$0"; command -v nadi', file], {
                    env: { HOME: user, PATH },
                });

                assert.equal(stdout, `${join(user, ".local", "bin", "nadi")}\n`);
                assert.equal(readFileSync(file, "utf8").split("# Added by Nadi").length, 2);
            }
        }

        // Another nadi on the PATH stays the one that runs.
        writeFileSync(join(fakes, "nadi"), "#!/bin/sh\n", { mode: 0o700 });
        const user = mkdtempSync(join(folder, "user "));

        assert.match(
            (await install("--dir ../third", { HOME: user })).stdout,
            /Another nadi comes first[^]*Run this one with: '/,
        );
        assert.deepEqual(readdirSync(user), [".local"]);
        rmSync(join(fakes, "nadi"));

        writeFileSync(shim, "someone else's command");
        const target = join(folder, "main app");
        const data = join(folder, "my data");
        const main = await install(`--channel main --data "${data}"`, { NADI_INSTALL_DIR: target });

        assert.ok(main.stdout.includes(`ran update --set-channel main --data ${data}\n`));
        assert.match(main.stdout, /not from this installer/);
        assert.equal(readFileSync(shim, "utf8"), "someone else's command");
        assert.equal(git(target, "branch", "--show-current"), "main");
        await assert.rejects(install(`--dir "${other}"`), /is not a Nadi checkout/);
        assert.deepEqual(readdirSync(other), ["bin"]);
    },
);

test(
    "doctor gives Git Bash its command in Pi's variable, as Pi 1.8 runs it on Windows",
    { skip: process.platform === "win32" },
    () => {
        // A stand-in for Pi's Windows shell: it succeeds only when the command came in the variable.
        const pi = {
            SHELL_COMMAND_ENV_VAR: "PI_BASH_COMMAND",
            getShellConfig: () => ({
                shell: "/bin/sh",
                args: ["-c", 'test "$PI_BASH_COMMAND" = "exit 0"'],
                commandTransport: "env",
            }),
        };

        assert.equal(shellCheck(pi as never).status, "ok");
    },
);

test("install.ps1 selects a single command when multiple node.exe or npm.cmd exist on PATH", () => {
    const script = readFileSync(resolve(import.meta.dirname, "../../../install.ps1"), "utf8");

    assert.match(script, /Get-Command node\.exe[^\n]*\|\s*Select-Object -First 1/);
    assert.match(script, /Get-Command npm\.cmd[^\n]*\|\s*Select-Object -First 1/);
});

test("install.ps1 looks for another nadi before it changes PATH, and prints literal paths", () => {
    const script = readFileSync(resolve(import.meta.dirname, "../../../install.ps1"), "utf8");

    assert.match(script, /Get-Command nadi [^]*\} else \{\s*Add-UserPath \$bin\s*\}/);
    assert.equal(script.match(/Add-UserPath \$bin/g)!.length, 1);
    assert.doesNotMatch(script, /node `"\$entry/);
});

test("install.ps1 gates Windows logon registration on Doctor and a console opt-in", () => {
    const script = readFileSync(new URL("../../../install.ps1", import.meta.url), "utf8");

    // Windows host/Task Scheduler behavior still needs a real PowerShell run. Guard the two entry paths here.
    assert.equal(script.match(/^\s+Complete-Install \$node\.Source /gm)?.length, 2);
    assert.match(
        script,
        /doctor @options\s+\$status = \$LASTEXITCODE\s+if \(\$status -ne 0\) \{[^}]*\} elseif [^\n]*\{\s+Complete-Install/,
    );
    assert.match(
        script,
        /doctor @serviceInstallOptions\s+if \(\$LASTEXITCODE -eq 0\) \{\s+Complete-Install/,
    );
    assert.match(script, /\$serviceOptOut = \$options -ccontains '--no-service'/);
    assert.match(
        script,
        /-not \$serviceOptOut -and \[Environment\]::UserInteractive -and -not \[Console\]::IsInputRedirected/,
    );
    assert.match(script, /Read-Host 'Start Nadi automatically at login\? \[y\/N\]'/);
});

test("install.ps1 does not start a failed registration or pass install flags to service start", () => {
    const script = readFileSync(new URL("../../../install.ps1", import.meta.url), "utf8");

    assert.match(
        script,
        /service install @serviceInstallOptions\s+if \(\$LASTEXITCODE -ne 0\) \{[^}]*return\s+\}\s+& \$nodeSource \$entryPath service start\r?\n/,
    );
    assert.match(
        script,
        /service start\s+if \(\$LASTEXITCODE -ne 0\) \{[^}]*Registered for next login[^}]*\$foreground[^}]*return/,
    );
    assert.match(
        script,
        /Registered to start at login; start requested\. Open http:\/\/127\.0\.0\.1:/,
    );
});

function fakeWinFind(name: string, dirs: readonly string[]): string | undefined {
    const entries: Record<string, Record<string, string>> = {
        python3: {
            "C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps":
                "C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps\\python3.exe",
            "C:\\Program Files\\Python312": "C:\\Program Files\\Python312\\python3.exe",
        },
        convert: {
            "C:\\Windows\\System32": "C:\\Windows\\System32\\convert.exe",
            "C:\\Program Files\\ImageMagick": "C:\\Program Files\\ImageMagick\\convert.exe",
        },
        magick: {
            "C:\\Program Files\\ImageMagick-7": "C:\\Program Files\\ImageMagick-7\\magick.exe",
        },
        bash: { "C:\\Program Files\\Git\\bin": "C:\\Program Files\\Git\\bin\\bash.exe" },
        git: { "C:\\Program Files\\Git\\bin": "C:\\Program Files\\Git\\bin\\git.exe" },
        node: { "C:\\Program Files\\nodejs": "C:\\Program Files\\nodejs\\node.exe" },
        rg: { "C:\\Tools": "C:\\Tools\\rg.exe" },
        ffprobe: {
            "C:\\Program Files\\FFmpeg\\bin": "C:\\Program Files\\FFmpeg\\bin\\ffprobe.exe",
        },
    };

    for (const dir of dirs) {
        const hit = entries[name]?.[dir];

        if (hit) {
            return hit;
        }
    }

    return undefined;
}

function fakeWinExec(executed: string[]) {
    return async (file: string, args: readonly string[]) => {
        executed.push(`${file} ${args.join(" ")}`);

        if (file.endsWith("\\magick.exe")) {
            return { ok: false, stdout: "", reason: "timeout" as const };
        }

        return { ok: false, stdout: "", reason: "probe-failed" as const };
    };
}

test("Host essentials enforces PATH order, skips shims and untrusted overrides, and isolates ffprobe from ffmpeg", async () => {
    const executed: string[] = [];
    const winSnap = await probeHostEssentials({
        platform: "win32",
        arch: "x64",
        env: {
            PATH: [
                "C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps",
                "C:\\Program Files\\Python312",
                "C:\\Windows\\System32",
                "C:\\Program Files\\ImageMagick-7",
                "C:\\Program Files\\nodejs",
                "C:\\Tools",
                "C:\\Program Files\\FFmpeg\\bin",
                ".\\.venv",
            ].join(";"),
            ProgramFiles: "C:\\Program Files",
            NADI_ESSENTIALS_PYTHON: "C:\\Nadi\\managed\\python.exe",
            NADI_ESSENTIALS_FFMPEG: "C:\\Nadi\\managed\\ffmpeg.exe",
        },
        find: fakeWinFind,
        exec: fakeWinExec(executed),
    });
    const byId = new Map(winSnap.items.map((item) => [item.id, item]));

    assert.equal(winSnap.shell, "git-bash");
    assert.equal(
        executed.some(
            (c) =>
                c.includes("WindowsApps") ||
                c.includes("System32") ||
                c.includes("C:\\Tools") ||
                c.includes("C:\\Nadi\\managed") ||
                c.includes("Python312"),
        ),
        false,
        "must never execute WindowsApps shims, System32 convert, untrusted dirs, shadowed Python, or unvalidated env overrides",
    );
    assert.equal(byId.get("python")?.status, "unknown");
    assert.equal(byId.get("python")?.reason, "shim-skipped");
    assert.equal(byId.get("pillow")?.status, "unknown");
    assert.equal(byId.get("pillow")?.reason, "shim-skipped");
    assert.equal(byId.get("git")?.status, "missing");
    assert.equal(byId.get("git")?.reason, "not-in-path");
    assert.equal(byId.get("imagemagick")?.status, "unknown");
    assert.equal(byId.get("imagemagick")?.reason, "timeout");
    assert.equal(byId.get("node")?.status, "available");
    assert.equal(byId.get("rg")?.status, "unknown");
    assert.equal(byId.get("rg")?.reason, "untrusted-origin");
    assert.equal(byId.get("ffmpeg")?.status, "missing");
    assert.equal(byId.get("ffprobe")?.status, "available");
    const summary = formatEssentialsSummary(winSnap);

    assert.match(summary, /win32\/x64 \(git-bash\)/);
    assert.match(summary, /present: Node\.js, ffprobe\b/);
    assert.doesNotMatch(summary, /FFmpeg|ripgrep|ImageMagick/);
    assert.doesNotMatch(summary, /C:\\/);
});

test("Host essentials respects PATH shadowing on POSIX and scopes base Python separately from user site-packages", async () => {
    const executed: string[] = [];
    const snap = await probeHostEssentials({
        platform: "linux",
        arch: "x64",
        env: { PATH: "/tmp/project-bin:/usr/bin" },
        find: (name, dirs) => {
            for (const dir of dirs) {
                if (name === "node" && (dir === "/tmp/project-bin" || dir === "/usr/bin")) {
                    return `${dir}/node`;
                }

                if (
                    ["python3", "bash", "identify", "convert"].includes(name) &&
                    dir === "/usr/bin"
                ) {
                    return `/usr/bin/${name}`;
                }
            }

            return undefined;
        },
        exec: async (file, args) => {
            executed.push(`${file} ${args.join(" ")}`);

            if (file === "/usr/bin/python3") {
                assert.equal(args[0], "-IB", "must isolate base Python from user site-packages");

                return {
                    ok: true,
                    stdout: "3.14\nPIL:0,openpyxl:1,docx:0,pypdf:0,requests:0,bs4:0\n",
                };
            }

            if (file === "/usr/bin/identify") {
                return { ok: true, stdout: "Version: ImageMagick 6.9.13" };
            }

            return { ok: true, stdout: "unrelated convert version 6.1" };
        },
    });
    const byId = new Map(snap.items.map((item) => [item.id, item]));

    assert.equal(byId.get("node")?.status, "unknown");
    assert.equal(byId.get("node")?.reason, "untrusted-origin");
    assert.equal(
        executed.some((c) => c.includes("node")),
        false,
        "untrusted node earlier in PATH must prevent reporting or running /usr/bin/node",
    );
    assert.equal(byId.get("python")?.status, "available");
    assert.equal(byId.get("python")?.version, "3.14");
    assert.equal(byId.get("pillow")?.status, "missing");
    assert.equal(byId.get("pillow")?.scope, "base-python");
    assert.equal(byId.get("pillow")?.reason, "not-in-base-python");
    const summary = formatEssentialsSummary(snap);

    assert.match(summary, /not in base Python: PIL\b/);
    assert.match(summary, /IM6: identify\b/);
    assert.doesNotMatch(summary, /\bconvert\b/);
    assert.ok(
        summary.endsWith(
            "Use present tools; for missing Python packages use venv or uv run --with.",
        ),
    );
});

test("a dense Host summary keeps FFmpeg, Python gaps and IM commands within the prompt budget", () => {
    const versions = new Map([
        ["python", "3.14"],
        ["imagemagick", "6"],
    ]);
    const summary = formatEssentialsSummary({
        target: "host",
        os: "win32",
        arch: "arm64",
        shell: "git-bash",
        items: ESSENTIALS_CATALOG.map(({ id, mod, cmds }) => ({
            id,
            status: mod && mod !== "openpyxl" ? "missing" : "available",
            commands: cmds?.filter((cmd) => cmd !== "magick"),
            version: versions.get(id),
        })),
    });

    assert.match(summary, /IM6: identify, convert.*FFmpeg.*openpyxl.*not in base Python: PIL/);
    assert.ok(summary.length <= 320, summary);
});
