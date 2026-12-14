// How the launcher chooses its access mode, and what it does with one that is not ready, such as Tailscale while it is
// not connected.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import {
    type AccessChoice,
    type AccessMode,
    ACCESS_MODES,
    chooseAccess,
    findTailscale,
    isAccessMode,
    listenHost,
    serveBailOut,
    serveWithoutTailscale,
    staleServePorts,
} from "../../../src/launcher/access.ts";
import { dataDir } from "../../../src/data-dir.ts";
import { parseArgs } from "../../../src/launcher/options.ts";

test("launcher options use Nadi, legacy and defaults in that order", (t) => {
    const legacy = {
        PI_POCKET_ACCESS: "tailscale-serve",
        PI_POCKET_HOST: "127.0.0.2",
        PI_POCKET_PORT: "7777",
        PI_POCKET_DIR: "pocket",
    };
    const current = {
        NADI_ACCESS: "local",
        NADI_HOST: "127.0.0.1",
        NADI_PORT: "8888",
        NADI_DIR: "nadi",
    };
    const old = ["tailscale-serve", "127.0.0.2", 7777] as const;
    const preferred = ["local", "127.0.0.1", 8888, resolve("nadi")];

    t.mock.property(process, "env", {});

    for (const [env, expected] of [
        [legacy, [...old, resolve("pocket")]],
        [{ ...legacy, NOID_DIR: "noid" }, [...old, resolve("noid")]],
        [current, preferred],
        [{ ...legacy, NOID_DIR: "noid", ...current }, preferred],
        [{ ...legacy, NADI_ACCESS: "unknown" }, [undefined, ...old.slice(1), resolve("pocket")]],
    ] as const) {
        process.env = env;
        const { access, host, port, data } = parseArgs([]);

        assert.deepEqual([access, host, port, data], expected);
    }

    process.env = { ...legacy, NADI_PORT: "65536" };
    const stderr = t.mock.method(console, "error", () => {});

    t.mock.method(process, "exit", (status: number) => {
        throw new Error(`exit ${status}`);
    });
    assert.throws(() => parseArgs([]), /exit 1/);
    assert.deepEqual(stderr.mock.calls[0]?.arguments, ["--port must be a port number"]);
});

function syntheticHome(t: TestContext): string {
    const home = mkdtempSync(join(tmpdir(), "nadi-data-dir-"));

    t.after(() => rmSync(home, { recursive: true, force: true }));

    // os.homedir reads the native environment, not a mock replacement for process.env.
    for (const [name, value] of Object.entries({
        HOME: home,
        USERPROFILE: home,
        NADI_DIR: undefined,
        NOID_DIR: undefined,
        PI_POCKET_DIR: undefined,
    })) {
        const previous = process.env[name];

        t.after(() => setEnv(name, previous));
        setEnv(name, value);
    }

    return home;
}

function setEnv(name: string, value: string | undefined) {
    if (value === undefined) {
        delete process.env[name];
    } else {
        process.env[name] = value;
    }
}

test("equivalent default directories retain the legacy path for recovery", (t) => {
    const home = syntheticHome(t);
    const canonical = join(home, ".nadi");
    const legacy = join(home, ".noid");

    assert.equal(parseArgs([]).data, canonical);
    mkdirSync(canonical);
    symlinkSync(canonical, legacy, "dir");
    assert.equal(dataDir(), legacy);
    assert.equal(parseArgs([]).data, legacy);
    assert.equal(parseArgs(["--data", canonical]).data, canonical);
});

test("an unresolved or non-directory entry is not a missing default store", (t) => {
    const home = syntheticHome(t);
    const canonical = join(home, ".nadi");
    const legacy = join(home, ".noid");

    symlinkSync(join(home, "unmounted"), legacy, "dir");
    assert.throws(() => dataDir(), { code: "ENOENT" });
    assert.equal(existsSync(canonical), false);
    rmSync(legacy);
    mkdirSync(legacy);
    symlinkSync(join(home, "unmounted"), canonical, "dir");
    assert.throws(() => dataDir(), { code: "ENOENT" });
    rmSync(canonical);
    writeFileSync(canonical, "not a directory");
    assert.throws(() => dataDir(), /not a directory/);
    assert.equal(dataDir(legacy), legacy, "explicit settings need not probe either default");
});

