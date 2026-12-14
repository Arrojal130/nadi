import { cleanUp, home, openApp, owner, scriptedModel, work, type App } from "../../helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type {
    ClassifyRequest,
    ClassifyResult,
} from "../../../src/server/nadi/function-models/classify.ts";
import {
    recommend,
    type RecommendAllResult,
    type RecommendResult,
} from "../../../src/server/nadi/bots/recommend.ts";
import { stateFile, writeOrganizeState } from "../../../src/server/nadi/skills/skill-categories.ts";

// Recommend's server at the route seam (`app.classifier`), and the client's fills on plain drafts.
// A web module, loaded as the browser loads it; its path as a value keeps the type checker from looking for types.
const FILL: string = "../../../web/bots/settings/recommend-fill.js";

type FillFn = (...args: unknown[]) => any;
const {
    applyMcpRemovals,
    applySkillRemovals,
    applyToolRemovals,
    fillMcp,
    fillSkills,
    fillTools,
    removableMcp,
    removableSkills,
    removableTools,
} = (await import(FILL)) as Record<
    | "applyMcpRemovals"
    | "applySkillRemovals"
    | "applyToolRemovals"
    | "fillMcp"
    | "fillSkills"
    | "fillTools"
    | "removableMcp"
    | "removableSkills"
    | "removableTools",
    FillFn
>;
const MODEL = "fake/classifier";
let app: App;
let id: Parameters<typeof recommend>[2];
let calls: ClassifyRequest[] = [];
let reply: (request: ClassifyRequest) => ClassifyResult;

/** Every question answered yes at p = 1.0: the worst case for the never-list. */
function allYes(request: ClassifyRequest): ClassifyResult {
    const answers = Object.fromEntries(
        Object.keys(request.questions).map((key) => [key, { type: "bool", probability: 1 }]),
    );

    return { status: "answered", model: MODEL, answers, refused: [] } as ClassifyResult;
}

type Answered = Extract<RecommendResult, { status: "answered" }>;
const ask = (body: Record<string, unknown>) =>
    recommend(app, owner(app), id, { mode: "add", model: MODEL, ...body });
const without = (list: string[], other: string[]) =>
    list.filter((name) => !other.includes(name)).sort();

before(async () => {
    for (let index = 0; index < 51; index++) {
        const dir = join(home, ".agents", "skills", `rec-skill-${index}`);

        mkdirSync(dir, { recursive: true });
        writeFileSync(
            join(dir, "SKILL.md"),
            `---\nname: rec-skill-${index}\ndescription: d\n---\n`,
        );
    }

    const folder = join(home, ".agents", "agents");
    const file = join(folder, "rec-bot.md");

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        file,
        `---\nname: Rec Bot\ndescription: Writes reports\nnoidFolder: ${work}\ntools: [read]\n---\nWhole instructions.\n`,
    );
    app = await openApp(scriptedModel());
    app.config.editToolGroup("rec-mixed", {
        definition: {
            label: "Mixed",
            tools: ["read", "write", "image", "classify", "chat_search"],
        },
        create: true,
    });
    app.config.setFunctionModel("classifyModel", MODEL);
    app.config.setFunctionModel("imageModel", "fixture/gpt-image-2");

    app.classifier.classify = async (request) => {
        calls.push(request);

        return reply(request);
    };

    id = (
        await app.bots.create(owner(app), { name: "Rec Bot", kind: "host", folder: work }, file, {
            tools: ["read"],
        })
    ).id;
});
after(async () => {
    await app?.close();
    cleanUp();
});

