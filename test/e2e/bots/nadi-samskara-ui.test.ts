// Real Chromium UI checks for pluggable Memory panels (Settings → Memory, ⋯ → Memory, exclusive swap, and 0/1/2+ states).
import { home, lastText, owner, root, say, scriptedModel, until } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

const fakeBinDir = mkdtempSync(join(tmpdir(), "nadi-samskara-ui-bin-"));
const originalPath = process.env.PATH ?? "";
const agentsDir = join(home, ".agents", "agents");

function installFakeUiSamskara(): void {
    const dbPath = join(fakeBinDir, "cards.json");
    const initialCards = [
        {
            id: "m-ui-global",
            kind: "trait",
            scope: "global",
            status: "active",
            always: true,
            date: "2026-11-30",
            rule: "Keep replies concise and testable.",
        },
        {
            id: "m-ui-prof",
            kind: "fact",
            scope: "profile",
            target: "general-purpose",
            status: "active",
            date: "2026-11-30",
            rule: "Upload browser files via /mnt/browser-transfer/incoming.",
        },
    ];

    writeFileSync(dbPath, JSON.stringify(initialCards), "utf8");
    const script = `#!/usr/bin/env node
const fs = require("node:fs");
const dbPath = ${JSON.stringify(dbPath)};
const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
if (cmd === "context" && argv.includes("--help")) {
    process.stdout.write("samsk context [--index | --full]\\n");
    process.exit(0);
}
const cards = JSON.parse(fs.readFileSync(dbPath, "utf8"));
if (cmd === "get") {
    const id = String(argv[1] || "").split("@")[0];
    const card = cards.find((c) => c.id === id);
    if (!card) { process.stderr.write("samsk: unknown id: " + id + "\\n"); process.exit(1); }
    process.stdout.write(JSON.stringify({ ...card, title: card.title ?? null, neighbours: [] }) + "\\n", () => process.exit(0));
    return;
}
if (cmd === "search") {
    const q = (flag("--query") || "").toLowerCase();
    const all = argv.includes("--all");
    const results = cards.filter((c) => (all || c.status === "active") && (q === "." || c.rule.toLowerCase().includes(q)));
    process.stdout.write(JSON.stringify({ total: results.length, omitted: 0, results }) + "\\n", () => process.exit(0));
    return;
}
if (cmd === "add") {
    const next = { id: "m-ui-added-" + cards.length, kind: flag("--kind") || "lesson", scope: flag("--scope") || "global", ...(flag("--profile") ? { target: flag("--profile") } : {}), status: "active", always: argv.includes("--always"), date: "2026-11-30", ...(flag("--title") ? { title: flag("--title") } : {}), source: flag("--source"), rule: flag("--rule") || "" };
    cards.push(next);
    fs.writeFileSync(dbPath, JSON.stringify(cards), "utf8");
    process.stdout.write(JSON.stringify({ created: true, duplicate: false, card: next }) + "\\n", () => process.exit(0));
    return;
}
if (cmd === "update") {
    const id = argv[1];
    const card = cards.find((c) => c.id === id);
    if (!card) { process.stderr.write("not found\\n"); process.exit(1); }
    if (flag("--rule") !== undefined) card.rule = flag("--rule");
    if (flag("--title") !== undefined) card.title = flag("--title");
    if (flag("--status") !== undefined) card.status = flag("--status");
    if (flag("--always") !== undefined) card.always = flag("--always") === "true";
    if (flag("--shareable") !== undefined) card.shareable = flag("--shareable") === "true";
    fs.writeFileSync(dbPath, JSON.stringify(cards), "utf8");
    process.stdout.write(JSON.stringify({ updated: true, card }) + "\\n", () => process.exit(0));
    return;
}
if (cmd === "delete") {
    const id = argv[1];
    const idx = cards.findIndex((c) => c.id === id);
    if (idx < 0) { process.stderr.write("not found\\n"); process.exit(1); }
    const [removed] = cards.splice(idx, 1);
    fs.writeFileSync(dbPath, JSON.stringify(cards), "utf8");
    process.stdout.write(JSON.stringify({ deleted: true, id: removed.id, scope: removed.scope }) + "\\n", () => process.exit(0));
    return;
}
const budget = Number(flag("--budget") || 8000);
const active = cards.filter((c) => c.status === "active");
const isIndex = argv.includes("--index");
const payload = isIndex
    ? { scopes: { global: "/tmp/g", profile: "general-purpose", project: null }, mode: "index", budget, tokens: 1850, included: active.length, omitted: 2, cards: active.map((c) => ({ id: c.id, kind: c.kind, scope: c.scope, ...(c.target ? { target: c.target } : {}), status: c.status, date: c.date, ...(c.always ? { always: true } : {}), title: c.title || c.rule, tokens: 12 })) }
    : { scopes: { global: "/tmp/g", profile: "general-purpose", project: null }, budget, tokens: 1850, included: active.length, omitted: 2, cards: active, text: "<memory>\\n" + active.map((c) => "- [" + (c.target ? c.scope + ":" + c.target : c.scope) + "] (" + c.kind + ") " + c.id + ": " + c.rule).join("\\n") + "\\n</memory>" };
process.stdout.write(JSON.stringify(payload) + "\\n", () => process.exit(0));
`;
    const binPath = join(fakeBinDir, "samsk");

    writeFileSync(binPath, script, "utf8");
    chmodSync(binPath, 0o755);
}

