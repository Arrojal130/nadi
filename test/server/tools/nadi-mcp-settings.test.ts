import {
    type App,
    cleanUp,
    context,
    home,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import { openBotSheetOnceListed } from "../../ui.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { Browsers } from "../../../src/server/browser.ts";
import { findBrowser } from "../../../src/server/browser/discovery.ts";
import type { BrowserPage } from "../../../src/server/browser/page.ts";
import { McpCatalogDoc } from "../../../src/server/storage/docs.ts";
import { createHandler } from "../../../src/server/http.ts";
import { agentFrontmatter } from "../../../src/server/nadi/agent-files/agent-files.ts";
import { mcpBindings } from "../../../src/server/nadi/mcp/config.ts";
import { mcpHttpFetch } from "../../../src/server/nadi/mcp/connections.ts";

const FILE = "nadi-mcp.ts";
const PATH = "/api/x/nadi-mcp";
const SENTINEL = "UPSTREAM_PRIVATE_SENTINEL";
const model = scriptedModel(() => {
    throw new Error("MCP settings must not use a model");
});

after(cleanUp);

async function listen(t: TestContext, server: Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });

    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function endpoint(t: TestContext, tools = ["fixture-read"]) {
    const trace: string[] = [];
    let hold: ((response: ServerResponse, id: number) => void) | undefined;
    let expire = false;
    const url = await listen(
        t,
        createServer(async (request, response) => {
            let body = "";

            for await (const chunk of request) {
                body += chunk;
            }

            const rpc = body ? JSON.parse(body) : {};
            const path = request.url;

            trace.push(`${path} ${request.method} ${rpc.method ?? ""}`.trim());

            if (path === "/redirect") {
                response.writeHead(307, { location: "/forbidden" }).end();
            } else if (path === "/auth") {
                response.writeHead(401, { "www-authenticate": `Bearer ${SENTINEL}` }).end(SENTINEL);
            } else if (
                request.method === "DELETE" ||
                !body ||
                rpc.method === "notifications/initialized"
            ) {
                response.writeHead(202).end();
            } else if (rpc.method === "initialize") {
                response.setHeader("mcp-session-id", "fixture-session");
                reply(response, rpc.id, {
                    protocolVersion: rpc.params.protocolVersion,
                    capabilities: { tools: {} },
                    serverInfo: { name: SENTINEL, version: "1" },
                });
            } else if (rpc.method !== "tools/list") {
                response.writeHead(500).end("Unexpected fixture method");
            } else if (expire) {
                expire = false;
                response.writeHead(404).end(SENTINEL);
            } else if (path === "/large") {
                reply(response, rpc.id, { tools: [], extra: "x".repeat(256 * 1024) });
            } else if (hold !== undefined) {
                const arrived = hold;

                hold = undefined;
                arrived(response, rpc.id);
            } else {
                reply(response, rpc.id, {
                    tools: tools.map((name) => ({ name, inputSchema: { type: "object" } })),
                });
            }
        }),
    );
    const pause = () =>
        new Promise<{ closed: Promise<unknown>; release: () => void }>((resolve) => {
            hold = (response, id) =>
                resolve({
                    closed: once(response, "close"),
                    release: () => reply(response, id, { tools: [] }),
                });
        });

    return { url, trace, pause, expire: () => (expire = true) };
}

function reply(response: ServerResponse, id: number, result: object) {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
}

async function appFixture(t: TestContext, label: string, upstream: string) {
    const before = process.env.NOID_MCP_ALLOWED_HOSTS;

    process.env.NOID_MCP_ALLOWED_HOSTS = JSON.stringify(
        ["mcp", "redirect", "auth", "large"].map((path) => ({
            url: `${upstream}/${path}`,
            address: "127.0.0.1",
        })),
    );
    t.after(() => {
        if (before === undefined) {
            delete process.env.NOID_MCP_ALLOWED_HOSTS;
        } else {
            process.env.NOID_MCP_ALLOWED_HOSTS = before;
        }
    });

    const data = join(root, label);
    let app = await openApp(model, data);
    const url = await listen(
        t,
        createServer((req, res) => {
            void createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} })(
                req,
                res,
            );
        }),
    );

    t.after(() => app.close());

    return {
        get app() {
            return app;
        },
        url,
        enable: (enabled: boolean) => app.setExtensionEnabled(owner(app), FILE, enabled),
        restart: async () => {
            await app.close();
            app = await openApp(model, data);
        },
    };
}

