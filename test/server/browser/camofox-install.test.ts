import { openApp, root, scriptedModel, until } from "../../helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildRuntime } from "../../../src/server/extensions/camofox/installer/assets.ts";
import {
    loadSettings,
    startWorker,
    ublockDirectory,
} from "../../../src/server/extensions/camofox/runtime.ts";
import { createHandler } from "../../../src/server/http.ts";

async function fixture(
    t: TestContext,
    folder: string,
    prepare?: (storage: string) => Promise<void>,
) {
    const dataDir = join(root, folder);
    const storage = join(dataDir, "camofox");

    delete process.env.NADI_CAMOFOX_RUNTIME;
    await prepare?.(storage);
    const app = await openApp(scriptedModel(), dataDir);
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const guest = app.config.addUser("Guest", "guest").token;

    t.after(async () => {
        server.closeAllConnections();
        server.close();
        await app.close();
    });

    return {
        app,
        storage,
        async request(method = "GET", suffix = "", body?: unknown, asGuest = false) {
            const response = await fetch(`${base}/api/camofox${suffix}`, {
                method,
                headers: {
                    authorization: `Bearer ${asGuest ? guest : app.config.ownerToken}`,
                    "x-pocket": "1",
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });

            return {
                code: response.status,
                body: (await response.json()) as Record<string, unknown>,
            };
        },
    };
}

const putSettings = { disableDefaultAddons: true, isolateBots: ["solo"] };

async function seedInterruptedSwap(storage: string) {
    const previous = ".runtime-previous";
    const browser =
        process.platform === "win32"
            ? "camoufox.exe"
            : process.platform === "darwin"
              ? "Camoufox.app/Contents/MacOS/camoufox"
              : "camoufox-bin";
    const files = {
        [`${previous}/camoufox/${browser}`]: "prior binary",
        [`${previous}/camoufox/version.json`]: '{"version":"152.0.4","release":"beta.30"}',
        [join(ublockDirectory(`${previous}/camoufox`), "manifest.json")]: "{}",
        [`${previous}/nadi-install.json`]: JSON.stringify({
            abi: process.versions.modules,
            diskBytes: 123,
        }),
        [`${previous}/node_modules/playwright-core/package.json`]: '{"version":"1.62.1"}',
        [`${previous}/node_modules/playwright-core/index.mjs`]: "",
        [`${previous}/node_modules/better-sqlite3/package.json`]: '{"version":"12.11.1"}',
        [`${previous}/node_modules/better-sqlite3/lib/index.js`]: "",
        [`${previous}/node_modules/better-sqlite3/build/Release/better_sqlite3.node`]:
            "not a loadable binary",
        [`${previous}/node_modules/@askjo/camofox-browser/package.json`]:
            '{"name":"@askjo/camofox-browser","version":"1.19.0"}',
        [`${previous}/node_modules/@askjo/camofox-browser/server.js`]: "",
        "profiles/host.json": "synthetic login data",
        "settings.json": '{"checkpointMs":2000}',
        ".install-Js52K3/runtime/partial": "not publishable",
    };

    for (const [file, contents] of Object.entries(files)) {
        const path = join(storage, file);

        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, contents);
    }
}

test("owner can change settings and remove a recovered runtime without touching browser profiles", async (t) => {
    const { request, storage } = await fixture(t, "cfx-recover", seedInterruptedSwap);

    for (const [method, suffix] of [
        ["GET", ""],
        ["POST", "/install"],
        ["POST", "/cancel"],
        ["DELETE", ""],
        ["GET", "/settings"],
        ["PUT", "/settings"],
    ] as const) {
        assert.equal(
            (await request(method, suffix, undefined, true)).code,
            403,
            `${method} ${suffix}`,
        );
    }

    assert.equal((await request()).body.state, "installed");
    assert.ok(!(await readdir(storage)).includes(".runtime-previous"));
    assert.equal(
        (await request("PUT", "/settings", { ...putSettings, isolateBots: "solo" })).code,
        400,
    );
    assert.deepEqual((await request("PUT", "/settings", putSettings)).body, putSettings);
    assert.deepEqual((await request("GET", "/settings")).body, putSettings);
    assert.deepEqual(JSON.parse(await readFile(join(storage, "settings.json"), "utf8")), {
        checkpointMs: 2000,
        ...putSettings,
    });

    // Model a stop after Remove retired the runtime but before cleanup.
    await rename(join(storage, "runtime"), join(storage, ".runtime-removed"));
    const before = (await request()).body.state;

    assert.ok(before === "not-installed" || before === "unavailable");
    const result = await request("DELETE");

    assert.equal(result.code, 200);
    assert.notEqual(result.body.state, "installed");
    assert.deepEqual((await readdir(storage)).sort(), ["profiles", "settings.json"]);
    assert.equal(
        await readFile(join(storage, "profiles", "host.json"), "utf8"),
        "synthetic login data",
    );
});