installFakeUiSamskara();
process.env.PATH = `${fakeBinDir}:${originalPath}`;
mkdirSync(agentsDir, { recursive: true });
writeFileSync(
    join(agentsDir, "general-purpose.md"),
    `---\nname: General Purpose\ndescription: General bot\ntools: [read]\n---\n\nHelp.\n`,
    "utf8",
);

const proposal = {
    kind: "fact",
    title: "Lab units",
    scope: "global",
    always: true,
    rule: "Measurements in <lab> use metric units.",
    source: "Lab notes",
};
const model = scriptedModel((ctx) => {
    const { role, text } = lastText(ctx);

    if (role === "user" && text.includes("lab units")) {
        return fauxAssistantMessage([fauxToolCall("samsk_add", proposal)], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText("UI reply ok")]);
});
const ui = uiFixture({ model, dataDir: join(root, "samskara-ui-data") });

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    ui.app.config.defaultModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    ui.app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    await ui.app.bots.syncAgentFiles();
    const gp = ui.app.bots.list().find(({ bot }) => bot.name === "General Purpose");

    if (gp !== undefined) {
        await ui.app.commands.configure(gp.conversationId, owner(ui.app), {
            model: { provider: "faux", modelId: "faux-1" },
            thinkingLevel: "off",
        });
    }
});

after(() => {
    process.env.PATH = originalPath;
    rmSync(fakeBinDir, { recursive: true, force: true });
});

async function openConversation(id: number): Promise<void> {
    const path = `/s/${id}`;

    // Closing Settings goes back in history a moment later, which can cancel or undo this navigation: go again.
    await until(async () => {
        if (
            await ui.inPage<boolean>(
                `location.pathname === ${JSON.stringify(path)} && Boolean(document.querySelector('[aria-label="Menu"]'))`,
            )
        ) {
            return true;
        }

        if ((await ui.inPage<string>("JSON.stringify(location.pathname)")) !== path) {
            await ui.page.navigate(`${ui.base}${path}`);
        }

        return false;
    }, "conversation menu visible");
}

async function openConversationMemory(): Promise<void> {
    await ui.inPage(`(() => {
        document.querySelector('[aria-label="Menu"]')?.click();
        return true;
    })()`);
    await until(
        async () =>
            await ui.inPage<boolean>(
                `Boolean([...document.querySelectorAll('.sheet button')].find((b) => b.textContent?.trim().startsWith('Memory')))`,
            ),
        "menu Memory item visible",
    );
    await ui.inPage(`(() => {
        const btn = [...document.querySelectorAll('.sheet button')].find((b) => b.textContent?.trim().startsWith('Memory'));
        btn?.click();
        return true;
    })()`);
}

async function openSettingsPage(pageId: string): Promise<void> {
    await ui.inPage(`(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true }));
        return true;
    })()`);
    await until(
        async () =>
            await ui.inPage<boolean>(`Boolean(document.querySelector('[data-page="${pageId}"]'))`),
        `settings page ${pageId} listed`,
    );
    await ui.inPage(`(() => {
        document.querySelector('[data-page="${pageId}"]')?.click();
        return true;
    })()`);
}

