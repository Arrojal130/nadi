import { context, home, owner, until, work, type App } from "../../helpers.ts";
import { openBotSheetOnceListed, real, uiFixture, type Ui } from "../../ui.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BotPoliciesDoc, McpCatalogDoc, McpServersDoc } from "../../../src/server/storage/docs.ts";

type Id = Awaited<ReturnType<App["bots"]["create"]>>["id"];
const ui = uiFixture({ open: { mainBot: true } });
const save = ".bot-sheet-footer button.primary";
const edit = (name: string) => `[data-tool-grant="${name}"] [role="switch"]`;

function seedTemplates() {
    mkdirSync(join(home, ".agents", "nadi"), { recursive: true });
    writeFileSync(
        join(home, ".agents", "nadi", "tool-templates.yaml"),
        `templates:
    full: {label: Full, allTools: true, mcp: [], system: {mail: false, chatSearch: false, botSettings: false, sessionTools: false, desktop: false}}
    dev: {label: Dev, toolGroups: [core-coding], tools: [], mcp: [], system: {mail: false, chatSearch: false, botSettings: false, sessionTools: false, desktop: false}}
    lite: {label: Lite, tools: [read], mcp: [], system: {mail: false, chatSearch: false, botSettings: false, sessionTools: false, desktop: false}}
`,
    );
}

/** Live followers can no longer be created; seed one the way an older Nadi stored it. */
async function legacyFollow(id: Id, template: string) {
    const { bot } = ui.app.bots.list().find(({ conversationId }) => conversationId === id)!;

    await ui.app.harness.commit(async (tx) => {
        const { bots } = await tx.doc(BotPoliciesDoc);

        bots[bot.id] = { ...bots[bot.id], template, templateMode: "follow" };
    }, context);
    await ui.app.toolPolicies.syncTemplates();
}

async function detach(id: Id) {
    const policy = ui.app.toolPolicies;
    const me = owner(ui.app);
    const preview = await policy.previewBinding(me, id, { action: "detach" });

    await policy.saveBinding(me, id, { action: "detach", revision: preview.revision });
}

async function openTools({ page, base }: Ui, id: Id) {
    await page.navigate(`${base}/s/${id}`);
    await openBotSheetOnceListed(page, Number(id));
    await expandFamily(page, "local:code-read");
    assert.ok(await page.waitFor({ selector: edit("read") }));
}

async function expandFamily(page: typeof ui.page, familyId: string) {
    const toggle = `[data-tool-family="${familyId}"] .bot-tool-family-toggle`;

    assert.ok(await page.waitFor({ selector: toggle }));
    await page.evaluate(`(() => {
        const btn = document.querySelector(${JSON.stringify(toggle)});
        if (btn && btn.getAttribute("aria-expanded") !== "true") btn.click();
    })()`);
}

async function noGrantWrite(id: Id, saveRole: boolean) {
    const { app, page } = ui;
    const before = await app.toolPolicies.view(owner(app), id);

    await page.evaluate(`
        const fetchApi = window.fetch;
        window.toolWrites = [];
        window.fetch = (url, init) => {
            if (init?.method === 'POST' && /\\/tools(?:$|\\/template$)/.test(String(url))) {
                window.toolWrites.push(String(url));
            }
            return fetchApi(url, init);
        };
    `);
    await openBotSheetOnceListed(page, Number(id));
    await expandFamily(page, "local:code-read");
    assert.ok(await page.waitFor({ selector: edit("read") }));
    assert.ok(await page.waitFor({ selector: `${save}:disabled` }));
    await page.evaluate(`document.querySelector('${save}').click()`);

    if (saveRole) {
        await page.type({ label: "Role" }, "Test role, not a tool edit");
        await page.click({ selector: save });
        await waitClosed();
    }

    assert.equal(await page.evaluate("window.toolWrites.length"), "0");
    const after = await app.toolPolicies.view(owner(app), id);

    assert.deepEqual(after.profileDefaults, before.profileDefaults);
    assert.deepEqual(after.tools, before.tools);
    assert.deepEqual(after.mcp.grants, before.mcp.grants);
}

async function waitClosed() {
    await until(
        async () => !(await ui.inPage<boolean>("Boolean(document.querySelector('.bot-sheet'))")),
        "bot sheet closed after Save",
    );
}