test("with every score at 1.0, Tools names only eligible members: no explicit-only or system tool", async () => {
    calls = [];
    reply = allYes;
    const result = (await ask({ tab: "tools" })) as Answered;

    assert.equal(result.status, "answered");
    assert.ok(result.picks.includes("write"), "a member of a picked row is named");
    assert.ok(!result.picks.some((name) => ["image", "classify", "chat_search"].includes(name)));
    assert.ok(!result.assessed.some((name) => ["image", "classify", "chat_search"].includes(name)));
    assert.equal("toolGroups" in result, false);

    // §5.7: only the allow-listed fields reach the provider.
    for (const { state, purpose } of calls) {
        assert.equal(purpose, "recommend");
        assert.deepEqual(Object.keys(state).sort(), ["bot", "toolRows"]);
        assert.deepEqual(state.bot, {
            name: "Rec Bot",
            description: "Writes reports",
            kind: "host",
            instructions: "Whole instructions.",
        });

        for (const row of Object.values(state.toolRows as object)) {
            assert.deepEqual(Object.keys(row).sort(), ["label", "tools"]);
        }
    }
});

test("a question refused in a later chunk makes the whole answer pending, with no picks", async () => {
    calls = [];
    reply = (request) =>
        ({
            ...(allYes(request) as object),
            refused: calls.length > 1 ? ["q0"] : [],
        }) as ClassifyResult;
    const result = await ask({ tab: "skills" });

    assert.deepEqual(
        { status: result.status, reason: (result as { reason?: string }).reason },
        { status: "pending", reason: "refused" },
    );
    assert.equal("picks" in result, false);
    assert.equal(calls.length, 2, "the first chunk was answered, and still nothing is picked");
});

test("a slot change after the first chunk is model-changed, and nothing more is sent", async () => {
    calls = [];

    reply = (request) => {
        app.config.setFunctionModel("classifyModel", "fake/other");

        return allYes(request);
    };

    const result = await ask({ tab: "skills" });

    app.config.setFunctionModel("classifyModel", MODEL);
    assert.equal((result as { reason?: string }).reason, "model-changed");
    assert.equal(calls.length, 1, "51 skills need two chunks; only the first went");

    // §5.7 on the tab that reads paths: each skill sends its category label and description, never a path.
    const { state } = calls[0]!;

    assert.deepEqual(Object.keys(state).sort(), ["bot", "skills"]);
    assert.ok(
        Object.values(state.skills as object).every(
            (row) => Object.keys(row).join() === "description,category",
        ),
    );
    assert.ok(!JSON.stringify(state).includes(home), "no path from this machine is sent");
    assert.equal(
        (await ask({ tab: "skills", model: "fake/other" })).status,
        "pending",
        "a click bound to another model sends nothing",
    );

    // A slot cleared after the click's first check is a change of model too, not "unconfigured".
    calls = [];

    reply = (request) => {
        app.config.setFunctionModel("classifyModel", undefined);

        return allYes(request);
    };

    const cleared = await ask({ tab: "skills" });

    app.config.setFunctionModel("classifyModel", MODEL);
    assert.equal((cleared as { reason?: string }).reason, "model-changed");
    assert.equal(calls.length, 1);
});

test("Tools ledger against Save: it names what Save changes in the original session, a grown group too", async () => {
    const bot = app.sessionMeta(id)!.bot!;
    const save = async (tools: string[], toolGroups: string[]) =>
        app.toolPolicies.save(owner(app), id, {
            replaceLocal: true,
            tools,
            toolGroups,
            revision: (await app.toolPolicies.skillDefaults(bot)).revision,
        });
    const grow = (tools: string[], create = false) =>
        app.config.editToolGroup("rec-grow", { definition: { label: "Grow", tools }, create });

    grow(["write"], true);
    await save(["read"], ["rec-grow"]);
    // The group grows after the last Save: the original session still holds the old members.
    grow(["write", "edit", "classify"]);
    reply = allYes;
    const result = (await ask({ tab: "tools", mode: "replace" })) as Answered;
    const saved = result.saved!;

    assert.ok(
        saved.includes("write") && !saved.includes("edit"),
        "the session predates the growth",
    );

    const local = { explicitTools: ["read"], toolGroups: ["rec-grow"], excludeTools: [] };
    const installed = new Set([...saved, ...result.assessed, "edit", "classify"]);
    const fill = fillTools(local, result, "replace", {
        derived: new Set(["write", "edit", "classify"]),
        usable: (name: string) => installed.has(name),
        never: (name: string) => name === "classify",
        saved,
    });

    await save(fill.next.explicitTools, fill.next.toolGroups);
    const now = await app.toolPolicies.originalTools(id, bot);

    assert.deepEqual(
        [[...fill.gained].sort(), [...fill.lost].sort()],
        [without(now, saved), without(saved, now)],
        "the ledger is exactly what Save changed",
    );
    assert.ok(fill.gained.includes("edit") && !fill.kept.includes("edit"), "growth is a gain");
});