async function closeOverlays(): Promise<void> {
    await ui.inPage(`(() => {
        for (const label of ["Close", "Close Settings"]) {
            document.querySelector('[aria-label="' + label + '"]')?.click();
        }
        return true;
    })()`);
}

async function clickTab(selectorPrefix: string, label: string): Promise<void> {
    await ui.inPage(`(() => {
        const tab = [...document.querySelectorAll('${selectorPrefix} [role="tab"]')].find((el) => el.textContent?.includes(${JSON.stringify(label)}));
        tab?.click();
        return true;
    })()`);
}

async function submitBudget(value: string, cardLimit?: string): Promise<void> {
    await ui.inPage(`(() => {
        const setVal = (sel, val) => {
            const el = document.querySelector(sel);

            if (!el) {
                return;
            }

            el.focus();
            el.value = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
        };

        setVal('#samskara-budget-input', ${JSON.stringify(value)});
        ${cardLimit !== undefined ? `setVal('#samskara-card-limit-input', ${JSON.stringify(cardLimit)});` : ""}

        return true;
    })()`);
    await until(
        async () =>
            (await ui.inPage<string>(
                `JSON.stringify(document.querySelector('#samskara-budget-input')?.value ?? '')`,
            )) === value &&
            (cardLimit === undefined ||
                (await ui.inPage<string>(
                    `JSON.stringify(document.querySelector('#samskara-card-limit-input')?.value ?? '')`,
                )) === cardLimit),
        `budget input updated to ${value}`,
    );
    await ui.inPage(`(() => {
        document.querySelector('.samskara-budget-form button[type="submit"]')?.click();
        return true;
    })()`);
}

test(
    "Memory UI: native single-panel, exclusive swap to Samskara, and Settings Budget tab save",
    real,
    async () => {
        const gp = ui.app.bots.list().find(({ bot }) => bot.name === "General Purpose")!;

        await openConversation(Number(gp.conversationId));
        await openConversationMemory();
        await until(
            async () => await ui.inPage<boolean>(`document.body.innerText.includes('Everywhere')`),
            "native Memory sheet rendered",
        );
        assert.equal(
            await ui.inPage<number>(`document.querySelectorAll('.sheet [role="tab"]').length`),
            0,
        );
        await closeOverlays();

        await ui.app.setExtensionEnabled(owner(ui.app), "nadi-samskara.ts", true);
        await openConversation(Number(gp.conversationId));
        await openSettingsPage("memory");
        await until(
            async () =>
                await ui.inPage<boolean>(
                    `Boolean(document.querySelector('#samskara-settings-tab-budget'))`,
                ),
            "Samskara settings tabs rendered",
        );
        await clickTab(".samskara-panel", "Budget");
        await until(
            async () =>
                await ui.inPage<boolean>(
                    `Boolean(document.querySelector('#samskara-budget-input'))`,
                ),
            "Samskara budget tab opened",
        );

        await submitBudget("99999");
        await until(
            async () =>
                await ui.inPage<boolean>(
                    `Boolean(document.querySelector('.samskara-panel [role="alert"]'))`,
                ),
            "invalid budget alert shown",
        );
        await submitBudget("3000", "60");
        await until(
            async () =>
                await ui.inPage<boolean>(
                    `document.body.innerText.includes('Saved: 3000 tok') && document.body.innerText.includes('60 tok/card')`,
                ),
            "budget and card limit saved",
        );
        assert.equal(ui.app.config.samskaraBudgetTokens, 3000);
        assert.equal(ui.app.config.samskaraCardTokenLimit, 60);
        await closeOverlays();
    },
);