async function snapshots(surface: string, anchor: string, scope: string) {
    if (process.env.NADI_TOOL_SCREENSHOTS !== "1") {
        return;
    }

    mkdirSync("result-quality", { recursive: true });

    for (const [view, width, height, mobile] of [
        ["phone", 390, 844, true],
        ["desktop", 1280, 800, false],
    ] as const) {
        await ui.page.setViewport({ width, height, mobile, scale: 1 });

        for (const theme of ["noid", "noid-light"]) {
            await ui.page.evaluate(
                `(await import('/appearance/theme.js')).setPrefs({ theme: '${theme}' })`,
            );
            assert.ok(await ui.page.waitFor({ selector: `html[data-colors="${theme}"]` }));
            await ui.page.evaluate(
                `document.querySelector(${JSON.stringify(anchor)}).scrollIntoView({ block: 'center' })`,
            );
            await ui.page.evaluate(`
                await document.fonts.ready;
                await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                await Promise.all(document.getAnimations().filter((animation) =>
                    animation.effect.getComputedTiming().endTime !== Infinity,
                ).map((animation) => animation.finished.catch(() => {})));
            `);
            const widthCheck = await ui.inPage<{
                content: number;
                container: number;
                fits: boolean;
            }>(
                `(() => {
                    const el = document.querySelector(${JSON.stringify(scope)});
                    const { left, right } = el.getBoundingClientRect();
                    const fits = left >= 0 && right <= window.innerWidth;
                    return { content: el.scrollWidth, container: el.clientWidth, fits };
                })()`,
            );
            const shot = await ui.page.screenshot();

            writeFileSync(
                `result-quality/core-recall-${surface}-${view}-${theme}.jpg`,
                Buffer.from(shot.data, "base64"),
            );
            assert.ok(
                widthCheck.fits && widthCheck.content <= widthCheck.container,
                `${surface}/${view}/${theme}: ${JSON.stringify(widthCheck)}`,
            );
        }
    }
}

async function openTemplateCapabilities() {
    await until(
        () =>
            ui.inPage<boolean>(`(() => {
            const header = [...document.querySelectorAll('.tg-editor-wrap .tg-editor-section-head')]
                .find((el) => el.textContent.includes('Capabilities'));
            if (!header || !header.getClientRects().length) return false;
            header.click();
            return true;
        })()`),
        "template Capabilities header opens",
    );
}