/** A launch where only `ready` modes can be used. */
function launch(
    choice: Partial<AccessChoice> & { ready: AccessMode[]; picks?: (AccessMode | undefined)[] },
) {
    const tried: AccessMode[] = [];
    const picks = [...(choice.picks ?? [])];

    const result = chooseAccess({
        given: choice.given,
        saved: choice.saved,
        ask: choice.ask ?? false,
        menu: async () => {
            if (picks.length === 0) {
                throw new Error("the menu showed more often than the test expected");
            }

            return picks.shift();
        },
        prepare: async (mode) => {
            tried.push(mode);

            // Before 0.13.1, -y with a saved mode that was not ready tried it again forever.
            if (tried.length > 10) {
                throw new Error(`tried ${mode} over and over`);
            }

            return choice.ready.includes(mode)
                ? mode === "cloudflare"
                    ? "/bin/cloudflared"
                    : true
                : false;
        },
    });

    return { result };
}

test("-y with a saved mode that is not ready ends the start instead of trying it forever", async () => {
    for (const saved of ["tailscale", "tailscale-serve"] as const) {
        const run = launch({ saved, ask: false, ready: ["local", "lan"] });

        assert.equal(await run.result, "unready");
    }
});

test("a mode from the menu that is not ready goes back to the menu", async () => {
    const run = launch({
        saved: "tailscale",
        ask: true,
        ready: ["lan"],
        picks: ["tailscale", "lan"],
    });

    assert.deepEqual(await run.result, { mode: "lan" });
});

test("a ready mode starts, with the cloudflared to run for a tunnel", async () => {
    assert.deepEqual(await launch({ given: "cloudflare", ready: ["cloudflare"] }).result, {
        mode: "cloudflare",
        binary: "/bin/cloudflared",
    });
});

test("serve without tailscale stops the start when nobody is there to choose another mode", () => {
    const cases: { given?: AccessMode; saved?: AccessMode; ask: boolean; stops: boolean }[] = [
        { given: "tailscale-serve", ask: false, stops: true },
        { given: "tailscale-serve", ask: true, stops: true },
        { saved: "tailscale-serve", ask: false, stops: true },
        { saved: "tailscale-serve", ask: true, stops: false },
        { given: "lan", saved: "tailscale-serve", ask: false, stops: false },
        { given: undefined, saved: "local", ask: false, stops: false },
    ];

    for (const each of cases) {
        assert.equal(
            serveWithoutTailscale({ given: each.given, saved: each.saved, ask: each.ask }),
            each.stops,
            JSON.stringify(each),
        );
    }
});

test("--host starts where it is told even with a saved serve choice", () => {
    const cases: {
        access?: AccessMode;
        saved?: AccessMode;
        host?: string;
        ask: boolean;
        bails: boolean;
    }[] = [
        { access: "tailscale-serve", ask: false, bails: true },
        { saved: "tailscale-serve", ask: false, bails: true },
        { saved: "tailscale-serve", ask: true, bails: false },
        { saved: "local", ask: false, bails: false },
        { saved: "tailscale-serve", host: "0.0.0.0", ask: false, bails: false },
    ];

    for (const each of cases) {
        assert.equal(
            serveBailOut({
                access: each.access,
                saved: each.saved,
                host: each.host,
                ask: each.ask,
            }),
            each.bails,
            JSON.stringify(each),
        );
    }
});

