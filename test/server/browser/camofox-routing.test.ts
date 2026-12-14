import { type App, newSession, openApp, owner, root, scriptedModel, work } from "../../helpers.ts";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { BrowserTab, Frame } from "../../../src/server/browser/backend.ts";
import { createHandler } from "../../../src/server/http.ts";
import { COMPUTER_HOME } from "../../../src/server/nadi/computer/computer.ts";

async function fixture(
    t: TestContext,
    mode: "computer" | "chrome" | undefined,
    folder = mode ?? "auto",
) {
    const overrides = {
        NADI_BROWSER: mode === "computer" ? mode : "",
        NADI_BROWSER_MODE: mode === "chrome" ? mode : "",
        NOID_BROWSER: "",
    };

    for (const [key, value] of Object.entries(overrides)) {
        const previous = process.env[key];

        process.env[key] = value;
        t.after(() => {
            if (previous === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = previous;
            }
        });
    }

    const app = await openApp(scriptedModel(), join(root, folder), undefined, {
        computer: { docker: process.execPath },
    });

    t.after(() => app.close());
    app.computer.writableWorkspace = async () => false;
    app.computer.resolveCamofoxImage = async () => false;

    app.computer.connectBrowser = async () => {
        throw new Error("fixture Computer selected");
    };

    const { id } = await app.bots.create(owner(app), {
        name: "Reader",
        kind: "host",
        folder: work,
    });
    const host = Number(id);
    const state = app.browsers.state(host);
    const frameStarted = Promise.withResolvers<void>();
    const frame = Promise.withResolvers<Frame | undefined>();
    const tab = {
        url: "https://camofox.test/",
        closed: false,
        frame: () => {
            frameStarted.resolve();

            return frame.promise;
        },
    } as Pick<BrowserTab, "url" | "closed" | "frame"> as BrowserTab;

    t.after(() => frame.resolve(undefined));
    const opened: number[] = [];
    let page: BrowserTab | undefined;
    let retired = false;
    const { part, web } = app.webs.stage("fixture-camofox.ts", app.dataDir, "Camofox", true);

    web.provideBrowser!(() => ({
        downloadPath: undefined,
        state: () => ({
            ...state,
            title: "Camofox fixture",
            open: page !== undefined,
            url: page?.url ?? "",
        }),
        page: () => page,
        open: async (id) => {
            opened.push(id);
            page = tab;

            return page;
        },
        use: (_id, work) => work(),
        subscribe: () => () => {},
        close: async () => assert.fail("A Computer chat must not close a Host engine page"),
        closeAll: async () => {
            retired = true;
            page = undefined;
        },
    }));

    return { app, host, part, tab, opened, retired: () => retired, frameStarted, frame };
}