async function addAndDeleteCardInSettings(): Promise<void> {
    await openSettingsPage("memory");
    await until(
        async () =>
            await ui.inPage<boolean>(
                `Boolean(document.querySelector('.samskara-toolbar .button.primary'))`,
            ),
        "Settings Cards tab ready",
    );
    await ui.inPage(
        `(() => { document.querySelector('.samskara-toolbar .button.primary')?.click(); return true; })()`,
    );
    await until(
        async () =>
            await ui.inPage<boolean>(
                `Boolean(document.querySelector('.bot-subsheet #samskara-rule-input'))`,
            ),
        "new card SubSheet opened",
    );
    await until(
        async () =>
            await ui.inPage<boolean>(
                `Boolean(document.querySelector('.bot-subsheet #samskara-title-input'))`,
            ),
        "new card SubSheet Title field visible",
    );
    const longUiRule = `Added from stacked SubSheet test without manual title when rule exceeds eighty characters ${"x".repeat(20)}`;

    await ui.inPage(`(() => {
        const area = document.querySelector('.bot-subsheet #samskara-rule-input');
        area.value = ${JSON.stringify(longUiRule)};
        area.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
    })()`);
    await until(
        async () =>
            (await ui.inPage<string>(
                `JSON.stringify(document.querySelector('.bot-subsheet #samskara-rule-input')?.value ?? '')`,
            )) === longUiRule,
        "new card rule updated",
    );
    await ui.inPage(
        `(() => { document.querySelector('.bot-subsheet .sheet-actions .button.primary')?.click(); return true; })()`,
    );
    await until(
        async () =>
            await ui.inPage<boolean>(
                `document.querySelector('.samskara-manager')?.innerText.includes('Added from stacked SubSheet test') ?? false`,
            ),
        "added card listed in Cards tab",
    );
    await ui.inPage(`(() => {
        [...document.querySelectorAll('.samskara-row')].find((el) => el.textContent?.includes('Added from stacked SubSheet test'))?.click();
        return true;
    })()`);
    await until(
        async () =>
            await ui.inPage<boolean>(
                `Boolean(document.querySelector('.bot-subsheet .button.danger:not([disabled])'))`,
            ),
        "edit SubSheet hydrated for delete",
    );
    const hydratedTitle = await ui.inPage<string>(
        `JSON.stringify(document.querySelector('.bot-subsheet #samskara-title-input')?.value ?? '')`,
    );

    assert.ok(hydratedTitle.endsWith("…") && [...hydratedTitle].length <= 80);
    await ui.inPage(
        `(() => { document.querySelector('.bot-subsheet .button.danger')?.click(); return true; })()`,
    );
    await until(
        async () =>
            await ui.inPage<boolean>(
                `document.querySelector('.bot-subsheet .button.danger')?.textContent?.includes('Delete permanently') ?? false`,
            ),
        "delete confirmation armed on distinct target",
    );
    await ui.inPage(
        `(() => { document.querySelector('.bot-subsheet .button.danger')?.click(); return true; })()`,
    );
    await until(
        async () =>
            await ui.inPage<boolean>(
                `!document.querySelector('.bot-subsheet') && !(document.querySelector('.samskara-manager')?.innerText.includes('Added from stacked SubSheet test.') ?? false)`,
            ),
        "deleted card removed from list",
    );
    await closeOverlays();
}

test(
    "Memory UI: health meter, tappable Injected SubSheet unpin, and Cards add + confirm delete",
    real,
    async () => {
        const gp = ui.app.bots.list().find(({ bot }) => bot.name === "General Purpose")!;

        await ui.app.setExtensionEnabled(owner(ui.app), "nadi-samskara.ts", true);
        await openConversation(Number(gp.conversationId));
        await openConversationMemory();
        await until(
            async () =>
                await ui.inPage<boolean>(`document.body.innerText.includes('On · not loaded yet')`),
            "not loaded yet shown",
        );
        await closeOverlays();

        await say(ui.app, gp.conversationId, "Check my memory");
        await openConversationMemory();
        await until(
            async () =>
                await ui.inPage<boolean>(
                    `Boolean(document.querySelector('.samskara-health [role="progressbar"]'))`,
                ),
            "loaded health meter shown",
        );
        const snapshotText = await ui.inPage<string>(
            `JSON.stringify(document.querySelector('.samskara-panel')?.innerText ?? '')`,
        );

        assert.ok(snapshotText.includes("1850 / 3000 tok"));
        assert.ok(snapshotText.includes("Over · 2 omitted"));
        assert.ok(snapshotText.includes("/mnt/browser-transfer/incoming"));

        await ui.inPage(`(() => {
            [...document.querySelectorAll('.samskara-row')].find((el) => el.textContent?.includes('Keep replies concise'))?.click();
            return true;
        })()`);
        await until(
            async () =>
                await ui.inPage<boolean>(
                    `Boolean(document.querySelector('.bot-subsheet [role="switch"][aria-label="Pin always"]:not([disabled])'))`,
                ),
            "stacked edit SubSheet opened and hydrated",
        );
        await ui.inPage(`(() => {
            document.querySelector('.bot-subsheet [role="switch"][aria-label="Pin always"]')?.click();
            return true;
        })()`);
        await until(
            async () =>
                (await ui.inPage<string>(
                    `JSON.stringify(document.querySelector('.bot-subsheet [role="switch"][aria-label="Pin always"]')?.getAttribute('aria-checked') ?? '')`,
                )) === "false",
            "Pin always switch toggled off",
        );
        await ui.inPage(`(() => {
            document.querySelector('.bot-subsheet .sheet-actions .button.primary')?.click();
            return true;
        })()`);
        await until(
            async () => await ui.inPage<boolean>(`!document.querySelector('.bot-subsheet')`),
            "edit SubSheet closed after save",
        );
        await closeOverlays();
        await addAndDeleteCardInSettings();
    },
);