test("Tools opens and Save cannot change grants for any saved bot kind", real, async (t) => {
    await ui.ready;
    seedTemplates();
    const { app, page } = ui;
    const me = owner(app);
    const path = join(home, ".agents", "agents", "tool-sheet.md");
    const source = `---\nname: File Bot\nnoidFolder: ${work}\ntools: [read]\n---\nFile bot.\n`;

    mkdirSync(join(home, ".agents", "agents"), { recursive: true });
    writeFileSync(path, source);
    const { id: file } = await app.bots.create(
        me,
        { name: "File Bot", kind: "host", folder: work },
        path,
        { tools: ["read"] },
    );
    const { id: custom } = await app.bots.create(me, { name: "Custom Bot" });
    const { id: follower } = await app.bots.create(me, { name: "Follower" });
    const { id: detached } = await app.bots.create(me, { name: "Detached" });
    const om = app.sessionTools.mainBotSession()!;

    await legacyFollow(follower, "full");
    await legacyFollow(detached, "lite");
    await detach(detached);

    for (const [kind, id] of Object.entries({ file, om, follower, detached, custom })) {
        await t.test(kind, async () => {
            await page.navigate(`${ui.base}/s/${id}`);
            await noGrantWrite(id, kind === "custom");
        });
    }

    assert.equal(readFileSync(path, "utf8"), source);
    await openTools(ui, detached);
    await expandFamily(page, "local:core-coding");
    await page.select({ selector: 'select[aria-label="Apply template"]' }, "dev");
    assert.ok(await page.waitFor({ selector: `${edit("bash")}[aria-checked="true"]` }));
    await page.click({ label: "Undo" });
    assert.ok(await page.waitFor({ selector: `${edit("bash")}[aria-checked="false"]` }));
    await page.select({ selector: 'select[aria-label="Apply template"]' }, "dev");
    await page.click({ selector: save });
    await waitClosed();
    assert.equal((await app.toolPolicies.allows(detached, context))("bash"), true);
    assert.equal((await app.toolPolicies.view(me, detached)).profileDefaults.template?.id, "lite");

    await openTools(ui, follower);
    assert.ok(await page.waitFor({ selector: '[data-part="legacy-follow"]' }));
    await expandFamily(page, "local:code-read");
    assert.ok(await page.waitFor({ selector: `${edit("read")}:disabled` }));
    assert.doesNotMatch(
        await page.evaluate(`document.querySelector('[data-part="bot-capabilities"]').innerText`),
        /Chat search/i,
    );
    await snapshots("bot", '[data-part="bot-capabilities"]', ".bot-sheet-scroll");
    const before = await app.toolPolicies.allows(follower, context);

    await page.click({ selector: '[data-action="detach"]' });
    await page.click({ selector: '[data-action="confirm-detach"]' });
    assert.ok(await page.waitFor({ selector: `${edit("read")}:enabled` }));
    const after = await app.toolPolicies.allows(follower, context);

    for (const name of ["read", "write", "bash", "antigravity"]) {
        assert.equal(after(name), before(name), name);
    }

    assert.equal(
        (await app.toolPolicies.view(me, follower)).profileDefaults.template?.mode,
        undefined,
    );
    await page.press("Escape");
    await page.evaluate(
        `(await import('/sessions/stream/store.js')).openSettings('ext:nadi-tools-ui:tools', 'templates')`,
    );
    const editTemplate = '[data-template-id="dev"] .tg-card-head button';

    assert.ok(await page.waitFor({ selector: editTemplate }));
    await page.evaluate(`document.querySelector(${JSON.stringify(editTemplate)}).click()`);
    await openTemplateCapabilities();
    const setting = '.tg-editor-wrap [role="switch"][aria-label="Change own settings"]';

    assert.ok(await page.waitFor({ selector: setting }));
    assert.doesNotMatch(
        await page.evaluate(`document.querySelector('.tg-editor-wrap').innerText`),
        /Chat search/i,
    );
    // The full wrapper includes the sticky footer's intentional -16px mobile margin.
    await snapshots("template", setting, ".tg-editor-sections");
});

/** A bot that took Dev once: its own core-coding group, nothing followed. */
async function devBot(name: string) {
    await ui.ready;
    seedTemplates();
    const { id } = await ui.app.bots.create(owner(ui.app), { name });

    await ui.app.toolPolicies.save(owner(ui.app), id, {
        replaceLocal: true,
        tools: [],
        toolGroups: ["core-coding"],
    });

    return id;
}

const defaultsOf = async (id: Id) =>
    (await ui.app.toolPolicies.view(owner(ui.app), id)).profileDefaults;

async function saveTools() {
    await ui.page.click({ selector: save });
    await waitClosed();
}

test(
    "failed tool group load disables group-dependent writes and can be retried",
    real,
    async () => {
        const id = await devBot("Groups bot");
        const { app, page } = ui;
        const before = await defaultsOf(id);

        await page.navigate(`${ui.base}/s/${id}`);
        await page.evaluate(`
        const fetchApi = window.fetch;
        window.failGroups = true;
        window.toolWrites = 0;
        window.fetch = (url, init) => {
            if (window.failGroups && String(url).endsWith('/api/tool-groups'))
                return Promise.resolve(new Response('{}', { status: 503 }));
            if (init?.method === 'POST' && /\\/tools(?:$|\\/template$)/.test(String(url)))
                window.toolWrites++;
            return fetchApi(url, init);
        };
    `);
        await openBotSheetOnceListed(page, Number(id));
        await expandFamily(page, "other:local");
        assert.ok(await page.waitFor({ selector: edit("bash") }));
        await page.evaluate(`document.querySelector('${edit("bash")}').click()`);
        await page.type({ label: "Role" }, "Role edited while groups are unavailable");
        await saveTools();
        assert.deepEqual(await defaultsOf(id), before);
        assert.equal(await page.evaluate("window.toolWrites"), "0");
        await openBotSheetOnceListed(page, Number(id));
        await expandFamily(page, "other:local");
        assert.ok(await page.waitFor({ selector: `${edit("bash")}:disabled` }));
        await page.evaluate(`
        window.failGroups = false;
        document.querySelector('[data-part="retry-tool-groups"]').click();
    `);
        await expandFamily(page, "local:core-coding");
        assert.ok(await page.waitFor({ selector: `${edit("bash")}:enabled` }));
        assert.equal((await app.toolPolicies.allows(id, context))("bash"), true);
    },
);