test("a runtime without a receipt needs its pinned packages and a loadable SQLite ABI", async (t) => {
    const { request, storage } = await fixture(t, "cfx-legacy", seedInterruptedSwap);
    const runtime = join(storage, "runtime");
    const playwright = join(runtime, "node_modules", "playwright-core", "index.mjs");

    assert.equal((await request()).body.state, "installed");
    await rm(join(runtime, "nadi-install.json"));
    await rm(playwright);
    const missing = (await request()).body;

    assert.equal(missing.state, "broken");
    assert.match(String(missing.reason), /playwright-core files are missing/);
    await writeFile(playwright, "");
    const incompatible = (await request()).body;

    assert.equal(incompatible.state, "broken");
    assert.match(String(incompatible.reason), /SQLite binary does not load.*ABI/);

    if (incompatible.downloadBytes !== null) {
        const fetchHttp = globalThis.fetch;

        t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) =>
            url.startsWith("https://github.com/")
                ? Promise.resolve(new Response(null, { status: 503 }))
                : fetchHttp(url, init),
        );
        assert.equal((await request("POST", "/install")).code, 202);
        await until(
            async () => (await request()).body.state === "broken",
            "retry failed without replacing the old runtime",
        );
        assert.equal(
            await readFile(
                join(runtime, "node_modules", "@askjo", "camofox-browser", "server.js"),
                "utf8",
            ),
            "",
        );
    }
});

test("Mac launches require uBlock inside the app's Resources, not at the ZIP root", async () => {
    const cache = join(root, "cfx-mac-addon");
    const wrong = join(cache, "addons", "UBO");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

    assert.equal(ublockDirectory(cache, "linux"), wrong);
    assert.equal(ublockDirectory(cache, "win32"), wrong);
    await mkdir(wrong, { recursive: true });
    await writeFile(join(wrong, "manifest.json"), "{}");
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });

    try {
        assert.equal(
            ublockDirectory(cache),
            join(cache, "Camoufox.app", "Contents", "Resources", "addons", "UBO"),
        );
        await assert.rejects(
            startWorker(
                { cache, root: cache, entry: join(cache, "not-started") },
                loadSettings(cache),
            ),
            /uBlock Origin is missing\. Repair the runtime/,
        );
    } finally {
        Object.defineProperty(process, "platform", platform);
    }
});

test("cancel waits for a partial download, never publishes, and lets the owner retry", async (t) => {
    const { request, storage } = await fixture(t, "cfx-cancel");

    if ((await request()).body.state === "unavailable") {
        t.skip("No publisher assets for this Node/OS/CPU");

        return;
    }

    const fetchHttp = globalThis.fetch;
    const stopped = Promise.withResolvers<void>();

    t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
        if (!url.startsWith("https://github.com/daijro/camoufox/")) {
            return fetchHttp(url, init);
        }

        return Promise.resolve(
            new Response(
                new ReadableStream({
                    start(controller) {
                        controller.enqueue(new Uint8Array([0x50, 0x4b]));
                        init!.signal!.addEventListener("abort", () => {
                            controller.error(init!.signal!.reason);
                            stopped.resolve();
                        });
                    },
                }),
            ),
        );
    });

    assert.equal((await request("POST", "/install")).code, 202);
    await until(async () => (await request()).body.downloadedBytes === 2, "two staged bytes");
    assert.equal((await request("DELETE")).code, 409);
    assert.equal((await request("POST", "/cancel")).code, 200);
    await stopped.promise;
    await until(async () => (await request()).body.state === "not-installed", "cancelled cleanly");
    assert.deepEqual(await readdir(storage), []);
    assert.equal((await request("POST", "/install")).code, 202);
    await request("POST", "/cancel");
    await until(
        async () => (await request()).body.state === "not-installed",
        "retry cancelled cleanly",
    );
});

test(
    "Camofox runs npm from its filtered Windows PATH",
    { skip: process.platform !== "linux" },
    async (t) => {
        const stage = join(root, "cfx-npm");
        const bin = join(stage, "Node tools");
        const cli = join(bin, "node_modules/npm/bin/npm-cli.js");
        const node = join(stage, "node.exe");
        const inherited = join(bin, "npm-cli.js");

        await mkdir(dirname(cli), { recursive: true });
        const nodeCommand = process.execPath.replaceAll("'", "'\\''");

        await writeFile(node, `#!/bin/sh\nexec '${nodeCommand}' "$@"\n`, { mode: 0o700 });
        await symlink("/bin/true", join(bin, "tar.exe"));
        await writeFile(join(bin, "npm.cmd"), "");
        await writeFile(inherited, "process.exit(43);");
        // Only the isolated invocation exits 42, without doing an install or fetching SQLite.
        await writeFile(
            cli,
            `const isolated = !process.env.npm_execpath && !process.env.NPM_TOKEN;
        process.exit(isolated && process.argv.includes('--ignore-scripts') ? 42 : 43);`,
        );
        t.mock.property(process, "platform", "win32");
        t.mock.property(process, "execPath", node);
        const env = { PATH: bin, npm_execpath: inherited, NPM_TOKEN: "fixture" };

        t.mock.property(process, "env", env);
        t.mock.method(globalThis, "fetch", async () => new Response("x"));
        const asset = {
            url: "https://example.invalid/fixture",
            bytes: 1,
            sha256: createHash("sha256").update("x").digest("hex"),
        };

        const install = buildRuntime({
            stage,
            target: { browser: asset, ublock: asset, sqlite: asset, estimatedDiskBytes: 0 },
            signal: AbortSignal.timeout(10_000),
            phase() {},
            count() {},
        });

        await assert.rejects(install, /node\.exe failed \(exit 42\)/);
    },
);