const answer = (picks: string[], assessed = picks, keep: string[] = []) => ({
    picks,
    assessed,
    keep,
    scores: {},
});

test("MCP: Add skips covered picks; Replace removes only assessed, rejected exact lines", () => {
    const text = "srv\nother:x\nglob:pre-*\nsolo:a\nsolo:b";
    const covered = answer(["srv:new", "glob:pre-1"]);

    assert.deepEqual(fillMcp(text, covered, "add", { savedGrants: [], original: [] }), {
        note: "Nothing to add.",
    });

    const saved = { savedGrants: [], original: text.split("\n") };
    const replaced = fillMcp(text, answer(["solo:c"], ["solo:a", "solo:c"]), "replace", saved);

    assert.deepEqual(replaced.gained, ["solo:c"]);
    assert.deepEqual(replaced.lost, ["solo:a"], "solo:b was not assessed and stays");
    assert.deepEqual(replaced.kept, ["glob:pre-*", "other:x", "solo:b", "srv"]);
    assert.equal(replaced.next.text, "srv\nother:x\nglob:pre-*\nsolo:b\nsolo:c");

    // Only lines holding a removed grant change; the rest stays as typed.
    const typed = "  srv\n\nsolo:a, solo:b\n";
    const one = (picks: string[], assessed: string[], mode: string) =>
        fillMcp(typed, answer(picks, assessed), mode, { savedGrants: [], original: [] }).next.text;

    assert.equal(one(["solo:c"], ["solo:c"], "add"), "  srv\n\nsolo:a, solo:b\nsolo:c");
    assert.equal(one([], ["solo:a"], "replace"), "  srv\n\nsolo:b\n");
});

test("Skills Add never narrows; Replace names the mode change and each loss", () => {
    const base = { allowList: [], denyList: ["a", "b"], preloadSkills: [], initialBlocked: [] };
    const deny = { ...base, mode: "deny" };

    assert.deepEqual(fillSkills({ ...base, mode: "all" }, answer(["a"]), "add", ["a"]), {
        note: "All skills already includes them.",
    });

    const added = fillSkills(deny, answer(["a"]), "add", ["a", "b", "c"]);

    assert.deepEqual([added.next.denyList, added.gained, added.lost], [["b"], ["a"], []]);

    const replaced = fillSkills(deny, answer(["a"], ["a", "c"], ["r"]), "replace", ["a", "b", "c"]);

    assert.match(replaced.modeChange, /All except these → Only these/);
    assert.deepEqual(
        [replaced.next.allowList, replaced.gained, replaced.lost],
        [["a", "r"], ["a"], ["c"]],
    );
});

test("Tools: the never-list and exclusions hold in the client too", () => {
    const local = {
        explicitTools: ["old", "grouped"],
        toolGroups: ["g"],
        excludeTools: ["x"],
        localEdited: false,
    };
    const filled = fillTools(
        local,
        answer(["new", "x", "classify"], ["new", "x", "classify", "old", "grouped"]),
        "replace",
        {
            derived: new Set(["grouped"]),
            usable: () => true,
            never: (name: string) => name === "classify",
        },
    );

    // A rejected pick a kept group still brings stays picked: removing the group later must not drop it unseen.
    assert.deepEqual(
        [filled.next.explicitTools, filled.gained, filled.lost],
        [["grouped", "new"], ["new"], ["old"]],
    );
    assert.equal(filled.next.toolGroups, local.toolGroups);
});

