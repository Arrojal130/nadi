// A site's HTTP sign-in in the Browser panel, on a phone: the card shows over the page, the owner types into its own
// fields (never the page's keys), and the site lets them in. Needs a Chromium-based browser, as browser.test.ts does.
import { newSession, until } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { loginName } from "../../../src/server/access/browser-logins.ts";

const ui = uiFixture();

test("the Browser panel's sign-in card at 390px signs the owner in", real, async (t) => {
    const { app, page } = ui;
    const keys: string[] = [];
    const locked = createServer((request, response) => {
        const inside = request.headers.authorization === `Basic ${btoa("ana:open sesame")}`;

        response.writeHead(inside ? 200 : 401, {
            "content-type": "text/html",
            ...(inside ? {} : { "www-authenticate": 'Basic realm="Lab"' }),
        });
        response.end(
            inside
                ? "<title>Inside</title>"
                : `<title>Locked</title><script>addEventListener("keydown", (e) => fetch("/key?" + e.key))</script>`,
        );

        if (request.url?.startsWith("/key")) {
            keys.push(request.url);
        }
    });

    await new Promise<void>((done) => locked.listen(0, "127.0.0.1", done));
    t.after(() => locked.close());
    const origin = `http://127.0.0.1:${(locked.address() as { port: number }).port}`;
    const id = await newSession(app);

    await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
    await page.navigate(`${ui.base}/s/${id}`);
    await page.evaluate(
        `(await import("/browser/browser.js")).openInBrowser(${JSON.stringify(`${origin}/`)}); 1`,
    );
    assert.ok(await page.waitFor({ selector: ".browser-auth", timeoutMs: 15_000 }), "the card");
    assert.ok(await page.waitFor({ text: "The site says: “Lab”" }));
    assert.equal(
        await page.evaluate(`document.documentElement.scrollWidth <= window.innerWidth`),
        "true",
        "no horizontal overflow at 390px",
    );

    await page.type({ selector: '.browser-auth input[autocomplete="username"]' }, "ana");
    await page.type({ selector: '.browser-auth input[type="password"]' }, "open sesame");
    await page.click({ selector: ".browser-auth .button.primary" });
    await until(
        () => app.browsers.page(Number(id))?.title === "Inside",
        "the page behind the sign-in",
    );
    assert.ok(await page.waitFor({ ms: 300 }));
    assert.equal(await page.evaluate(`!document.querySelector(".browser-auth")`), "true");
    assert.deepEqual(keys, [], "the page never got the typed keys");
    assert.equal(
        app.secretVault.read()[loginName({ origin, scheme: "basic", realm: "Lab" })]?.kind,
        "secret",
    );
});
