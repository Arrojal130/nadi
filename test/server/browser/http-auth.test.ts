import {
    type App,
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { BrowserLogins, loginName } from "../../../src/server/access/browser-logins.ts";
import { SecretVault } from "../../../src/server/access/secrets.ts";
import { Browsers } from "../../../src/server/browser.ts";
import { Chromium } from "../../../src/server/browser/cdp.ts";
import { findBrowser } from "../../../src/server/browser/discovery.ts";
import { normalizeUrl, withoutUserinfo } from "../../../src/server/browser/urls.ts";

after(cleanUp);

const site = { origin: "https://intranet.test", scheme: "basic", realm: "Lab" } as const;

test("a remembered sign-in is an ordinary vault secret no bot may use, found only for its own site", () => {
    const dir = mkdtempSync(join(root, "logins-"));
    const vault = new SecretVault(dir, () => {});

    vault.saveSecret("GITHUB_TOKEN", { value: "ghp-unrelated-1", bots: ["pi"] });
    new BrowserLogins(vault).save(site, { username: "ana", password: "open sesame" });
    vault.saveSecret("BROKEN_VALUE", { value: "not json at all", bots: ["pi"] });

    // A fresh reader parses the whole file: the unrelated secret and the login both survive.
    const again = new SecretVault(dir, () => {});
    const entry = again.read()[loginName(site)]!;
    const logins = new BrowserLogins(again);

    assert.equal(again.read().GITHUB_TOKEN?.value, "ghp-unrelated-1");
    assert.deepEqual([entry.kind, entry.kind === "secret" && entry.bots], ["secret", []]);
    assert.doesNotMatch(JSON.stringify(again.summaries()), /ana|sesame/);
    assert.deepEqual(logins.find(site), { username: "ana", password: "open sesame" });
    assert.equal(logins.find({ ...site, realm: "Other" }), undefined);
    assert.equal(logins.find({ ...site, origin: "http://intranet.test" }), undefined);

    // Signing in again replaces it.
    logins.save(site, { username: "ana", password: "new password" });
    assert.equal(logins.find(site)?.password, "new password");

    // No bot may be given it, ask for it, or take its name; other secrets are never stored bot-less.
    const name = loginName(site);

    assert.throws(() => again.saveSecret(name, { value: "x".repeat(9), bots: ["pi"] }), /Browser/);
    assert.throws(() => again.create(name, { value: "x".repeat(9), bots: ["pi"], by: "box" }));
    assert.throws(() => again.storeUnshared("GITHUB_TOKEN", "y".repeat(9), "note"));
    assert.deepEqual(
        again
            .list("pi")
            .map((each) => each.name)
            .sort(),
        ["BROKEN_VALUE", "GITHUB_TOKEN"],
    );

    // Realms that share a long beginning are still two sites.
    const long = { ...site, realm: `${"r".repeat(300)}-a` };

    logins.save(long, { username: "ana", password: "realm a" });
    assert.equal(logins.find({ ...long, realm: `${"r".repeat(300)}-b` }), undefined);
    assert.equal(logins.find(long)?.password, "realm a");
});

test("a user:password@ part never stays in an address the chat or logs show", () => {
    assert.equal(normalizeUrl("https://ana:secret@intranet.test/x"), "https://intranet.test/x");
    assert.equal(withoutUserinfo("http://ana:secret@127.0.0.1:8080/"), "http://127.0.0.1:8080/");
    assert.equal(withoutUserinfo("https://example.com/@me"), "https://example.com/@me");
});

const real = {
    skip: findBrowser() === undefined ? "no Chromium-based browser on this machine" : false,
};

test(
    "the owner signs in to a site's HTTP sign-in from the panel, and a remembered one answers again",
    real,
    async () => {
        const locked = createServer((request, response) => {
            if (request.url === "/open") {
                response.writeHead(200, { "content-type": "text/html" });
                response.end("<title>Open</title>");
            } else if (request.headers.authorization === `Basic ${btoa("ana:open sesame")}`) {
                response.writeHead(200, { "content-type": "text/html" });
                response.end("<title>Inside</title>");
            } else {
                response.writeHead(401, {
                    "www-authenticate": 'Basic realm="Lab"',
                    "content-type": "text/html",
                });
                response.end("<title>Locked</title>");
            }
        });

        await new Promise<void>((done) => locked.listen(0, "127.0.0.1", done));
        const origin = `http://127.0.0.1:${(locked.address() as { port: number }).port}`;
        const app: App = await openApp(
            scriptedModel(() => undefined as never),
            join(root, "auth-app"),
        );
        const { createHandler } = await import("../../../src/server/http.ts");
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );

        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const api = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
        const guest = app.config.addUser("Gus", "guest");

        const post = async (token: string, action: string, body: object) => {
            const response = await fetch(`${api}/c/${id}/browser/${action}`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${token}`,
                    "x-pocket": "1",
                    "content-type": "application/json",
                },
                body: JSON.stringify(body),
            });

            return {
                status: response.status,
                body: (await response.json()) as Record<string, any>,
            };
        };

        const id = await newSession(app);
        const auth = () => app.browsers.state(Number(id)).auth;
        const asked = { origin, realm: "Lab", scheme: "basic" };
        const ownerToken = app.config.ownerToken;

        try {
            await post(ownerToken, "navigate", { url: `${origin}/` });
            await until(() => auth() !== undefined, "the sign-in request");
            assert.deepEqual(auth(), { ...asked, failed: false });

            // Only the owner answers, and only the request on the page.
            const login = { ...asked, username: "ana", password: "open sesame" };

            assert.equal((await post(guest.token, "auth", login)).status, 403);
            assert.equal(
                (await post(ownerToken, "auth", { ...login, realm: "Other" })).status,
                409,
            );

            // A refused password shows as refused, and nothing is remembered.
            const wrong = await post(ownerToken, "auth", { ...login, password: "wrong one" });

            assert.deepEqual([wrong.body.accepted, wrong.body.remembered], [false, false]);
            await until(() => auth()?.failed === true, "the refusal");
            assert.equal(app.browserLogins.find(asked as never), undefined);

            const right = await post(ownerToken, "auth", login);

            assert.deepEqual([right.body.accepted, right.body.remembered], [true, true]);
            await until(
                () => app.browsers.page(Number(id))?.title === "Inside",
                "the page behind the sign-in",
            );
            assert.equal(auth(), undefined);
            assert.equal(app.secretVault.read()[loginName(asked as never)]?.kind, "secret");

            // A new browser asks again. While someone else sees the chat the owner answers by hand; then the vault does.
            await app.browsers.closeAll();
            await post(ownerToken, "navigate", { url: `${origin}/` });
            await until(() => auth() !== undefined, "the request in a new browser");
            await new Promise((done) => setTimeout(done, 300));
            assert.notEqual(app.browsers.page(Number(id))?.title, "Inside");

            // From another page, as people browse: the vault answers the page asked for, not the one before it.
            app.removeUser(owner(app), guest.user.id);
            await post(ownerToken, "navigate", { url: `${origin}/open` });
            await until(() => app.browsers.page(Number(id))?.title === "Open", "an open page");
            await post(ownerToken, "navigate", { url: `${origin}/` });
            await until(
                () => app.browsers.page(Number(id))?.title === "Inside",
                "the remembered sign-in",
            );
            assert.equal(auth(), undefined);
        } finally {
            server.closeAllConnections();
            server.close();
            locked.close();
            await app.close();
        }
    },
);

test(
    "the computer's browser answers a site's sign-in from the panel; a remote not marked for it keeps no card",
    real,
    async () => {
        let refused = 0;
        const locked = createServer((request, response) => {
            if (request.headers.authorization === `Basic ${btoa("ana:open sesame")}`) {
                response.writeHead(200, { "content-type": "text/html" });
                response.end("<title>Inside</title>");
            } else {
                refused++;
                response.writeHead(401, { "www-authenticate": 'Basic realm="Lab"' });
                response.end("<title>Locked</title>");
            }
        });

        await new Promise<void>((done) => locked.listen(0, "127.0.0.1", done));
        const origin = `http://127.0.0.1:${(locked.address() as { port: number }).port}`;

        // Each arm its own browser process, so Chromium's sign-in cache never answers for the other.
        // The owner's own Chrome leaves `signIns` out: no card unless a remote asks for it.
        const remote = (signIns?: true) => {
            const dataDir = mkdtempSync(join(root, "remote-auth-"));

            return new Browsers({
                dataDir,
                remote: {
                    claims: () => true,
                    launch: () => Chromium.launch(findBrowser()!, join(dataDir, "people"), []),
                    tabs: true,
                    ...(signIns && { signIns }),
                },
            });
        };

        const computer = remote(true);
        const chrome = remote();

        try {
            const plain = await chrome.open(1);

            await plain.navigate(`${origin}/`).catch(() => {});
            await until(() => refused === 1, "the site's refusal");
            assert.equal(chrome.state(1).auth, undefined);

            const page = await computer.open(1);

            await page.navigate(`${origin}/`).catch(() => {});
            await until(() => computer.state(1).auth !== undefined, "the sign-in request");
            assert.deepEqual(computer.state(1).auth, {
                origin,
                realm: "Lab",
                scheme: "basic",
                failed: false,
            });
            assert.equal(
                await page.authenticate({ username: "ana", password: "open sesame" }),
                true,
            );
            await until(() => page.title === "Inside", "the page behind the sign-in");
        } finally {
            locked.closeAllConnections();
            locked.close();
            await Promise.all([
                computer.closeAll({ final: true }),
                chrome.closeAll({ final: true }),
            ]);
        }
    },
);