test("organized Skills: the first pass sends each category's id, description and skill names, nothing more", async () => {
    const skills = join(home, ".agents", "skills");
    const dir = join(skills, "reports", "rec-org-a");

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: rec-org-a\ndescription: d\n---\n");
    writeOrganizeState(app.dataDir, {
        categories: [{ id: "reports", description: "Bluebird briefs" }],
        lastApply: { kind: "apply", status: "done", root: realpathSync(skills) } as never,
    });
    calls = [];
    reply = allYes;

    try {
        await ask({ tab: "skills" });
    } finally {
        rmSync(stateFile(app.dataDir));
        rmSync(join(skills, "reports"), { recursive: true });
    }

    assert.deepEqual(calls[0]!.state.categories, {
        reports: { description: "Bluebird briefs", skills: ["rec-org-a"] },
    });
    assert.deepEqual(Object.keys(calls[0]!.state).sort(), ["bot", "categories"]);
});

test("tab: all (Auto-equip) runs Skills, Tools and MCP in parallel, unlocks no-file bots, uses lax bar and surfaces suggestedRemovals", async () => {
    const noFile = await app.bots.create(owner(app), {
        name: "No-File Analyst",
        role: "Researcher without an agent file",
        kind: "host",
        folder: work,
    });

    calls = [];
    reply = (request) => ({
        status: "answered",
        model: MODEL,
        refused: [],
        answers: Object.fromEntries(
            Object.keys(request.questions).map((key, index) => [
                key,
                {
                    type: "bool",
                    // First item scores 0.75 (passes both tools 0.62 and skills 0.72 bars), second scores 0.15 (flagged as suggestedRemoval).
                    probability: index === 0 ? 0.75 : index === 1 ? 0.15 : 0.4,
                },
            ]),
        ),
    });

    const res = (await recommend(app, owner(app), noFile.id, {
        tab: "all",
        mode: "add",
        model: MODEL,
    })) as Extract<RecommendAllResult, { status: "answered" }>;

    assert.equal(res.status, "answered");
    assert.equal(res.skills.status, "answered");
    assert.equal(res.tools.status, "answered");
    assert.ok(!res.tools.picks.includes("image") && !res.tools.assessed.includes("image"));
    assert.ok(res.skills.picks.length >= 1, "skills bar (0.72) picks 0.75 candidate");
    assert.ok(
        (res.skills.suggestedRemovals?.length ?? 0) >= 1,
        "low-fit (<0.25) candidate surfaced in suggestedRemovals",
    );
    // 51 skills split into 2 chunks plus tools chunk(s)
    assert.ok(calls.length >= 3, `expected >=3 chunked classify calls, got ${calls.length}`);
});

test("optional suggested removals helpers keep preloads safe and edit drafts cleanly", () => {
    const skillDraft = {
        mode: "allow",
        allowList: ["a", "b", "pre"],
        denyList: [],
        preloadSkills: ["pre"],
    };

    assert.deepEqual(removableSkills(skillDraft, ["a", "pre", "absent"], ["a", "b", "pre"]), ["a"]);
    assert.deepEqual(applySkillRemovals(skillDraft, ["a"]).allowList, ["b", "pre"]);

    const local = {
        usesDefaults: false,
        explicitTools: ["read", "edit"],
        toolGroups: ["g1"],
        excludeTools: [],
    };
    const derived = new Set(["grep"]);

    assert.deepEqual(
        removableTools(local, ["edit", "grep", "unused"], { derived, usable: () => true }),
        ["edit", "grep"],
    );
    const nextLocal = applyToolRemovals(local, ["edit", "grep"], { derived });

    assert.deepEqual(nextLocal.explicitTools, ["read"]);
    assert.deepEqual(nextLocal.excludeTools, ["grep"]);

    assert.deepEqual(
        removableMcp("hub\nsrv:keep\nsrv:drop", ["hub:noise", "srv:drop", "other:x"], []),
        ["hub:noise", "srv:drop"],
    );
    const nextMcp = applyMcpRemovals("hub\nsrv:keep\nsrv:drop", ["hub:noise", "srv:drop"], []);

    assert.equal(nextMcp.edited, true);
    assert.equal(nextMcp.text, "hub\nsrv:keep\n!hub:noise");
});