test("integrity check rejects an equal-length modified archive before extraction", async (t) => {
    const stage = join(root, "cfx-checksum");
    // Minimal ZIP with one file (marker: verified); the first run proves the positive control reaches extraction.
    const good = Buffer.from(
        "UEsDBBQAAAAAAAAAIQAZ/0UPCAAAAAgAAAAGAAAAbWFya2VydmVyaWZpZWRQSwECFAMUAAAAAAAAACEAGf9FDwgAAAAIAAAABgAAAAAAAAAAAAAAgAEAAAAAbWFya2VyUEsFBgAAAAABAAEANAAAACwAAAAAAA==",
        "base64",
    );
    const wrong = Buffer.from(good);

    wrong[31] = wrong[31]! ^ 1;
    const asset = {
        url: "https://example.invalid/browser.zip",
        bytes: good.length,
        sha256: createHash("sha256").update(good).digest("hex"),
    };
    const ublock = { ...asset, url: "https://example.invalid/ublock.xpi" };
    let body = good;

    t.mock.method(globalThis, "fetch", (url: string) =>
        Promise.resolve(
            url === asset.url ? new Response(body) : new Response(null, { status: 503 }),
        ),
    );
    const run = (folder: string) =>
        buildRuntime({
            stage: join(stage, folder),
            target: { browser: asset, sqlite: asset, ublock, estimatedDiskBytes: 0 },
            signal: AbortSignal.timeout(10_000),
            phase() {},
            count() {},
        });

    await assert.rejects(run("good"), /HTTP 503/);
    assert.equal(
        await readFile(join(stage, "good", "runtime", "camoufox", "marker"), "utf8"),
        "verified",
    );
    body = wrong;
    await assert.rejects(run("wrong"), /pinned size and SHA-256/);
    assert.deepEqual(await readdir(join(stage, "wrong", "runtime", "camoufox")), []);
});

test("transient download failure retries cleanly and subtracts discarded partial bytes", async (t) => {
    const stage = join(root, "cfx-retry");
    const good = Buffer.from(
        "UEsDBBQAAAAAAAAAIQAZ/0UPCAAAAAgAAAAGAAAAbWFya2VydmVyaWZpZWRQSwECFAMUAAAAAAAAACEAGf9FDwgAAAAIAAAABgAAAAAAAAAAAAAAgAEAAAAAbWFya2VyUEsFBgAAAAABAAEANAAAACwAAAAAAA==",
        "base64",
    );
    const asset = {
        url: "https://example.invalid/browser-retry.zip",
        bytes: good.length,
        sha256: createHash("sha256").update(good).digest("hex"),
    };
    const ublock = { ...asset, url: "https://example.invalid/ublock-stop.xpi" };
    let attempts = 0;
    let totalBytes = 0;
    const deltas: number[] = [];

    t.mock.method(globalThis, "fetch", (url: string) => {
        if (url !== asset.url) {
            return Promise.resolve(new Response(null, { status: 404 }));
        }

        attempts += 1;

        if (attempts === 1) {
            let sent = false;

            return Promise.resolve(
                new Response(
                    new ReadableStream({
                        pull(controller) {
                            if (!sent) {
                                sent = true;
                                controller.enqueue(good.subarray(0, 16));

                                return;
                            }

                            controller.error(new Error("connection reset"));
                        },
                    }),
                ),
            );
        }

        return Promise.resolve(new Response(good));
    });

    await assert.rejects(
        buildRuntime({
            stage,
            target: { browser: asset, sqlite: asset, ublock, estimatedDiskBytes: 0 },
            signal: AbortSignal.timeout(10_000),
            phase() {},
            count(bytes) {
                deltas.push(bytes);
                totalBytes += bytes;
            },
        }),
        /HTTP 404/,
    );
    assert.equal(attempts, 2);
    assert.ok(deltas.includes(16) && deltas.includes(-16), "partial attempt bytes rolled back");
    assert.equal(totalBytes, good.length);
    assert.equal(await readFile(join(stage, "runtime", "camoufox", "marker"), "utf8"), "verified");
});
