import { home, root, scriptedModel } from "../../helpers.ts";
import { real, uiFixture } from "../../ui.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, test } from "node:test";
import type {
    ClassifyRequest,
    ClassifyResult,
} from "../../../src/server/nadi/function-models/classify.ts";

// Settings → Organize skills v3 on a git root (`~/.agents/skills`) and a non-git root (Pi's agent folder):
// alpha sure (tools), beta unsure (tools 0.45 or software-development), tools/gamma kept, tools/git/rebase flagged up.
const ui = uiFixture({ model: scriptedModel() });
const gitRoot = join(home, ".agents", "skills");

function skill(dir: string, name: string): void {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(
        join(dir, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${name} work.\n---\n`,
    );
}

const git = (...args: string[]) =>
    execFileSync("git", ["-C", gitRoot, ...args], { encoding: "utf8" }).trim();

function answer(request: ClassifyRequest): ClassifyResult {
    const skills = Object.keys((request.state as { skills: object }).skills);
    const answers = Object.fromEntries(
        skills.flatMap((id, index) => [
            [
                `s${index}`,
                {
                    type: "choice",
                    choice: "tools",
                    probabilities:
                        id === "beta"
                            ? { tools: 0.45, "software-development": 0.4 }
                            : id === "tools/git/rebase"
                              ? { tools: 0.9, devops: 0.1 }
                              : { tools: 0.9, web: 0.1 },
                    confidence: 0.9,
                },
            ],
            [`r${index}`, { type: "bool", probability: 0.1 }],
        ]),
    );

    return { status: "answered", model: "m", answers, refused: [] } as ClassifyResult;
}

before(async () => {
    await ui.ready;

    if (real.skip) {
        return;
    }

    for (const name of ["alpha", "beta", "tools/gamma", "tools/git/rebase"]) {
        skill(gitRoot, name);
    }

    git("init", "-q");
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.com");
    git("config", "commit.gpgsign", "false");
    git("add", "-A");
    git("commit", "-qm", "init");
    skill(join(root, "agent", "skills"), "delta");
    ui.app.classifier.classify = async (request) => answer(request);
    await ui.page.setViewport({ width: 390, height: 844, scale: 1, mobile: true });
});

const click = (selector: string) =>
    ui.page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
const button = (text: string) =>
    `[...document.querySelectorAll(".so-page button, .bot-subsheet button")].find((each) => each.textContent.trim() === ${JSON.stringify(text)})`;
const press = (text: string) => ui.page.evaluate(`${button(text)}.click()`);
const has = async (text: string) => (await ui.page.evaluate(`Boolean(${button(text)})`)) === "true";

test(
    "Organize skills v3: preview-only off git, flagged up-row, stale preview drop, single Apply, Undo, recovery",
    real,
    async () => {
        const { page } = ui;

        // 1. Non-git root: head uses (i), no Apply button in Preview, shows reason in place of Apply.
        await page.evaluate(
            `(await import("/sessions/stream/store.js")).openSettings("ext:nadi-skill-organize:skills")`,
        );
        assert.ok(await page.waitFor({ selector: "#settings-tab-tab-organize" }));
        await click("#settings-tab-tab-organize");
        assert.ok(await page.waitFor({ text: "Preview only: not a git repository" }));
        assert.equal(
            await page.evaluate(`Boolean(document.querySelector(".settings-page-head p"))`),
            "false",
            "Organize head uses (i) instead of a prose sentence",
        );
        assert.ok(await page.waitFor({ selector: ".so-footer .primary:not([disabled])" }));
        await press("Classify 1 skill");
        assert.ok(await page.waitFor({ selector: ".so-tree-group" }));
        await press("Preview");
        assert.ok(await page.waitFor({ selector: ".so-summary" }));
        assert.equal(await has("Done"), true);
        assert.equal(
            await page.evaluate(
                `[...document.querySelectorAll(".so-footer button")].some((each) => each.textContent.includes("Apply"))`,
            ),
            "false",
            "a root outside git has no Apply button",
        );

        // 2. Git root: compact category tree on Launch, Classify shows beta + up-flagged tools/git/rebase.
        await press("Done");
        assert.ok(await page.waitFor({ selector: ".so-page select" }));
        await page.evaluate(`
            const select = document.querySelector(".so-page select");
            select.value = [...select.options].find((each) => each.text.startsWith("~/.agents/skills")).value;
            select.dispatchEvent(new Event("change", { bubbles: true }));
        `);
        assert.ok(await page.waitFor({ text: "tools/" }));
        assert.ok(await page.waitFor({ selector: ".so-footer .primary:not([disabled])" }));
        await press("Classify 4 skills");
        assert.ok(await page.waitFor({ text: "Close call · tools or software-development" }));

        // Up-flagged row sits in Needs a look, offers ONLY up target (tools), never runnerUp (devops).
        assert.ok(await page.waitFor({ selector: '[data-skill="tools/git/rebase"].so-row-up' }));
        await checkUpChoice();

        // 3. Stale/late preview dropped when draft changes mid-flight.
        await page.evaluate(`
            const original = window.fetch;
            window.__origOrgFetch = original;
            window.held = Promise.withResolvers();
            window.applies = 0;
            window.fetch = async (url, init) => {
                if (String(url).endsWith("/apply")) window.applies += 1;
                const response = await original(url, init);
                if (String(url).endsWith("/preview")) await window.held.promise;
                return response;
            };
        `);
        await press("Preview");
        assert.ok(await page.waitFor({ text: "Previewing…" }));
        await click('[aria-label="Move beta to software-development"]');
        await page.evaluate(`window.held.resolve()`);
        assert.ok(await page.waitFor({ selector: ".so-footer .primary:not([disabled])" }));
        assert.equal(await page.evaluate(`document.querySelector(".so-summary") === null`), "true");

        // 4. Move beta through RowPicker, Preview, double-tap Apply: sends once, keeps up-row in place.
        await click('[aria-label="More options for beta"]');
        assert.ok(await page.waitFor({ selector: '[aria-label="Filter categories"]' }));
        await page.evaluate(
            `[...document.querySelectorAll(".bot-subsheet .list-item")].find((each) => each.querySelector(".mono")?.textContent === "tools").click()`,
        );
        assert.ok(await page.waitFor({ text: "→ tools" }));
        await press("Preview");
        assert.ok(await page.waitFor({ text: "Apply 2 changes" }));
        await page.evaluate(
            `const apply = ${button("Apply 2 changes")}; apply.click(); apply.click();`,
        );
        assert.ok(await page.waitFor({ text: "Start new sessions." }));
        assert.equal(await page.evaluate(`window.applies`), "1");
        assert.equal(git("rev-list", "--count", "HEAD"), "2");
        assert.deepEqual(git("ls-files").split("\n").sort(), [
            "tools/alpha/SKILL.md",
            "tools/beta/SKILL.md",
            "tools/gamma/SKILL.md",
            "tools/git/rebase/SKILL.md",
        ]);

        // 5. Undo restores the repo cleanly.
        await press("Undo");
        assert.ok(await page.waitFor({ text: "Undone: committed" }));
        assert.deepEqual(git("ls-files").split("\n").sort(), [
            "alpha/SKILL.md",
            "beta/SKILL.md",
            "tools/gamma/SKILL.md",
            "tools/git/rebase/SKILL.md",
        ]);

        // 6. Unresolved apply record displays its recovery text on Launch.
        await page.evaluate(`
            window.fetch = async (url, init) => {
                if (String(url).endsWith("/roots")) {
                    const res = await window.__origOrgFetch(url, init);
                    const data = await res.json();
                    data.lastApply = { kind: "apply", status: "unresolved", recovery: "git reset -q abc123 -- path" };
                    return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
                }
                return window.__origOrgFetch(url, init);
            };
        `);
        await press("Organize another");
        assert.ok(await page.waitFor({ text: "git reset -q abc123 -- path" }));
        await page.evaluate(`window.fetch = window.__origOrgFetch; delete window.__origOrgFetch;`);
    },
);

async function checkUpChoice() {
    const { page } = ui;
    const up = '[aria-label="Move tools/git/rebase up to tools"]';
    const text = () => page.evaluate(`document.querySelector('${up}').textContent.trim()`);

    assert.equal(await text(), "Up → tools");
    assert.equal(
        await page.evaluate(
            `document.querySelector('[data-skill="tools/git/rebase"]').textContent.includes("devops")`,
        ),
        "false",
        "up row never offers runnerUp",
    );
    await click(up);
    assert.ok(await page.waitFor({ selector: `${up}[aria-pressed="true"]` }));
    assert.equal(await text(), "Up → tools", "picking Up keeps the resting label");
    await click('[aria-label="Keep tools/git/rebase"]');
}