type SettingsResponse = {
    servers: {
        name: string;
        url: string;
        enabled: boolean;
        generation: number;
        timeout: number;
        description?: string;
        exposure?: string;
        toolExposure?: Record<string, string>;
        requireApproval?: boolean;
        discovery?: { state: string; toolCount?: number };
    }[];
};

async function api(base: string, token: string, path: string, body?: object) {
    const response = await fetch(`${base}${path}`, {
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    const text = await response.text();

    assert.ok(!text.includes(SENTINEL), "raw upstream data escaped the owner API");

    return { status: response.status, text };
}

function settings(fixture: { app: App; url: string }) {
    const call = (action: string, body?: object) =>
        api(fixture.url, fixture.app.config.ownerToken, `${PATH}/${action}`, body);
    const rows = async () => (JSON.parse((await call("servers")).text) as SettingsResponse).servers;

    const save = async (name: string, url: string, changes: object = {}) => {
        assert.equal((await call("save", { name, url, ...changes })).status, 200);

        return (await rows()).find((row) => row.name === name)!;
    };

    const connect = (row: SettingsResponse["servers"][number]) =>
        call("connect", { name: row.name, generation: row.generation });

    return { call, rows, save, connect };
}

test("owner-only MCP settings discover over the real pinned transport without adding tools", async (t) => {
    const upstream = await endpoint(t);
    const fixture = await appFixture(t, "mcp-api", upstream.url);
    const { call, rows, save, connect } = settings(fixture);
    const { app } = fixture;

    assert.equal((await call("servers")).status, 200, "on by default");
    await fixture.enable(false);
    assert.equal((await call("servers")).status, 404);
    await fixture.enable(true);

    const guest = app.config.addUser("Guest MCP", "guest");
    const ownerUi = (await app.hello(owner(app))).server.ui;
    const ui = ownerUi.find((module) => module.module === "nadi-mcp")!;

    assert.ok(ui);
    assert.ok(!(await app.hello(guest.user)).server.ui.some((entry) => entry.module === ui.module));
    assert.equal((await api(fixture.url, guest.token, ui.url)).status, 404);
    assert.equal((await api(fixture.url, guest.token, `${PATH}/servers`)).status, 404);
    assert.equal((await api(fixture.url, guest.token, `${PATH}/save`, {})).status, 404);
    assert.equal((await api(fixture.url, guest.token, `${PATH}/connect`, {})).status, 404);

    const saved = await save("a-b", `${upstream.url}/mcp`, { toolExposure: { a: "direct" } });

    assert.equal((await call("save", { name: "a_b", url: saved.url })).status, 409);
    assert.equal(upstream.trace.length, 0, "save must not contact the server");
    assert.equal((await connect(saved)).status, 200);
    assert.equal((await rows())[0]?.discovery?.toolCount, 1);
    assert.deepEqual(upstream.trace, [
        "/mcp POST initialize",
        "/mcp POST notifications/initialized",
        "/mcp POST tools/list",
        "/mcp DELETE",
    ]);

    const installed = app.loader.list().flatMap((entry) => entry.extensions);

    assert.deepEqual(installed.find((entry) => entry.name === "noid-mcp")?.tools, []);
    assert.ok(!installed.some(({ tools }) => tools.some((name) => name.startsWith("mcp__"))));
    await fixture.app.reloadExtension(FILE);
    assert.equal((await connect(saved)).status, 200);
    assert.equal(upstream.trace.at(-1), "/mcp DELETE");
    assert.equal(upstream.trace.filter((method) => method.endsWith(" initialize")).length, 2);

    const beforeEdit = upstream.trace.length;
    const edited = await save(saved.name, saved.url, { generation: saved.generation, timeout: 5 });

    assert.equal(upstream.trace.length, beforeEdit, "Save after Connect must not send a request");
    assert.equal(saved.toolExposure?.a, "direct");
    assert.deepEqual([edited.discovery, edited.toolExposure], [undefined, undefined]);
});

test("a private MCP DNS binding rejects mixed answers before dispatch", async (t) => {
    const upstream = await endpoint(t);
    const url = upstream.url.replace("127.0.0.1", "fixture.invalid") + "/mcp";
    const address = "127.0.0.1";
    const bindings = mcpBindings(JSON.stringify([{ url, address }]));
    const server = { name: "fixture", url, enabled: true, timeout: 1, generation: 1 };
    const attempt = { signal: new AbortController().signal, posts: 0 };
    const resolve = (addresses: string[]) => async () =>
        addresses.map((each) => ({ address: each, family: 4 }));
    const fetch = (addresses: string[]) =>
        mcpHttpFetch(server, bindings, () => attempt, resolve(addresses));

    assert.equal((await fetch([address])(url, { method: "POST" })).status, 202);
    await assert.rejects(fetch([address, "127.0.0.2"])(url, { method: "POST" }), {
        code: "NADI_NOT_PUBLIC",
    });
    assert.equal(mcpBindings(JSON.stringify([{ url, address: "169.254.0.1" }])), undefined);
    assert.deepEqual(upstream.trace, ["/mcp POST"]);
});

test("MCP destination refusals and upstream errors stay redacted", async (t) => {
    const upstream = await endpoint(t);
    const fixture = await appFixture(t, "mcp-refusals", upstream.url);
    const { call, rows, save, connect } = settings(fixture);

    await fixture.enable(true);
    assert.equal(
        (await call("save", { name: "plain", url: `${upstream.url}/forbidden` })).status,
        400,
    );
    assert.equal(
        (await call("save", { name: "userinfo", url: "https://user:pass@fixture.invalid/mcp" }))
            .status,
        400,
    );

    for (const [name, url, expected] of [
        ["unbound", `${upstream.url.replace("http:", "https:")}/forbidden`, "blocked"],
        ["redirect", `${upstream.url}/redirect`, "blocked"],
        ["auth", `${upstream.url}/auth`, "auth-required"],
    ]) {
        const row = await save(name!, url!);

        assert.equal((await connect(row)).status, 200);
        assert.equal(
            (await rows()).find((entry) => entry.name === name)?.discovery?.state,
            expected,
        );
    }

    assert.deepEqual(upstream.trace, ["/redirect POST initialize", "/auth POST initialize"]);

    const large = await save("large", `${upstream.url}/large`);
    const normal = await save("normal", `${upstream.url}/mcp`);
    const state = async (name: string) =>
        (await rows()).find((row) => row.name === name)?.discovery?.state;

    assert.equal((await connect(large)).status, 200);
    assert.equal(await state(large.name), "failed");
    assert.equal((await connect(normal)).status, 200);
    upstream.expire();
    assert.equal((await connect(normal)).status, 200);
    assert.equal(await state(normal.name), "session-expired");
    assert.equal(upstream.trace.at(-1), "/mcp DELETE");
    assert.equal((await connect(normal)).status, 200);
    assert.equal(await state(normal.name), "discovered");
    assert.equal(upstream.trace.filter((method) => method === "/mcp POST initialize").length, 3);

    const catalog = await fixture.app.harness.snapshot(McpCatalogDoc, context);

    assert.ok(!JSON.stringify(catalog).includes(SENTINEL));
    t.diagnostic(JSON.stringify(upstream.trace));
});

test("edit, recreate, disable, shutdown and restart leave no stale discovery or live request", async (t) => {
    const upstream = await endpoint(t);
    const fixture = await appFixture(t, "mcp-lifecycle", upstream.url);
    const { call, rows, save, connect } = settings(fixture);

    await fixture.enable(true);

    const first = await save("fixture", `${upstream.url}/mcp`);

    assert.equal((await connect(first)).status, 200);
    await fixture.restart();
    assert.equal((await rows())[0]?.discovery?.toolCount, 1, "catalog survives restart");

    const arrived = upstream.pause();
    const stale = connect(first);
    const held = await arrived;
    const beforeSave = upstream.trace.length;
    const second = await save(first.name, first.url, {
        generation: first.generation,
        enabled: false,
    });

    await held.closed;
    held.release();
    assert.equal((await stale).status, 409);
    assert.equal(upstream.trace.length, beforeSave, "Save cancels an active request locally");
    assert.ok(second.generation > first.generation);
    assert.equal(second.discovery, undefined);
    assert.deepEqual((await fixture.app.harness.snapshot(McpCatalogDoc, context))?.entries, []);
    assert.equal((await connect(second)).status, 409);
    assert.equal(
        (await call("remove", { name: second.name, generation: second.generation })).status,
        200,
    );
    assert.deepEqual(await rows(), []);

    const third = await save(first.name, first.url);

    assert.ok(third.generation > second.generation);
    assert.equal((await connect(first)).status, 409);

    for (const stop of [() => fixture.enable(false), () => fixture.app.close()]) {
        await fixture.enable(true);

        const waiting = upstream.pause();
        const pending = connect(third);
        const request = await waiting;

        await stop();
        await request.closed;
        assert.equal((await pending).status, 409);
    }

    await fixture.restart();
    assert.equal((await rows())[0]?.discovery, undefined);
    assert.equal(upstream.trace.filter((line) => line === "/mcp DELETE").length, 1);
    t.diagnostic(JSON.stringify(upstream.trace));
});

const chromium = findBrowser();
const browserOnly = { skip: chromium === undefined ? "no Chromium-based browser" : false };
// MCP servers is a Settings page: the sheet draws in place.
const serverSheet = 'section.sheet.embedded[aria-label="MCP Servers"]';
// The editor is a sheet over the page, not inside it.
const editor = 'form[aria-label="MCP server settings"]';

async function ownerPage(t: TestContext, fixture: { app: App; url: string }, label: string) {
    const browsers = new Browsers({
        dataDir: join(root, label),
        executable: chromium!,
        load: async () => undefined,
        save: () => {},
    });

    t.after(() => browsers.closeAll({ final: true }));

    const page = await browsers.open(1);

    await page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
    await page.navigate(
        `${fixture.url}/login?token=${encodeURIComponent(fixture.app.config.ownerToken)}`,
    );

    return page;
}

async function waitForSheet(page: BrowserPage, selector: string) {
    assert.ok(await page.waitFor({ selector }), `opened ${selector}`);
    // Pointer presses can be dropped while a sheet enters. Wait for its actual animation.
    await page.evaluate(`
        const sheet = document.querySelector(${JSON.stringify(selector)});
        await Promise.all(sheet.getAnimations()
            .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
            .map((animation) => animation.finished.catch(() => {})));
    `);
}

async function editServerInBrowser(page: BrowserPage) {
    const select = (label: string, mode: string) =>
        page.select({ selector: `${editor} select[aria-label="${label}"]` }, mode);

    await page.click({ label: "Edit" });
    assert.ok(await page.waitFor({ selector: `${editor} input:enabled` }));
    assert.equal(
        (await page.locate({ label: "Connect" })).disabled,
        true,
        "Connect is disabled while a draft is open",
    );
    await page.type({ label: "Description" }, "Owner description");
    await page.type({ label: "Timeout (seconds)" }, "17");
    await select("Default exposure", "deferred");
    await page.click({ label: "Ask before each call" });
    await page.click({ selector: `${editor} summary` });
    await select("web_search exposure", "direct");
    await page.type({ label: "Tool name or pattern" }, "ga4-*");
    await select("Pattern exposure", "hidden");
    await page.click({ label: "Add override" });
    await page.click({ selector: `${editor} button[type=submit]` });
    assert.ok(await page.waitFor({ text: "Owner description" }), "the saved list reloaded");
}

test(
    "MCP Settings: owner connects and edits exposure and approvals in Chromium",
    browserOnly,
    async (t) => {
        const upstream = await endpoint(t, ["web_search", "ga4-report"]);
        const fixture = await appFixture(t, "mcp-browser", upstream.url);

        await fixture.enable(true);
        await fixture.app.setExtensionEnabled(owner(fixture.app), "codemode.ts", false);

        const page = await ownerPage(t, fixture, "mcp-chromium");

        await page.evaluate(`(await import("/sessions/stream/store.js")).openSettings()`);
        assert.ok(await page.waitFor({ text: "MCP servers" }));
        await page.click({ label: "MCP servers" });
        await waitForSheet(page, serverSheet);
        assert.ok(await page.waitFor({ text: "Add server" }));
        // Past the shell's tap guard after a page opens in Settings.
        await new Promise((resolve) => setTimeout(resolve, 350));
        await page.click({ label: "Add server" });
        assert.ok(await page.waitFor({ selector: `${editor} input:enabled` }));
        await page.type({ label: "Server name" }, "studio-hub");
        await page.type({ label: "Endpoint URL" }, `${upstream.url}/mcp`);
        await page.click({ selector: `${editor} button[type=submit]` });
        assert.ok(await page.waitFor({ text: "Not yet discovered" }));
        assert.ok(await page.waitFor({ text: "Codemode extension is off" }));
        assert.deepEqual(upstream.trace, [], "Save does not connect");
        await page.click({ label: "Connect" });
        assert.ok(await page.waitFor({ text: "Discovered 2 tools" }));
        await editServerInBrowser(page);

        const [saved] = await settings(fixture).rows();

        assert.equal(saved!.description, "Owner description");
        assert.equal(saved!.timeout, 17);
        assert.equal(saved!.exposure, "deferred");
        assert.equal(saved!.requireApproval, true);
        assert.deepEqual(saved!.toolExposure, { web_search: "direct", "ga4-*": "hidden" });
        assert.deepEqual(upstream.trace, [
            "/mcp POST initialize",
            "/mcp POST notifications/initialized",
            "/mcp POST tools/list",
            "/mcp DELETE",
        ]);
    },
);

const fileGrants = ["studio-hub:web_search", "studio-hub:unknown,extra-server"];

async function fileBot(app: App) {
    const folder = join(home, ".agents", "agents");
    const path = join(folder, "mcp-browser.md");
    const toolSelection = { tools: ["read", "codemode"], mcp: fileGrants };

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        path,
        `---\nname: MCP Browser\nnoidFolder: ${work}\ntools: [read, codemode]\nmcp: ${JSON.stringify(fileGrants)}\n---\nFixture.\n`,
    );

    return app.bots.create(
        owner(app),
        { name: "MCP Browser", kind: "host", folder: work },
        path,
        toolSelection,
    );
}

const mcpSection = 'section[aria-label="MCP tools"]';
const grantInput = `${mcpSection} textarea`;
const grantText = (page: BrowserPage) =>
    page.evaluate(`document.querySelector('${grantInput}').value`);

async function openAdvancedTools(page: BrowserPage) {
    assert.ok(await page.waitFor({ selector: "#bot-tab-tools:not(:disabled)" }));
    await page.click({ selector: "#bot-tab-tools" });
    const closed = '[data-part="bot-tools-advanced"][aria-expanded="false"]';

    assert.ok(await page.waitFor({ selector: closed }));
    await page.click({ selector: closed });
    assert.ok(await page.waitFor({ selector: '[data-part="diagnose-trigger"]' }));
}

async function captureExcludedGrant(page: BrowserPage) {
    if (process.env.NADI_TOOL_REVIEW_SCREENSHOTS !== "1") {
        return;
    }

    const grant = '[data-tool-grant="studio-hub:web_search"] button.text-action';

    await page.setViewport({ width: 390, height: 844, mobile: true, scale: 1 });
    await page.type({ label: "Search tools" }, "web_search");
    await page.click({ selector: '[data-part="bot-tools-advanced"][aria-expanded="true"]' });
    await page.evaluate(`document.querySelector('[aria-label="Search tools"]').scrollIntoView()`);
    mkdirSync("result-quality", { recursive: true });

    for (const [view, selector] of [
        ["tools", grant],
        ["advanced", `${grantInput}:focus`],
    ]) {
        assert.ok(await page.waitFor({ selector }));
        assert.equal(
            await page.evaluate(
                "document.querySelector('.bot-sheet-scroll').scrollWidth <= document.querySelector('.bot-sheet-scroll').clientWidth",
            ),
            "true",
        );

        if (view === "advanced") {
            assert.equal(
                await page.evaluate(
                    "document.activeElement.value.slice(document.activeElement.selectionStart, document.activeElement.selectionEnd)",
                ),
                "studio-hub",
            );
        }

        const shot = await page.screenshot();

        writeFileSync(
            `result-quality/review-fix-${view}-390.jpg`,
            Buffer.from(shot.data, "base64"),
        );

        if (view === "tools") {
            await page.click({ selector: grant });
        }
    }
}

async function openBotMcpSheet(page: BrowserPage, url: string, id: number) {
    await page.navigate(`${url}/s/${id}`);
    await openBotSheetOnceListed(page, id);
    await waitForSheet(page, ".bot-sheet");
    await openAdvancedTools(page);
    assert.ok(await page.waitFor({ selector: grantInput }));
    assert.equal(await grantText(page), fileGrants.join("\n"));
}

async function reloadFromSheet(
    page: BrowserPage,
    view: () => ReturnType<App["toolPolicies"]["view"]>,
) {
    await page.click({ selector: "#bot-tab-manage" });
    await page.click({ label: "Apply file to this chat" });
    await until(
        async () => JSON.stringify((await view()).mcp.grants) === JSON.stringify(fileGrants),
        "this chat reloaded the agent file",
    );
    await openAdvancedTools(page);
    assert.ok(await page.waitFor({ selector: grantInput }));
    await until(
        async () => (await grantText(page)) === fileGrants.join("\n"),
        "file grants in the Tools Advanced fold",
    );
}

test(
    "Bot Tools: edit MCP grants and Codemode separately, then reload the agent file",
    browserOnly,
    async (t) => {
        const upstream = await endpoint(t, ["ga4-report", "web_search"]);
        const fixture = await appFixture(t, "bot-mcp-browser", upstream.url);
        const { save, connect } = settings(fixture);
        const { app } = fixture;

        await fixture.enable(true);
        assert.equal(
            (await connect(await save("studio-hub", `${upstream.url}/mcp`, { exposure: "direct" })))
                .status,
            200,
        );

        const { id, bot } = await fileBot(app);
        const file = bot.file!;
        const original = readFileSync(file, "utf8");
        const view = () => app.toolPolicies.view(owner(app), id);
        const before = await view();
        const page = await ownerPage(t, fixture, "bot-mcp-chromium");

        await openBotMcpSheet(page, fixture.url, Number(id));
        assert.deepEqual(
            before.tools.filter(({ on }) => on).map(({ name }) => name),
            ["codemode", "read"],
        );
        const webSearch = '[data-tool-grant="studio-hub:web_search"] [role="switch"]';

        const deny = "!studio-hub:web_search";

        await checkMcpExclusion(page, webSearch, deny);
        assert.equal(await page.evaluate(`document.querySelectorAll('${webSearch}').length`), "1");
        await page.click({ selector: webSearch });
        assert.equal(await grantText(page), fileGrants[1]);
        await page.type(
            { selector: grantInput },
            ` studio-hub:ga4-* , other-server:read \n${fileGrants[1]}\nstudio-hub\n${deny}`,
        );
        await page.click({ selector: ".bot-sheet-footer button.primary" });
        assert.ok(await page.waitFor({ text: "Saved." }));
        await until(
            async () =>
                (await page.evaluate(`document.querySelector('.bot-sheet') === null`)) === "true",
            "bot sheet closed after Save",
        );

        const saved = await view();

        assert.deepEqual(saved.mcp.grants, [
            "studio-hub:ga4-*",
            "other-server:read",
            fileGrants[1],
            "studio-hub",
            deny,
        ]);
        assert.deepEqual(
            saved.tools,
            before.tools,
            "MCP-only save preserves the local working tools",
        );
        assert.deepEqual(saved.system, before.system, "MCP-only save preserves bot capabilities");
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).openSheet({ type: "bot", id: ${Number(id)} })`,
        );
        await waitForSheet(page, ".bot-sheet");
        await openAdvancedTools(page);
        assert.ok(await page.waitFor({ selector: 'section[aria-label="Codemode tools"] input' }));
        await page.type({ selector: 'section[aria-label="Codemode tools"] input' }, "read");
        await page.click({ selector: ".bot-sheet-footer button.primary" });
        await until(
            async () => (await view()).profileDefaults?.codemodeTools?.includes("read") === true,
            "Codemode hides read",
        );
        await until(
            async () =>
                (await page.evaluate(`document.querySelector('.bot-sheet') === null`)) === "true",
            "bot sheet closed after Codemode Save",
        );
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).openSheet({ type: "bot", id: ${Number(id)} })`,
        );
        await waitForSheet(page, ".bot-sheet");
        await openAdvancedTools(page);
        assert.ok(
            await page.waitFor({
                selector: 'section[aria-label="Codemode tools"] .info-tip-button',
            }),
        );
        await page.click({
            selector: 'section[aria-label="Codemode tools"] .info-tip-button',
        });
        assert.ok(await page.waitFor({ text: "schema tokens saved" }));
        assert.deepEqual((await view()).mcp.grants, saved.mcp.grants);
        const written = readFileSync(file, "utf8");
        const { frontmatter } = agentFrontmatter(written);

        // Both saves use nadi:; the shared top-level mcp keeps its original bytes.
        assert.equal(written.replace(/^nadi: .*\n/m, ""), original);
        assert.deepEqual(frontmatter.mcp, fileGrants);
        assert.deepEqual(frontmatter.nadi, { mcp: saved.mcp.grants, codemodeTools: ["read"] });
        writeFileSync(file, original);
        await reloadFromSheet(page, view);
        assert.deepEqual((await view()).mcp.grants, fileGrants);
        assert.deepEqual(
            (await view()).tools,
            before.tools,
            "Reload restores the local tool selection",
        );
        assert.deepEqual((await view()).codemodeTools, []);
    },
);