async function panel(t: TestContext, app: App, id: number) {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const { port } = server.address() as { port: number };

    return (action: string) =>
        fetch(`http://127.0.0.1:${port}/api/c/${id}/browser/${action}`, {
            headers: { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" },
        });
}

test("with Docker installed, only Host bots switch to Camofox, and disabling restores Computer routing", async (t) => {
    const { app, host, part, tab, opened, retired, frameStarted, frame } = await fixture(
        t,
        undefined,
    );
    const { browsers } = app;
    const computer = await app.bots.create(owner(app), { name: "Runner", kind: "computer" });
    const session = await newSession(app, `${COMPUTER_HOME}/shared`);
    const ordinary = await newSession(app);

    await assert.rejects(browsers.open(host), /fixture Computer selected/);
    assert.equal(browsers.usesHostProfile(host), false);
    app.webs.commit(part);
    assert.equal(browsers.usesHostProfile(host), true);
    assert.equal(await browsers.open(host), tab);
    assert.equal(browsers.page(host), tab);
    assert.equal(browsers.state(host).url, tab.url);

    for (const id of [Number(computer.id), Number(session)]) {
        assert.equal(browsers.usesHostProfile(id), false);
        assert.equal(browsers.page(id), undefined);
        assert.equal(browsers.state(id).url, "");
        await assert.rejects(browsers.open(id), /fixture Computer selected/);
        await browsers.close(id);
    }

    assert.equal(browsers.usesHostProfile(Number(ordinary)), false);
    assert.equal(browsers.page(Number(ordinary)), undefined);
    assert.deepEqual(opened, [host]);
    const request = await panel(t, app, host);
    const pending = request("frame?after=0");
    const updates: boolean[] = [];

    t.after(
        browsers.subscribe((id, state) => {
            if (id === host) {
                updates.push(state.open);
            }
        }),
    );
    await frameStarted.promise;
    app.webs.remove(part.file);
    assert.equal(retired(), true);
    assert.equal(updates.at(-1), false, "the already-open panel hears the switch");
    frame.resolve({ seq: 1, data: Buffer.from("old frame"), width: 800, height: 600 });
    assert.equal((await pending).status, 204, "a pending frame from the old engine is dropped");
    assert.equal(browsers.page(host), undefined);
    assert.equal(browsers.state(host).open, false);
    assert.equal(browsers.usesHostProfile(host), false);
    await assert.rejects(browsers.open(host), /fixture Computer selected/);
});

test("Computer Camofox routes without a Host installation, retires old isolation, and detaches only chat work", async (t) => {
    const { app, host } = await fixture(t, undefined, "computer-camofox");
    const account = owner(app);
    const bot = await app.bots.create(account, { name: "Runner", kind: "computer" });
    const id = Number(bot.id);
    const profiles: string[] = [];
    const retired: string[] = [];
    const checkpointStarted = Promise.withResolvers<void>();
    const checkpointFailed = Promise.withResolvers<void>();
    let refuseCheckpoint = false;
    let baked = false;

    Object.defineProperty(app.computer, "camofoxAvailable", { get: () => baked });
    app.computer.resolveCamofoxImage = async () => baked;
    app.computer.use = (_name, work) => work();

    app.computerCamofox.call = async <T>(path: string, options?: { body?: object }) => {
        if (path === "/tabs") {
            profiles.push((options?.body as { userId: string }).userId);

            return { tabId: `fixture-${profiles.length}` } as T;
        }

        if (refuseCheckpoint && (path === "/nadi/flush/computer" || path.endsWith("/checkpoint"))) {
            checkpointStarted.resolve();
            await checkpointFailed.promise;

            throw new Error("fixture checkpoint failed");
        }

        if (path.startsWith("/tabs/group/")) {
            retired.push(path);

            return {} as T;
        }

        return { result: null, state: { url: "about:blank", logSeq: 0, logs: [] } } as T;
    };

    app.computerCamofox.closeManual = async () => assert.fail("retirement is not Desktop release");

    await app.setExtensionEnabled(account, "camofox.ts", true);
    await assert.rejects(app.browsers.open(id), /fixture Computer selected/);
    baked = true;
    const page = await app.browsers.open(id);

    assert.equal(app.browsers.page(id), page);
    assert.equal(page.hostDownloadPath, undefined);
    assert.ok(page.computerDownloads);
    assert.equal(app.browsers.usesHostProfile(id), false);
    await assert.rejects(app.browsers.open(host), /fixture Computer selected/);
    assert.deepEqual(profiles, ["computer"]);

    const profile = app.bots.of(bot.id)!;

    refuseCheckpoint = true;
    const saving = app.setCamofoxSettings({
        disableDefaultAddons: false,
        isolateBots: [profile.id],
    });
    const refused = assert.rejects(saving, /fixture checkpoint failed/);

    await checkpointStarted.promise;
    assert.equal(app.browsers.page(id), undefined, "fenced before persisting isolation");
    await assert.rejects(page.input([]), /closed/);
    checkpointFailed.resolve();
    await refused;
    assert.deepEqual(app.camofox.settings().isolateBots, []);
    assert.equal(app.browsers.page(id), undefined, "failed checkpoint does not reopen shared tab");
    await assert.rejects(app.browsers.open(id), /fixture checkpoint failed/);
    refuseCheckpoint = false;

    await app.setCamofoxSettings({ disableDefaultAddons: false, isolateBots: [profile.id] });
    assert.ok(page.closed);
    assert.equal(app.browsers.page(id), undefined);
    assert.notEqual(await app.browsers.open(id), page);
    assert.match(profiles.at(-1)!, /^bot-[a-f0-9]{64}$/);
    await app.setExtensionEnabled(account, "camofox.ts", false);
    assert.equal(retired.length, 2);
    assert.equal(app.browsers.page(id), undefined);
    await assert.rejects(app.browsers.open(id), /fixture Computer selected/);
});

for (const mode of ["computer", "chrome"] as const) {
    test(`the ${mode} override does not route to Camofox`, async (t) => {
        const { app, host, part } = await fixture(t, mode);

        app.webs.commit(part);
        assert.equal(app.browsers.usesHostProfile(host), false);
        assert.equal(app.browsers.state(host).title, "");
    });
}

test("enabled camofox with a damaged or mismatched runtime surfaces a repair error instead of falling back", async (t) => {
    const previous = process.env.NADI_CAMOFOX_RUNTIME;

    delete process.env.NADI_CAMOFOX_RUNTIME;
    t.after(() => {
        if (previous === undefined) {
            delete process.env.NADI_CAMOFOX_RUNTIME;
        } else {
            process.env.NADI_CAMOFOX_RUNTIME = previous;
        }
    });

    const { app, host } = await fixture(t, undefined, "broken-camofox");
    const computer = await app.bots.create(owner(app), { name: "Runner", kind: "computer" });
    const runtime = join(app.dataDir, "camofox", "runtime");
    const pkg = join(runtime, "node_modules", "@askjo", "camofox-browser");
    const cache = join(runtime, "camofox");

    await mkdir(pkg, { recursive: true });
    await mkdir(cache, { recursive: true });
    await writeFile(
        join(pkg, "package.json"),
        '{"name":"@askjo/camofox-browser","version":"0.0.0"}',
    );
    await writeFile(join(cache, "version.json"), '{"version":"0.0.0","release":"beta.0"}');

    await app.setExtensionEnabled(owner(app), "camofox.ts", true);
    assert.equal(app.browsers.usesHostProfile(host), true);
    assert.match(app.browsers.state(host).problem ?? "", /Repair or remove/);
    await assert.rejects(app.browsers.open(host), /Repair or remove/);
    await assert.rejects(app.browsers.open(Number(computer.id)), /fixture Computer selected/);

    await app.setExtensionEnabled(owner(app), "camofox.ts", false);
    assert.equal(app.browsers.usesHostProfile(host), false);
    await assert.rejects(app.browsers.open(host), /fixture Computer selected/);

    await rm(runtime, { recursive: true, force: true });
    await app.setExtensionEnabled(owner(app), "camofox.ts", true);
    assert.equal(app.browsers.usesHostProfile(host), false);
    await assert.rejects(app.browsers.open(host), /fixture Computer selected/);
});

test("enabled camofox keeps eligible opens blocked during repair handoff instead of falling back to Chromium", async (t) => {
    const previous = process.env.NADI_CAMOFOX_RUNTIME;

    delete process.env.NADI_CAMOFOX_RUNTIME;
    t.after(() => {
        if (previous === undefined) {
            delete process.env.NADI_CAMOFOX_RUNTIME;
        } else {
            process.env.NADI_CAMOFOX_RUNTIME = previous;
        }
    });

    const { app, host } = await fixture(t, undefined, "repairing-camofox");
    const computer = await app.bots.create(owner(app), { name: "Runner", kind: "computer" });
    const runtime = join(app.dataDir, "camofox", "runtime");
    const pkg = join(runtime, "node_modules", "@askjo", "camofox-browser");
    const cache = join(runtime, "camofox");

    await mkdir(pkg, { recursive: true });
    await mkdir(cache, { recursive: true });
    await writeFile(
        join(pkg, "package.json"),
        '{"name":"@askjo/camofox-browser","version":"0.0.0"}',
    );
    await writeFile(join(cache, "version.json"), '{"version":"0.0.0","release":"beta.0"}');

    await app.setExtensionEnabled(owner(app), "camofox.ts", true);

    const committed = Promise.withResolvers<void>();
    const releaseReload = Promise.withResolvers<void>();
    const originalReload = app.reloadExtension.bind(app);
    let published!: Promise<void>;

    app.reloadExtension = async (file) => {
        committed.resolve();
        await releaseReload.promise;
        await originalReload(file);
    };

    app.camofox.start = async (publish) => {
        published = publish(() => {});
    };

    await app.startCamofoxInstall();
    await committed.promise;

    assert.equal(app.browsers.usesHostProfile(host), true);
    assert.match(app.browsers.state(host).problem ?? "", /Camofox is being repaired/);
    await assert.rejects(app.browsers.open(host), /Camofox is being repaired/);
    await assert.rejects(app.browsers.open(Number(computer.id)), /fixture Computer selected/);

    releaseReload.resolve();
    await published;
    assert.match(app.browsers.state(host).problem ?? "", /Repair or remove/);
});