test("Skills: inline name+description, no 25 cap, generalist/specialist criteria, and instruction-mentioned skill protection", async () => {
    const botWithMention = await app.bots.create(owner(app), {
        name: "Focused Worker",
        role: "Specialist",
        kind: "host",
        folder: work,
        instructions: "Always follow rec-skill-7 when delivering changes.",
    });

    // 1. All 51 skills scoring 0.85 -> no 25 cap; all 51 picked, inline description present in question.
    calls = [];
    reply = (request) => ({
        status: "answered",
        model: MODEL,
        refused: [],
        answers: Object.fromEntries(
            Object.keys(request.questions).map((key) => [key, { type: "bool", probability: 0.85 }]),
        ),
    });
    const uncapped = (await recommend(app, owner(app), botWithMention.id, {
        tab: "skills",
        mode: "replace",
        model: MODEL,
    })) as Answered;

    assert.equal(uncapped.status, "answered");
    assert.ok(
        uncapped.picks.length >= 51,
        `expected >= 51 uncapped picks, got ${uncapped.picks.length}`,
    );
    const firstQ = Object.values(calls[0]!.questions)[0]!;
    const criteria = firstQ.criteria as { true: string; false: string };

    assert.match(firstQ.instructions, /rec-skill-\d+.*\(d\)/);
    assert.match(criteria.true, /specialist/i);
    assert.match(criteria.true, /generalist/i);

    // 2. Instruction-mentioned skill (`rec-skill-7`) survives even when scored low (0.10) and is excluded from suggestedRemovals.
    calls = [];
    reply = (request) => ({
        status: "answered",
        model: MODEL,
        refused: [],
        answers: Object.fromEntries(
            Object.keys(request.questions).map((key) => [key, { type: "bool", probability: 0.1 }]),
        ),
    });
    const protectedRes = (await recommend(app, owner(app), botWithMention.id, {
        tab: "skills",
        mode: "replace",
        model: MODEL,
    })) as Answered;

    assert.ok(protectedRes.picks.includes("rec-skill-7"), "instruction-mentioned skill is kept");
    assert.ok(
        !protectedRes.suggestedRemovals.includes("rec-skill-7"),
        "instruction-mentioned skill is not suggested for removal",
    );
});