test(
    "Memory UI: 2+ panels render accessible Tabs and 0 panels stay reachable from both entry points",
    real,
    async () => {
        const gp = ui.app.bots.list().find(({ bot }) => bot.name === "General Purpose")!;
        const dropInDir = join(ui.app.dataDir, "extensions");

        mkdirSync(dropInDir, { recursive: true });
        writeFileSync(
            join(dropInDir, "extra-memory.js"),
            `export const pocketApi = 1;\nexport default function (pocket) {\n    pocket.memoryPanel({ id: "extra", label: "Extra memory", renderConversation: () => pocket.html\`<p class="extra-mem-body">Extra engine ready</p>\`, renderSettings: () => pocket.html\`<p class="extra-mem-settings">Extra settings</p>\` });\n}\n`,
            "utf8",
        );
        writeFileSync(
            join(dropInDir, "extra-memory.ts"),
            `/** Extra non-exclusive memory panel for tab check. */\nexport default function (_host, web) { web.client("extra-memory.js"); }\n`,
            "utf8",
        );

        await ui.app.setExtensionEnabled(owner(ui.app), "nadi-samskara.ts", true);
        await ui.app.setExtensionEnabled(owner(ui.app), "extra-memory.ts", true);
        await openConversation(Number(gp.conversationId));
        await openConversationMemory();

        await until(
            async () =>
                (await ui.inPage<number>(
                    `document.querySelectorAll('.memory-tabs-host > .tabs [role="tab"]').length`,
                )) === 2,
            "two memory engine tabs shown",
        );
        const tabControls = await ui.inPage<boolean>(
            `(() => { const tab = document.querySelector('.memory-tabs-host > .tabs [role="tab"][aria-selected="true"]'); const panel = document.querySelector('.memory-tabs-host > [role="tabpanel"]'); return Boolean(tab && panel && tab.getAttribute('aria-controls') === panel.id); })()`,
        );

        assert.equal(tabControls, true, "selected tab aria-controls matches rendered tabpanel id");
        await ui.inPage(`(() => {
        const tab = [...document.querySelectorAll('.memory-tabs-host > .tabs [role="tab"]')].find((el) => el.textContent?.includes('Extra memory'));
        tab?.click();
        return true;
    })()`);
        await until(
            async () =>
                await ui.inPage<boolean>(`Boolean(document.querySelector('.extra-mem-body'))`),
            "second memory tab rendered",
        );

        // Disable both memory extensions while the sheet is open: graceful 0-panel empty state.
        await ui.app.setExtensionEnabled(owner(ui.app), "extra-memory.ts", false);
        await ui.app.setExtensionEnabled(owner(ui.app), "nadi-samskara.ts", false);
        await until(
            async () =>
                await ui.inPage<boolean>(`Boolean(document.querySelector('.memory-empty'))`),
            "empty state shown when last panel disappears",
        );
        await closeOverlays();

        // With 0 active engines, both Settings → Memory and ⋯ → Memory remain reachable and show empty state.
        await openSettingsPage("memory");
        await until(
            async () =>
                await ui.inPage<boolean>(
                    `Boolean(document.querySelector('.settings-page .memory-empty'))`,
                ),
            "settings memory empty state reachable when 0 engines active",
        );
        await closeOverlays();
    },
);