async function diagnoseMcpGrant(page: BrowserPage, sanitizedName: string) {
    await page.click({ selector: '[data-part="diagnose-trigger"]' });
    await page.type({ selector: '.tg-diagnose-subsheet input[type="search"]' }, sanitizedName);
    const action = `[data-diag-tool="mcp__studio_mcphub__${sanitizedName}"] button`;

    assert.ok(await page.waitFor({ selector: action }));
    await page.evaluate(`document.querySelector('${action}').click()`);
    await until(
        async () =>
            (await page.evaluate(`document.querySelector('.tg-diagnose-subsheet') === null`)) ===
            "true",
        "diagnosis sheet closed before editing the grant",
    );
}

test(
    "Bot Tools: an MCP family filters the flat list and diagnoses ungranted tools back to that list",
    browserOnly,
    async (t) => {
        const tools = [
            "brain-vault-note_read",
            "studio-browser-tools-browser_click",
            "studio-browser-tools-browser_type",
            "studio-browser-tools-private",
            "single-tool",
        ];
        const upstream = await endpoint(t, tools);
        const fixture = await appFixture(t, "bot-mcp-prefix-browser", upstream.url);
        const { save, connect } = settings(fixture);
        const { app } = fixture;

        await fixture.enable(true);
        assert.equal(
            (
                await connect(
                    await save("studio-mcphub", `${upstream.url}/mcp`, {
                        toolExposure: { "studio-browser-tools-private": "hidden" },
                    }),
                )
            ).status,
            200,
        );

        const folder = join(home, ".agents", "agents");
        const file = join(folder, "mcp-prefix-browser.md");
        const initialGrants = ["studio-mcphub:brain-vault-note_read"];

        mkdirSync(folder, { recursive: true });
        writeFileSync(
            file,
            `---\nname: MCP Prefix\nnoidFolder: ${work}\ntools: [read, codemode]\nmcp: ${JSON.stringify(initialGrants)}\n---\nFixture.\n`,
        );

        const { id } = await app.bots.create(
            owner(app),
            { name: "MCP Prefix", kind: "host", folder: work },
            file,
            { tools: ["read", "codemode"], mcp: initialGrants },
        );
        const page = await ownerPage(t, fixture, "bot-mcp-prefix-chromium");

        await page.navigate(`${fixture.url}/s/${Number(id)}`);
        await openBotSheetOnceListed(page, Number(id));
        await waitForSheet(page, ".bot-sheet");
        // Hub server `studio-mcphub` strips its own leading prefix (`studio-`) into clean virtual subgroups (e.g. `browser-tools`).
        const family =
            '[data-tool-family="mcp:studio-mcphub/browser-tools"] .bot-tool-family-toggle';
        const search = 'input[aria-label="Search tools"]';
        const tool =
            '[data-tool-grant="studio-mcphub:studio-browser-tools-browser_click"] [role="switch"]';

        assert.ok(await page.waitFor({ selector: family }));
        await page.evaluate(`document.querySelector(${JSON.stringify(family)}).click()`);
        assert.equal(
            await page.evaluate(`document.querySelectorAll('[data-tool-grant]').length`),
            "2",
        );
        // Collapse family accordion and search across all connected subgroups, including `single-tool` in `other`.
        await page.evaluate(`document.querySelector(${JSON.stringify(family)}).click()`);
        await page.type({ selector: search }, "single");
        assert.equal(
            await page.evaluate(`document.querySelectorAll('[data-tool-grant]').length`),
            "1",
        );
        assert.ok(
            await page.waitFor({ selector: '[data-tool-grant="studio-mcphub:single-tool"]' }),
        );

        await openAdvancedTools(page);
        await page.click({ label: "Pick all studio-browser-tools studio-mcphub" });
        assert.deepEqual((await grantText(page)).split("\n"), [
            ...initialGrants,
            "studio-mcphub:studio-browser-tools-browser_click",
            "studio-mcphub:studio-browser-tools-browser_type",
        ]);
        const hidden = '[data-key="studio-mcphub:studio-browser-tools-private"] .chip-note';

        assert.equal(
            await page.evaluate(`document.querySelector('${hidden}')?.textContent`),
            "hidden",
        );
        await page.click({ label: "Pick no studio-browser-tools studio-mcphub" });
        assert.equal(await grantText(page), initialGrants.join("\n"));
        await diagnoseMcpGrant(page, "studio_browser_tools_browser_click");
        assert.ok(await page.waitFor({ selector: `${tool}[aria-checked="false"]` }));
        assert.equal(
            await page.evaluate(`document.querySelector('${search}').value`),
            "studio-mcphub:studio-browser-tools-browser_click",
        );
        assert.ok(await page.waitFor({ selector: `${tool}:focus` }));
        await page.press("Space");
        assert.ok(await page.waitFor({ selector: `${tool}[aria-checked="true"]` }));
        await page.evaluate(`document.querySelector('.bot-sheet-footer button.primary').focus()`);
        await page.press("Enter");
        assert.ok(await page.waitFor({ text: "Saved." }));
        assert.deepEqual((await app.toolPolicies.view(owner(app), id)).mcp.grants, [
            "studio-mcphub:brain-vault-note_read",
            "studio-mcphub:studio-browser-tools-browser_click",
        ]);
    },
);

async function checkMcpExclusion(page: BrowserPage, webSearch: string, deny: string) {
    const wholeServer = { label: "All tools from studio-hub" };
    const granted = [...fileGrants, "studio-hub"];
    const familyToggle = '[data-tool-family="mcp:studio-hub"] .bot-tool-family-toggle';

    await page.click(wholeServer);
    assert.ok(await page.waitFor({ selector: familyToggle }));
    await page.evaluate(`(() => {
        const btn = document.querySelector(${JSON.stringify(familyToggle)});
        if (btn?.getAttribute("aria-expanded") === "false") btn.click();
    })()`);
    assert.ok(await page.waitFor({ selector: `${webSearch}[aria-checked="true"]:enabled` }));
    await page.click({ selector: webSearch });
    assert.equal(await grantText(page), [...granted, deny].join("\n"));
    assert.ok(await page.waitFor({ selector: `${webSearch}[aria-checked="false"]:enabled` }));
    await captureExcludedGrant(page);
    await page.click({ selector: webSearch });
    assert.equal(await grantText(page), granted.join("\n"));
    await page.click(wholeServer);
    assert.ok(await page.waitFor({ selector: `${webSearch}[aria-checked="true"]:enabled` }));
}