test("MCP 2-step: same-hub profiles pick one without leaking URLs; distinct MCPs keep same-named tools; read/write bars & local-alt hint work", async () => {
    const origIsEnabled = app.mcp.isEnabled.bind(app.mcp);
    const origList = app.mcp.list.bind(app.mcp);

    const mockListing = {
        codemodeOff: false,
        servers: [
            {
                name: "hub-full",
                url: "https://private-hub.example.ts.net:18789/mcp/agents",
                enabled: true,
                timeout: 30,
                generation: 1,
                description: "Full hub catalog",
                discovery: { state: "discovered" },
                tools: [
                    { name: "vault-note_read", exposure: "codemode", access: "read" as const },
                    { name: "vault-note_move", exposure: "codemode", access: "write" as const },
                    { name: "browser-navigate", exposure: "codemode", access: "read" as const },
                    { name: "browser-click", exposure: "codemode", access: "write" as const },
                ],
            },
            {
                name: "hub-lite",
                url: "https://private-hub.example.ts.net:18789/mcp/lite",
                enabled: true,
                timeout: 30,
                generation: 2,
                description: "Lite read-only profile",
                discovery: { state: "discovered" },
                tools: [{ name: "vault-note_read", exposure: "codemode", access: "read" as const }],
            },
            {
                name: "other-mcp",
                url: "https://another-service.example.com/mcp",
                enabled: true,
                timeout: 30,
                generation: 3,
                description: "Distinct external MCP with its own search tool",
                discovery: { state: "discovered" },
                tools: [{ name: "vault-note_read", exposure: "codemode", access: "read" as const }],
            },
        ],
    };

    (app.mcp as { isEnabled: () => boolean }).isEnabled = () => true;
    (app.mcp as { list: () => Promise<typeof mockListing> }).list = async () => mockListing;

    try {
        calls = [];

        reply = (request) => {
            const answers: Record<string, { type: "bool"; probability: number }> = {};

            for (const [qKey, q] of Object.entries(request.questions)) {
                if ("mcpServers" in request.state) {
                    // hub-full beats hub-lite; other-mcp is distinct and also passes.
                    const prob = q.instructions.includes('"hub-full"')
                        ? 0.9
                        : q.instructions.includes('"hub-lite"')
                          ? 0.7
                          : 0.85;

                    answers[qKey] = { type: "bool", probability: prob };
                } else if ("mcpReadSubgroups" in request.state) {
                    // Browser subgroup has localAlternative hint -> score low; vault & other-mcp pass read bar (0.65).
                    const isBrowser = q.instructions.toLowerCase().includes("browser");

                    answers[qKey] = { type: "bool", probability: isBrowser ? 0.2 : 0.65 };
                } else {
                    // Write bar is 0.78 -> 0.65 must NOT pick write tools!
                    answers[qKey] = { type: "bool", probability: 0.65 };
                }
            }

            return { status: "answered", model: MODEL, answers, refused: [] } as ClassifyResult;
        };

        const res = (await ask({ tab: "mcp", mode: "replace" })) as Answered;

        assert.equal(res.status, "answered");
        // Never leak private URLs/hostnames into classifier state.
        assert.ok(
            !JSON.stringify(calls).includes("private-hub.example.ts.net"),
            "server URL/hostname must never reach classifier",
        );
        // Same-hub profile dedup: hub-full wins, hub-lite is suppressed (score 0, not picked).
        assert.ok(res.picks.includes("hub-full:vault-note_read"), "winning hub read tool picked");
        assert.ok(
            !res.picks.includes("hub-lite:vault-note_read"),
            "sibling hub profile suppressed",
        );
        assert.equal(res.scores["hub-lite:vault-note_read"], 0);
        // Distinct MCP server (different origin) keeps its same-named tool (NO blind cross-MCP dedup!).
        assert.ok(
            res.picks.includes("other-mcp:vault-note_read"),
            "distinct MCP server keeps its own tool without cross-MCP dedup",
        );
        // Strict write bar (0.78): 0.65 does NOT pick write tool vault-note_move.
        assert.ok(
            !res.picks.includes("hub-full:vault-note_move"),
            "write tool rejected below 0.78",
        );
        // Browser subgroup scored low (0.2) and got localAlternative hint if browser is installed.
        assert.ok(!res.picks.includes("hub-full:browser-navigate"));
    } finally {
        (app.mcp as { isEnabled: () => boolean }).isEnabled = origIsEnabled;
        (app.mcp as { list: () => Promise<unknown> }).list = origList;
    }
});