test(
    "family toggle switches toggle all unlocked local and MCP tools in one click and update exceptions",
    real,
    async (t) => {
        const id = await devBot("Family switch bot");
        const { app, page } = ui;
        const me = owner(app);

        await app.setExtensionEnabled(me, "nadi-mcp.ts", true);
        await app.harness.commit(async (tx) => {
            const settings = await tx.doc(McpServersDoc);
            const catalog = await tx.doc(McpCatalogDoc);

            settings.generation = 1;
            settings.servers = [
                {
                    name: "fixture",
                    enabled: true,
                    url: "http://127.0.0.1:1/mcp",
                    timeout: 1,
                    generation: 1,
                    exposure: "direct",
                },
            ];
            catalog.entries = [
                {
                    generation: 1,
                    discovery: { state: "discovered", checkedAt: 0 },
                    tools: ["listed", "other"].map((name) => ({
                        name,
                        description: "Fixture",
                        inputSchema: { type: "object", properties: {} },
                        digest: name,
                    })),
                },
            ];
        }, context);
        await app.mcp.syncExtensions();
        t.after(async () => {
            await app.harness.commit(async (tx) => {
                (await tx.doc(McpServersDoc)).servers = [];
                (await tx.doc(McpCatalogDoc)).entries = [];
            }, context);
            await app.mcp.syncExtensions();
        });

        await openTools(ui, id);
        const coreSwitch = '[data-tool-family="local:core-coding"] [role="switch"]';
        const mcpSwitch = '[data-tool-family="mcp:fixture"] [role="switch"]';

        assert.ok(await page.waitFor({ selector: `${coreSwitch}[aria-checked="true"]` }));
        // Server-first: unconnected MCP server stays hidden until connected via the Connected MCP servers card.
        assert.equal(
            await page.evaluate(`document.querySelector('${mcpSwitch}') === null`),
            "true",
        );
        await page.click({ selector: '[data-part="connected-mcp-servers"] .text-action' });
        await page.click({ selector: 'button.chip.pick[data-key="mcp-connect:fixture"]' });
        assert.ok(await page.waitFor({ selector: `${mcpSwitch}[aria-checked="false"]` }));

        // Partial local family -> clicking turns all unlocked tools ON; all on -> turns all OFF.
        await expandFamily(page, "local:core-coding");
        await page.click({ selector: edit("bash") });
        assert.ok(await page.waitFor({ selector: `${coreSwitch}[aria-checked="false"]` }));
        await page.click({ selector: coreSwitch });
        assert.ok(await page.waitFor({ selector: `${coreSwitch}[aria-checked="true"]` }));
        assert.equal(
            await page.evaluate(
                `document.querySelector('[data-part="exceptions"] .mono').textContent`,
            ),
            "+0 −0",
        );

        await page.click({ selector: coreSwitch });
        assert.ok(await page.waitFor({ selector: `${coreSwitch}[aria-checked="false"]` }));
        assert.equal(
            await page.evaluate(
                `document.querySelector('[data-part="exceptions"] .mono').textContent`,
            ),
            "+0 −3",
        );

        // MCP family switch turns both fixture tools ON in one click.
        await page.click({ selector: mcpSwitch });
        assert.ok(await page.waitFor({ selector: `${mcpSwitch}[aria-checked="true"]` }));
        assert.equal(
            await page.evaluate(
                `document.querySelector('[data-part="exceptions"] .mono').textContent`,
            ),
            "+2 −3",
        );

        await saveTools();
        const defaults = await defaultsOf(id);

        assert.deepEqual(defaults.excludeTools?.slice().sort(), ["bash", "edit", "write"]);
        assert.deepEqual(defaults.mcpGrants?.slice().sort(), ["fixture:listed", "fixture:other"]);
    },
);
