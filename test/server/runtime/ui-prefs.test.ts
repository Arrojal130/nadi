// Server-persisted owner workflow UI preferences (`config.json` `uiPrefs`, owner `hello`, `POST /api/settings`).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { createHandler } from "../../../src/server/http.ts";
import { ConfigStore, parseUiPrefsPatch } from "../../../src/server/runtime/config.ts";
import { type App, cleanUp, openApp, owner, scriptedModel } from "../../helpers.ts";

const dirs: string[] = [];

after(async () => {
    await cleanUp();

    for (const dir of dirs) {
        rmSync(dir, { recursive: true, force: true });
    }
});

async function withApi<T>(
    app: App,
    run: (call: (path: string, body?: unknown, token?: string) => Promise<Response>) => Promise<T>,
): Promise<T> {
    const server = createServer(
        createHandler({
            app,
            localOwner: false,
            listen: { host: "127.0.0.1", port: 0 },
            restart() {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    try {
        return await run((path, body, token = app.config.ownerToken) =>
            fetch(`${base}/api/${path}`, {
                headers: {
                    authorization: `Bearer ${token}`,
                    "X-Pocket": "1",
                    "Content-Type": "application/json",
                },
                ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
            }),
        );
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
}

test("parseUiPrefsPatch validates all 10 synced keys and rejects invalid or unknown entries", () => {
    const valid = parseUiPrefsPatch({
        omOpensDraft: true,
        botRecentCount: 8,
        botDelegations: true,
        showThinking: true,
        speed: true,
        inlineFiles: true,
        group: "priority",
        folderHidden: true,
        specialAnimations: false,
        botLaunch: "quick",
    });

    assert.equal(valid.omOpensDraft, true);
    assert.equal(valid.botRecentCount, 8);
    assert.equal(valid.group, "priority");
    assert.equal(valid.botLaunch, "quick");

    assert.throws(() => parseUiPrefsPatch(null), /must be an object/);
    assert.throws(() => parseUiPrefsPatch([]), /must be an object/);
    assert.throws(() => parseUiPrefsPatch({}), /at least one preference/);
    assert.throws(() => parseUiPrefsPatch({ sidebarWidth: 320 }), /Invalid uiPrefs entry/);
    assert.throws(() => parseUiPrefsPatch({ peeks: true }), /Invalid uiPrefs entry/);
    assert.throws(() => parseUiPrefsPatch({ botRecentCount: 4 }), /Invalid uiPrefs entry/);
    assert.throws(() => parseUiPrefsPatch({ group: "archived" }), /Invalid uiPrefs entry/);
    assert.throws(() => parseUiPrefsPatch({ botLaunch: "turbo" }), /Invalid uiPrefs entry/);
    assert.throws(() => parseUiPrefsPatch({ omOpensDraft: "yes" }), /Invalid uiPrefs entry/);
    assert.throws(() => parseUiPrefsPatch(JSON.parse('{"__proto__":true}')), /Invalid uiPrefs/);
});

test("ConfigStore persists uiPrefs, reloads across restarts, and drops corrupt entries on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "nadi-uiprefs-"));

    dirs.push(dir);
    writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({
            version: 1,
            ownerToken: "tok",
            users: [],
            uiPrefs: {
                omOpensDraft: true,
                botRecentCount: 3,
                bogusKey: 123,
                group: "invalid",
            },
        }),
    );

    const store = new ConfigStore(dir);

    assert.deepEqual(store.uiPrefs, { omOpensDraft: true, botRecentCount: 3 });

    const merged = store.mergeUiPrefs({ inlineFiles: true, folderHidden: true });

    assert.deepEqual(merged, {
        omOpensDraft: true,
        botRecentCount: 3,
        inlineFiles: true,
        folderHidden: true,
    });

    const reloaded = new ConfigStore(dir);

    assert.deepEqual(reloaded.uiPrefs, merged);
    const onDisk = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));

    assert.deepEqual(onDisk.uiPrefs, merged);
});

test("POST /api/settings persists uiPrefs for owner only and exposes them only in owner hello", async () => {
    const app = await openApp(scriptedModel(() => fauxAssistantMessage([fauxText("ok")])));
    const guest = app.config.addUser("Guest", "guest");
    const viewer = app.config.addUser("Viewer", "viewer");

    const ownerHello0 = await app.hello(owner(app));

    assert.deepEqual(ownerHello0.server.uiPrefs, {});

    const guestHello0 = await app.hello(guest.user);

    assert.equal("uiPrefs" in guestHello0.server, false);

    await withApi(app, async (call) => {
        const saveRes = await call("settings", {
            uiPrefs: { omOpensDraft: true, botRecentCount: 8, inlineFiles: true },
        });

        assert.equal(saveRes.status, 200);
        assert.deepEqual(await saveRes.json(), {
            ok: true,
            uiPrefs: { omOpensDraft: true, botRecentCount: 8, inlineFiles: true },
        });

        const ownerHello1 = await app.hello(owner(app));

        assert.deepEqual(ownerHello1.server.uiPrefs, {
            omOpensDraft: true,
            botRecentCount: 8,
            inlineFiles: true,
        });
        const guestHello1 = await app.hello(guest.user);

        assert.equal("uiPrefs" in guestHello1.server, false);

        const guestPost = await call("settings", { uiPrefs: { omOpensDraft: false } }, guest.token);

        assert.equal(guestPost.status, 403);

        const viewerPost = await call("settings", { uiPrefs: { speed: true } }, viewer.token);

        assert.equal(viewerPost.status, 403);

        // Several settings at once: a refused one leaves the others unsaved.
        const mixed = await call("settings", {
            uiPrefs: { speed: true },
            approvalRule: "nobody",
        });

        assert.equal(mixed.status, 400);
        assert.equal(app.config.uiPrefs?.speed, undefined);

        const mergeRes = await call("settings", {
            uiPrefs: { folderHidden: true, botLaunch: "off" },
        });

        assert.equal(mergeRes.status, 200);
        assert.deepEqual(await mergeRes.json(), {
            ok: true,
            uiPrefs: {
                omOpensDraft: true,
                botRecentCount: 8,
                inlineFiles: true,
                folderHidden: true,
                botLaunch: "off",
            },
        });
    });
});