test(
    "Global + Always: mobile owner sees the complete proposal before Decline or one-tap save",
    real,
    async () => {
        const me = owner(ui.app);

        await ui.app.setExtensionEnabled(me, "nadi-samskara.ts", true);
        const { id } = await ui.app.bots.create(
            me,
            { name: "Lab assistant", kind: "computer" },
            undefined,
            { tools: ["read"], toolGroups: ["samskara"] },
        );

        await ui.app.commands.configure(id, me, { model: { provider: "faux", modelId: "faux-1" } });
        await ui.page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
        await openConversation(id);
        const cards = () => readFileSync(join(fakeBinDir, "cards.json"), "utf8");
        const before = cards();

        for (const selector of [".deny", "[type=submit]"]) {
            const run = say(ui.app, id, "All our projects use the same lab units.");
            const reason = "document.querySelector('form.ask .approval-reason')";

            await until(
                () => ui.inPage<boolean>(`Boolean(${reason}?.getClientRects().length)`),
                "inline save proposal",
            );
            const text = await ui.inPage<string>(`JSON.stringify(${reason}.innerText)`);
            const { kind, title, rule, source } = proposal;

            for (const value of ["Global", "Always", "Create", kind, title, rule, source]) {
                assert.ok(text.includes(value), text);
            }

            assert.equal(
                await ui.inPage<boolean>("document.documentElement.scrollWidth <= 390"),
                true,
            );
            assert.equal(cards(), before);
            await ui.page.click({ selector: `form.ask button${selector}` });
            await run;
        }

        assert.partialDeepStrictEqual(JSON.parse(cards()).at(-1), proposal);
    },
);

test(
    "Samskara opt-out: mobile launch, header and dual readout, and Edit bot Save",
    real,
    async () => {
        const gp = ui.app.bots.list().find(({ bot }) => bot.name === "General Purpose")!;

        const tap = async (selector: string) => {
            const query = `document.querySelector(${JSON.stringify(selector)})`;

            await until(() => ui.inPage<boolean>(`Boolean(${query})`), selector);
            await ui.inPage(`(() => { ${query}.click(); return true; })()`);
        };

        const shown = (selector: string, text: string) =>
            until(
                () =>
                    ui.inPage<boolean>(
                        `document.querySelector(${JSON.stringify(selector)})?.innerText.includes(${JSON.stringify(text)}) ?? false`,
                    ),
                text,
            );

        await ui.app.setExtensionEnabled(owner(ui.app), "nadi-samskara.ts", true);
        await ui.page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
        await ui.page.navigate(`${ui.base}/s/draft/${gp.conversationId}`);
        await tap('[aria-label="General Purpose sessions"]');
        const startWithout = `[...document.querySelectorAll('.profile-sessions-sheet button')]
            .find((button) => button.textContent.trim() === 'Start without Samskara')`;

        await until(() => ui.inPage<boolean>(`Boolean(${startWithout})`), "Start without Samskara");
        await ui.inPage(`(() => { ${startWithout}.click(); return true; })()`);
        await shown('[data-part="topbar-sub"]', "Samskara off");
        assert.equal(await ui.inPage<boolean>("document.documentElement.scrollWidth <= 390"), true);
        await openConversationMemory();
        await shown(".samskara-panel", "Automatic context: Off for this chat (no Samskara)");
        await shown(".samskara-panel", "Samskara tools: No Samskara tools");
        await closeOverlays();
        await openSettingsPage("memory");
        await tap("#samskara-settings-tab-snapshot");
        await shown(".samskara-panel", "Automatic context: Off for this chat (no Samskara)");
        await closeOverlays();

        await openConversation(Number(gp.conversationId));
        await tap('[aria-label="Edit General Purpose"]');
        await shown(".bot-sheet", "Automatic context:");
        await tap(
            '.bot-sheet [role="switch"][aria-label="Include Samskara automatically"]:enabled',
        );
        await tap('[data-part="bot-tools-advanced"]');
        await tap('.bot-sheet [role="switch"][aria-label="Default working tools"]:enabled');
        await tap(".bot-sheet .sheet-actions .primary:not(:disabled)");
        await until(
            () => ui.app.sessionMeta(gp.conversationId)?.bot?.memoryInjection === false,
            "bot preference saved",
        );
        await until(
            () => ui.inPage<boolean>(`!document.querySelector('.bot-sheet')`),
            "Edit bot closed",
        );
        await tap('[aria-label="Edit General Purpose"]');
        await shown(".bot-sheet", "Automatic context: Off for this profile");
        await shown(".bot-sheet", "Samskara tools: No Samskara tools");
    },
);