test("MCP server-first keeps connected server, excludes destructive/publish writes, and tab: all recommends extensions", async () => {
    const origIsEnabled = app.mcp.isEnabled.bind(app.mcp);
    const origList = app.mcp.list.bind(app.mcp);
    const origSkillDefaults = app.toolPolicies.skillDefaults.bind(app.toolPolicies);

    const mockListing = {
        codemodeOff: false,
        servers: [
            {
                name: "acme-mcphub",
                url: "https://hub.example.ts.net/mcp",
                enabled: true,
                timeout: 30,
                generation: 1,
                description: "Connected hub",
                discovery: { state: "discovered" },
                tools: [
                    { name: "gtm-gtm_read", exposure: "codemode", access: "read" as const },
                    { name: "gtm-gtm_plan_change", exposure: "codemode", access: "write" as const },
                    { name: "gtm-gtm_publish", exposure: "codemode", access: "write" as const },
                    {
                        name: "gtm-publish-container",
                        exposure: "codemode",
                        access: "read" as const,
                    },
                    {
                        name: "gtm-gtm_custom_op",
                        exposure: "codemode",
                        access: "write" as const,
                        destructiveHint: true,
                    },
                ],
            },
            {
                name: "hub-general",
                url: "https://hub.example.ts.net/mcp/general",
                enabled: true,
                timeout: 30,
                generation: 2,
                description: "Sibling profile",
                discovery: { state: "discovered" },
                tools: [{ name: "gtm-gtm_read", exposure: "codemode", access: "read" as const }],
            },
        ],
    };

    (app.mcp as { isEnabled: () => boolean }).isEnabled = () => true;
    (app.mcp as { list: () => Promise<typeof mockListing> }).list = async () => mockListing;
    app.toolPolicies.skillDefaults = async (target) => ({
        ...(await origSkillDefaults(target)),
        mcpGrants: ["acme-mcphub"],
    });

    try {
        reply = (request) => {
            const answers: Record<string, { type: "bool"; probability: number }> = {};

            for (const qKey of Object.keys(request.questions)) {
                answers[qKey] = { type: "bool", probability: 0.95 };
            }

            return { status: "answered", model: MODEL, answers, refused: [] } as ClassifyResult;
        };

        const all = (await ask({ tab: "all", mode: "add" })) as {
            status: string;
            extensions: Answered;
            mcp: Answered;
            tools: Answered;
        };

        assert.equal(all.status, "answered");
        assert.equal(all.extensions.status, "answered");
        assert.ok(all.mcp.picks.includes("acme-mcphub:gtm-gtm_read"));
        assert.ok(all.mcp.picks.includes("acme-mcphub:gtm-gtm_plan_change"));
        assert.ok(
            !all.mcp.picks.includes("acme-mcphub:gtm-gtm_publish"),
            "publish MCP tool must never be auto-equipped",
        );
        assert.ok(
            !all.mcp.picks.includes("acme-mcphub:gtm-publish-container"),
            "hyphenated publish tool classified as read must never be auto-equipped",
        );
        assert.ok(
            !all.mcp.assessed.includes("acme-mcphub:gtm-gtm_publish"),
            "excluded destructive tool stays unassessed so Replace keeps explicit owner grants",
        );
        assert.ok(
            !all.mcp.picks.includes("acme-mcphub:gtm-gtm_custom_op"),
            "destructiveHint MCP tool must never be auto-equipped",
        );
        assert.ok(
            !all.mcp.picks.some((grant) => grant.startsWith("hub-general:")),
            "connected acme-mcphub must not switch to unconnected hub-general",
        );
        assert.ok(
            !all.mcp.suggestedRemovals.some((grant) => grant.startsWith("acme-mcphub:")),
            "connected server tools must not be dumped as removals",
        );

        // When the connected server is temporarily undiscovered, never fall back to an unconnected server.
        (app.mcp as { list: () => Promise<typeof mockListing> }).list = async () => ({
            ...mockListing,
            servers: [mockListing.servers[1]!],
        });
        const outage = (await ask({ tab: "mcp", mode: "add" })) as {
            status: string;
            reason?: string;
        };

        assert.equal(outage.status, "pending");
        assert.equal(outage.reason, "catalogue");
    } finally {
        (app.mcp as { isEnabled: () => boolean }).isEnabled = origIsEnabled;
        (app.mcp as { list: () => Promise<unknown> }).list = origList;
        app.toolPolicies.skillDefaults = origSkillDefaults;
    }
});