test("Tailscale prefers macOS and Windows desktop installs over PATH", (t) => {
    const home = syntheticHome(t);
    const bins = join(home, "bin");
    const mac = join(home, "Applications/Tailscale.app/Contents/MacOS");
    const programFiles = join(home, "Program Files");
    const windows = join(programFiles, "Tailscale");

    for (const dir of [bins, mac, windows]) {
        mkdirSync(dir, { recursive: true });
    }

    const cli = join(bins, "tailscale");
    const app = join(mac, "Tailscale");
    const exe = join(windows, "tailscale.exe");

    for (const path of [cli, join(bins, "tailscale.exe"), app, exe]) {
        writeFileSync(path, "fake Tailscale", { mode: 0o755 });
    }

    const pathBefore = process.env.PATH;
    const programFilesBefore = process.env.ProgramFiles;

    t.after(() => setEnv("PATH", pathBefore));
    t.after(() => setEnv("ProgramFiles", programFilesBefore));
    process.env.PATH = bins;

    const platform = t.mock.property(process, "platform", "darwin");

    assert.equal(findTailscale(), app);

    platform.mock.restore();
    t.mock.property(process, "platform", "win32");
    process.env.ProgramFiles = programFiles;
    assert.equal(findTailscale(), exe);
});

test("Tailscale ignores relative PATH entries and falls back to an absolute entry", (t) => {
    const home = syntheticHome(t);
    const bins = join(home, "bin");

    mkdirSync(bins);
    const binary = join(bins, "tailscale");

    writeFileSync(join(home, "tailscale"), "not the CLI", { mode: 0o755 });
    writeFileSync(binary, "fake Tailscale", { mode: 0o755 });
    t.mock.property(process, "platform", "freebsd");
    const pathBefore = process.env.PATH;
    const cwdBefore = process.cwd();

    t.after(() => setEnv("PATH", pathBefore));

    try {
        process.chdir(home);
        process.env.PATH = ["", ".", "bin"].join(delimiter);
        assert.equal(findTailscale(), undefined);
        process.env.PATH += `${delimiter}${bins}`;
        assert.equal(findTailscale(), binary);
    } finally {
        process.chdir(cwdBefore);
    }
});

test("the launcher accepts tailscale-serve, not serve, as an access mode", () => {
    // The sample nadi.service uses local access; tailscale-serve remains a launcher mode.
    assert.equal(isAccessMode("tailscale-serve"), true);
    assert.equal(isAccessMode("serve"), false);
    assert.deepEqual([...ACCESS_MODES].sort(), [
        "cloudflare",
        "lan",
        "local",
        "tailscale",
        "tailscale-serve",
    ]);
});

test("--host is where the server listens, whatever the access mode but one", () => {
    assert.equal(listenHost("lan", "127.0.0.2"), "127.0.0.2");
    assert.equal(listenHost("local", "::1"), "::1");
    assert.equal(listenHost("lan", undefined), "0.0.0.0");
    assert.equal(listenHost("custom", undefined), "127.0.0.1");

    // Serve is the exception `--help` documents: tailscaled reaches the server on loopback, so a bind address of its own
    // would leave the mount pointing at nothing (or at the LAN, which the panel calls the tailnet).
    assert.equal(listenHost("tailscale-serve", "192.168.1.5"), "127.0.0.1");
    assert.equal(listenHost("tailscale-serve", undefined), "127.0.0.1");
});

test("stale cleanup covers only a mount this launcher made, whatever port this run uses", () => {
    // A killed run on --port 9000 left its mount, and its receipt, pointing at 9000.
    assert.deepEqual(staleServePorts("local", 9000), [9000]);
    assert.deepEqual(staleServePorts("lan", 8787), [8787]);
    assert.deepEqual(staleServePorts("custom", 8787), [8787]);
    // No receipt: a mount at this run's port is the owner's own `tailscale serve`, as 0.27's docs suggested.
    assert.deepEqual(staleServePorts("local", undefined), []);
    // In serve mode, prepareServe() made or adopted the mount for this run's port: nothing is stale.
    assert.deepEqual(staleServePorts("tailscale-serve", 9000), []);
});
