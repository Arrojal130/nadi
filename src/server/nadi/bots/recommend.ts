/**
 * Recommend in Edit bot → Skills, Tools and MCP: the owner's classifier (CL1) scores this bot's candidates against its
 * name, description and whole instructions, and the answer fills only the sheet's unsaved draft. A verdict is never a
 * permission: Save stays the owner's act.
 *
 * - The model is bound to the click: the slot is checked against the model the button showed before every chunk, and
 *   each answer must come from it. A mismatch is `model-changed`, and nothing more is sent.
 * - Any refused or missing answer, in any chunk, makes the whole result `pending`, with no partial picks.
 * - What is sent is allow-listed (`state`): the bot's name, description, kind and instructions, and per candidate its
 *   name with a short description and category label (skills), its label and member tool names (tool rows), or its
 *   server/subgroup name, description, tool names and local-alternative hint (MCP). After Organize skills, the first
 *   Skills pass also sends each category's id, the owner's description of it and its skill names. Never paths, URLs,
 *   files, other bots or the current grants.
 * - A Tools answer also carries `saved`, the original session's tools as Save will reproject them (for the owner's
 *   ledger only; never sent to the classifier).
 * - Tool rows are scored, but the answer names their exact eligible members, after the never-list: system capability
 *   tools and explicit-only tools are never recommended, even inside a group.
 */
import type { ClassifierQuestion } from "@earendil-works/pi-ai";
import { realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import type { NadiApp } from "../../app.ts";
import type { User } from "../../runtime/config.ts";
import { HttpError } from "../../runtime/errors.ts";
import { isMcpDeny, parseMcpEntries } from "../mcp/grants.ts";
import { mcpSubgroupsForServer, type McpSubgroup } from "../mcp/subgroups.ts";
import { skillCategory } from "../skills/skills.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import { withSkillListing, type BotProfile } from "./bots.ts";
import type { HostFolders } from "../skills/skill-folders.ts";
import { CLASSIFY_REASONS, type RecommendPending } from "../function-models/classify-reasons.ts";
import {
    readOrganizeState,
    reservedCategory,
    ROUTERS,
    validCategoryId,
} from "../skills/skill-categories.ts";
import { EXPLICIT_ONLY_TOOLS } from "../tools/tool-groups.ts";
import { isSystemTool } from "../tools/tool-policy.ts";

export const RECOMMEND_LIMITS = {
    /** Questions per classifier call: CL1's cap. */
    chunk: 50,
    /** Parallel chunk concurrency for multi-tab Auto-equip and bot_create preview. */
    parallelChunks: 4,
    /** Tools & MCP read threshold: lax > restrictive for ease of use. */
    bar: 0.62,
    /** Skills threshold: domain-relevant for specialists, broad for generalists. */
    skillsBar: 0.72,
    /** MCP write threshold: strict — only when the bot's role requires writing/mutating. */
    mcpWriteBar: 0.78,
    /** Currently active items scoring below this p(yes) are offered as optional removals in Auto-equip. */
    removalBar: 0.25,
    /** A skill category is opened for step 2 at or above this p(yes). */
    categoryBar: 0.45,
    /** Above this many skills in one category, the category step is skipped (flat). */
    categorySize: 40,
    description: 300,
    inlineDescription: 180,
    picks: { skills: Infinity, tools: 20, mcp: Infinity },
} as const;

const TABS = ["skills", "tools", "extensions", "mcp", "all"] as const;
const SAME_HUB_PREFERENCE_MARGIN = 0.08;
const MCP_SAMPLE_TOOLS = 12;

type Tab = (typeof TABS)[number];
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type ClassifyCandidate = { id: string; state: { [key: string]: Json } };
export type ClassifyCriteria = { true: string; false: string };
type Candidate = ClassifyCandidate;
type Scores = Map<string, number>;

export type RecommendResult =
    | {
          status: "answered";
          model: string;
          /** What was judged: skill names, exact tool names, or exact `server:tool` grants. */
          assessed: string[];
          picks: string[];
          /** Assessed items scoring below `RECOMMEND_LIMITS.removalBar`, lowest first (optional removals). */
          suggestedRemovals: string[];
          /** p(yes) of each assessed name; a tool takes the best of its rows. */
          scores: Record<string, number>;
          /** Skills in the `routers/` folder: kept by Replace and never scored. */
          keep: string[];
          /** Tools only: the original session's tools now, the baseline of the ledger. */
          saved?: string[];
      }
    | { status: "pending"; reason: RecommendPending; message: string };

export type RecommendAllResult =
    | {
          status: "answered";
          model: string;
          skills: RecommendResult;
          tools: RecommendResult;
          extensions: RecommendResult;
          mcp: RecommendResult;
      }
    | { status: "pending"; reason: RecommendPending; message: string };

export type RecommendSubject = {
    name: string;
    description: string;
    kind: string;
    instructions: string;
};
type Subject = RecommendSubject;
type Score = (
    what: string,
    candidates: readonly Candidate[],
    question: (id: string) => string,
    criteria?: ClassifyCriteria,
) => Promise<Scores | RecommendPending>;

const YES_NO_LAX: ClassifyCriteria = {
    true: "Yes: this bot can reasonably benefit from it in its normal work (prefer ease of use — lax over restrictive; when in doubt for a helpful tool or read capability, say yes).",
    false: "No: clearly unrelated to this bot's role.",
};

export const YES_NO_SKILLS: ClassifyCriteria = {
    true: "Yes: relevant to this bot's role. For a specialist or domain-focused bot, pick only skills that fit its domain, workflow, or explicit instructions. For a generalist or coordinator bot with a broad mandate, also include cross-domain everyday and coordination skills that match its breadth.",
    false: "No: belongs to an unrelated specialty or niche workflow outside this bot's role.",
};

const YES_NO_MCP_SERVER: ClassifyCriteria = {
    true: "Yes: this MCP server or hub profile fits this bot's role and scope.",
    false: "No: unrelated domain, or redundant with another more fitting profile from the same hub.",
};

const YES_NO_MCP_READ: ClassifyCriteria = {
    true: "Yes: this bot can reasonably benefit from read access to this MCP subgroup in its normal work, and it is not already redundant with a native local alternative noted for it.",
    false: "No: unrelated domain, or already covered by a native local tool alternative unless the bot's instructions specifically require this remote MCP.",
};

const YES_NO_MCP_WRITE: ClassifyCriteria = {
    true: "Yes: this bot's role and instructions clearly require creating, modifying, moving, or publishing data through this MCP service.",
    false: "No: read-only access is enough, or this bot does not write to this service.",
};

/** Build a self-contained bool question embedding skill name + compact description. */
export function inlineSkillQuestion(name: string, description: string): string {
    const compact = description
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, RECOMMEND_LIMITS.inlineDescription);

    return compact
        ? `Would this bot use the skill "${name}" (${compact}) in its normal work? Judge by the bot's instructions and whether it fits a specialist or generalist role.`
        : `Would this bot use the skill "${name}" in its normal work? Judge by the bot's instructions and the skill's description in the state.`;
}

function pending(reason: RecommendPending): RecommendResult {
    return { status: "pending", reason, message: CLASSIFY_REASONS[reason] };
}

function parseRequest(body: unknown) {
    const { tab, mode, model, revision } = (body ?? {}) as Record<string, unknown>;

    if (!TABS.includes(tab as Tab) || (mode !== "add" && mode !== "replace")) {
        throw new HttpError(
            400,
            "Send a tab (skills, tools, extensions, mcp or all) and a mode (add or replace).",
        );
    }

    if (typeof model !== "string" || model === "") {
        throw new HttpError(400, "Send the classifier model the button showed.");
    }

    if (revision !== undefined && revision !== null && typeof revision !== "string") {
        throw new HttpError(400, "revision must be text.");
    }

    return { tab: tab as Tab, model, revision };
}

/** The bot and its profile text: owner only, supports both file-backed and no-file bots. */
async function subjectOf(app: NadiApp, user: User, id: ConversationId) {
    if (user.role !== "owner" || user.sessions !== undefined) {
        throw new HttpError(403, "Only the owner can ask for a recommendation.");
    }

    app.requireSee(user, id);
    const bot = app.sessionMeta(id)?.bot;

    if (bot === undefined) {
        throw new HttpError(404, "Not a bot.");
    }

    if (bot.fileClaimReleased === true) {
        throw new HttpError(409, "The retired bot's agent file is unavailable.");
    }

    if (bot.file !== undefined) {
        const file = app.bots.boundAgentFile(bot);

        if (file === undefined) {
            throw new HttpError(409, "The bound agent file is missing, unreadable or invalid.");
        }

        return {
            bot,
            subject: {
                name: bot.name,
                description: file.description,
                kind: bot.kind,
                instructions: file.instructions,
            },
        };
    }

    const agent = await app.agentState(id);

    return {
        bot,
        subject: {
            name: bot.name,
            description: bot.role ?? "",
            kind: bot.kind,
            instructions: (agent?.instructions ?? "").slice(0, 4_000),
        },
    };
}

function slotCheck(app: NadiApp, model: string): RecommendPending | undefined {
    const slot = app.config.functionModels.classifyModel;

    if (slot === undefined) {
        return "unconfigured";
    }

    return slot === model ? undefined : "model-changed";
}

/**
 * Shared chunked classifier scorer (chunks of 50, zero 50-item truncation).
 * Supports bounded parallel chunks (`concurrency > 1`) for multi-tab Auto-equip and `bot_create(preview)`,
 * or `concurrency = 1` for sequential slot-checked single-tab requests.
 */
export async function scoreCandidatesParallel(
    app: NadiApp,
    model: string,
    bot: Subject,
    what: string,
    candidates: readonly Candidate[],
    question: (id: string) => string,
    {
        concurrency = RECOMMEND_LIMITS.parallelChunks,
        criteria = YES_NO_LAX,
        signal,
    }: { concurrency?: number; criteria?: ClassifyCriteria; signal?: AbortSignal } = {},
): Promise<Scores | RecommendPending> {
    if (candidates.length === 0) {
        return new Map();
    }

    const chunks: Candidate[][] = [];

    for (let start = 0; start < candidates.length; start += RECOMMEND_LIMITS.chunk) {
        chunks.push(candidates.slice(start, start + RECOMMEND_LIMITS.chunk));
    }

    const scores: Scores = new Map();
    let failure: RecommendPending | undefined;
    let nextIndex = 0;

    const runWorker = async () => {
        while (failure === undefined && nextIndex < chunks.length) {
            if (signal?.aborted) {
                failure = "unavailable";

                return;
            }

            const stop = slotCheck(app, model);

            if (stop !== undefined) {
                failure = stop === "unconfigured" ? "model-changed" : stop;

                return;
            }

            const chunk = chunks[nextIndex++]!;
            const questions: Record<string, ClassifierQuestion> = {};

            chunk.forEach(({ id }, index) => {
                questions[`q${index}`] = {
                    type: "bool",
                    instructions: question(id),
                    criteria,
                };
            });

            const result = await app.classifier.classify(
                {
                    purpose: "recommend",
                    state: {
                        bot,
                        [what]: Object.fromEntries(chunk.map((each) => [each.id, each.state])),
                    },
                    questions,
                },
                signal,
            );

            if (failure !== undefined) {
                return;
            }

            if (result.status === "pending") {
                failure = result.reason;

                return;
            }

            if (result.model !== model) {
                failure = "model-changed";

                return;
            }

            for (const [index, { id }] of chunk.entries()) {
                const answer = result.answers[`q${index}`];

                if (result.refused.includes(`q${index}`) || answer?.type !== "bool") {
                    failure = "refused";

                    return;
                }

                scores.set(id, answer.probability);
            }
        }
    };

    const workers = Math.max(1, Math.min(concurrency, chunks.length));

    await Promise.all(Array.from({ length: workers }, () => runWorker()));

    return failure ?? scores;
}

/** Asks one `bool` per candidate in chunks, with configurable concurrency. */
function scorer(app: NadiApp, model: string, bot: Subject, concurrency = 1): Score {
    return (what, candidates, question, criteria) =>
        scoreCandidatesParallel(app, model, bot, what, candidates, question, {
            concurrency,
            criteria,
        });
}

/** The best-scored names at or above `bar`, at most `cap`, highest first. */
function topPicks(scores: Scores, bar: number, cap: number): string[] {
    return [...scores]
        .filter(([, p]) => p >= bar)
        .sort(([left, a], [right, b]) => b - a || (left < right ? -1 : 1))
        .slice(0, cap)
        .map(([id]) => id);
}

/** Clearly mismatched items below `removalBar`, lowest score first, for optional removal suggestions. */
function lowRemovals(scores: Scores, protectedIds?: ReadonlySet<string>): string[] {
    return [...scores]
        .filter(([id, p]) => p < RECOMMEND_LIMITS.removalBar && !protectedIds?.has(id))
        .sort(([left, a], [right, b]) => a - b || (left < right ? -1 : 1))
        .map(([id]) => id);
}

function answered(
    model: string,
    scores: Scores,
    picks: string[],
    keep: string[] = [],
    protectedIds?: ReadonlySet<string>,
) {
    return {
        status: "answered" as const,
        model,
        assessed: [...scores.keys()],
        picks,
        suggestedRemovals: lowRemovals(scores, protectedIds),
        scores: Object.fromEntries(scores),
        keep,
    };
}

/** Skills explicitly named as standalone tokens in the bot's instructions are never dropped. */
function mentionedSkillsInText(text: string, ids: readonly string[]): Set<string> {
    const mentioned = new Set<string>();

    if (text.trim() === "") {
        return mentioned;
    }

    const lower = text.toLowerCase();

    for (const id of ids) {
        if (id.length < 3) {
            continue;
        }

        const needle = id.toLowerCase();

        if (!lower.includes(needle)) {
            continue;
        }

        const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

        if (new RegExp(`(?<![a-z0-9_-])${escaped}(?![a-z0-9_-])`).test(lower)) {
            mentioned.add(id);
        }
    }

    return mentioned;
}

/** The organized root of the last finished Apply (SK1a), when there is one. */
function organizedRoot(app: NadiApp): string | undefined {
    try {
        const last = readOrganizeState(app.dataDir).lastApply;

        return last?.kind === "apply" && last.status === "done" ? last.root : undefined;
    } catch {
        return undefined;
    }
}

/** `routers`, a category path (1–3 folders), or undefined for a skill outside `<root>/<category>/<skill>/`. */
function organizedPlace(filePath: string, root: string | undefined): string | undefined {
    if (root === undefined) {
        return undefined;
    }

    let real: string;

    try {
        real = realpathSync(filePath);
    } catch {
        return undefined;
    }

    const parts = relative(root, real).split(sep);
    const category = parts.slice(0, -2).join("/");

    if (parts.length < 3 || parts.length > 5 || parts[0] === ".." || parts.at(-1) !== "SKILL.md") {
        return undefined;
    }

    if (category === ROUTERS) {
        return ROUTERS;
    }

    return validCategoryId(category, () => true) && !reservedCategory(category)
        ? category
        : undefined;
}

type SkillRow = Candidate & { place?: string; rawDescription: string };

async function skillRows(app: NadiApp, bot: BotProfile, cwd: string, extra: HostFolders) {
    const root = organizedRoot(app);

    try {
        return await withSkillListing(app, bot, cwd, extra, async ({ skills, roots, host }) => {
            const rows = new Map<string, SkillRow>();

            for (const { name, description, filePath } of skills) {
                if (!rows.has(name)) {
                    rows.set(name, {
                        id: name,
                        rawDescription: description,
                        state: {
                            description: description.slice(0, RECOMMEND_LIMITS.description),
                            category: skillCategory(filePath, roots),
                        },
                        place: host ? organizedPlace(filePath, root) : undefined,
                    });
                }
            }

            return [...rows.values()];
        });
    } catch {
        return undefined;
    }
}

/**
 * Step 1 asks one question per category of the organized root, and keeps those at p ≥ 0.45; step 2 asks per skill
 * with inline name + description, no cap, domain-focused criteria (supporting both specialists and generalists),
 * and protection for skills explicitly named in the bot's instructions.
 */
async function recommendSkills(
    app: NadiApp,
    bot: BotProfile,
    subject: Subject,
    cwd: string,
    extra: HostFolders,
    model: string,
    score: Score,
): Promise<RecommendResult> {
    const rows = await skillRows(app, bot, cwd, extra);

    if (rows === undefined) {
        return pending("catalogue");
    }

    const keep = rows.filter(({ place }) => place === "routers").map(({ id }) => id);
    const scored = rows.filter(({ place }) => place !== "routers");
    const mentioned = mentionedSkillsInText(
        subject.instructions,
        scored.map(({ id }) => id),
    );
    const byCategory = new Map<string, string[]>();

    for (const { id, place } of scored) {
        if (place !== undefined) {
            byCategory.set(place, [...(byCategory.get(place) ?? []), id]);
        }
    }

    const tooBig = [...byCategory.values()].some(
        (names) => names.length > RECOMMEND_LIMITS.categorySize,
    );
    let candidates = scored;

    if (byCategory.size > 0 && !tooBig) {
        const saved = new Map(
            (readOrganizeState(app.dataDir).categories ?? []).map(({ id, description }) => [
                id,
                description,
            ]),
        );
        const categories = [...byCategory].map(([id, names]) => ({
            id,
            state: { description: saved.get(id) ?? "", skills: names },
        }));
        const opened = await score(
            "categories",
            categories,
            (id) =>
                `Would this bot use any skill in the category "${id}" in its normal work? Judge by the bot's instructions and the category's description and skills in the state.`,
            YES_NO_SKILLS,
        );

        if (!(opened instanceof Map)) {
            return pending(opened);
        }

        const kept = new Set(topPicks(opened, RECOMMEND_LIMITS.categoryBar, Infinity));

        candidates = scored.filter(
            ({ id, place }) => place === undefined || kept.has(place) || mentioned.has(id),
        );
    }

    const descriptions = new Map(candidates.map(({ id, rawDescription }) => [id, rawDescription]));
    const scores = await score(
        "skills",
        candidates.map(({ id, state }) => ({ id, state })),
        (id) => inlineSkillQuestion(id, descriptions.get(id) ?? ""),
        YES_NO_SKILLS,
    );

    if (!(scores instanceof Map)) {
        return pending(scores);
    }

    const picks = topPicks(scores, RECOMMEND_LIMITS.skillsBar, RECOMMEND_LIMITS.picks.skills);
    const pickSet = new Set(picks);

    for (const id of mentioned) {
        if (scores.has(id) && !pickSet.has(id)) {
            picks.push(id);
            pickSet.add(id);
        }
    }

    return answered(model, scores, picks, keep, mentioned);
}

/** Never recommended, whatever the score: system capability tools and explicit-only tools. */
export function neverRecommended(name: string): boolean {
    return isSystemTool(name) || Object.hasOwn(EXPLICIT_ONLY_TOOLS, name);
}

type Catalogue = Awaited<ReturnType<NadiApp["toolPolicies"]["groups"]>>;

function extensionToolSet(catalogue: Catalogue): Set<string> {
    const names = new Set<string>();

    for (const ext of catalogue.botExtensions ?? []) {
        for (const tool of ext.tools) {
            names.add(tool.name);
        }
    }

    return names;
}

/** Core/custom local tool rows (excluding extension tools, which are recommended under Extensions). */
function toolRows(catalogue: Catalogue) {
    const extTools = extensionToolSet(catalogue);

    return catalogue.recommended
        .filter(({ kind }) => kind === "custom")
        .map((row) => ({
            id: row.id,
            label: row.label,
            tools: [
                ...new Set(
                    row.members
                        .filter((member) => member.type === "local" && member.available)
                        .map((member) => (member as { name: string }).name)
                        .filter((name) => !neverRecommended(name) && !extTools.has(name)),
                ),
            ],
        }))
        .filter(({ tools }) => tools.length > 0);
}

/** Per-bot extension rows with eligible non-explicit-only tools for Edit bot → Extensions. */
function extensionRows(catalogue: Catalogue) {
    const rows = (catalogue.botExtensions ?? [])
        .map((ext) => ({
            id: ext.id,
            label: ext.label,
            // Never forward arbitrary drop-in doc comments (could hold local paths/URLs) to the classifier.
            description: ext.source === "built-in" ? ext.description : "",
            tools: [
                ...new Set(
                    ext.tools
                        .filter((tool) => tool.available && !neverRecommended(tool.name))
                        .map((tool) => tool.name),
                ),
            ],
        }))
        .filter(({ tools }) => tools.length > 0);

    if (rows.length > 0) {
        return rows;
    }

    // Fallback for test fixtures that only populate legacy `recommended` plugin rows.
    return catalogue.recommended
        .filter(({ kind }) => kind === "plugin" || kind === "evals")
        .map((row) => ({
            id: row.id,
            label: row.label,
            description: row.description ?? "",
            tools: [
                ...new Set(
                    row.members
                        .filter((member) => member.type === "local" && member.available)
                        .map((member) => (member as { name: string }).name)
                        .filter((name) => !neverRecommended(name)),
                ),
            ],
        }))
        .filter(({ tools }) => tools.length > 0);
}

async function recommendExtensions(
    catalogue: Catalogue,
    model: string,
    score: Score,
): Promise<RecommendResult> {
    const rows = extensionRows(catalogue);

    if (rows.length === 0) {
        return answered(model, new Map(), []);
    }

    const rowScores = await score(
        "extensions",
        rows.map(({ id, label, description, tools }) => ({
            id,
            state: { label, description, tools },
        })),
        (id) =>
            `Would this bot use the extension "${id}" in its normal work? Judge by the bot's instructions and the extension's label, description and tool names in the state.`,
        YES_NO_LAX,
    );

    if (!(rowScores instanceof Map)) {
        return pending(rowScores);
    }

    const picked = new Set(topPicks(rowScores, RECOMMEND_LIMITS.bar, RECOMMEND_LIMITS.picks.tools));
    const scores: Scores = new Map();
    const picks = new Set<string>();

    for (const { id, tools } of rows) {
        const p = rowScores.get(id)!;

        for (const name of tools) {
            scores.set(name, Math.max(scores.get(name) ?? 0, p));

            if (picked.has(id)) {
                picks.add(name);
            }
        }
    }

    return answered(model, scores, [...picks]);
}

async function recommendTools(
    catalogue: Catalogue,
    model: string,
    score: Score,
): Promise<RecommendResult> {
    const rows = toolRows(catalogue);
    const rowScores = await score(
        "toolRows",
        rows.map(({ id, label, tools }) => ({ id, state: { label, tools } })),
        (id) =>
            `Would this bot use the tools in the row "${id}" in its normal work? Judge by the bot's instructions and the row's label and tool names in the state.`,
        YES_NO_LAX,
    );

    if (!(rowScores instanceof Map)) {
        return pending(rowScores);
    }

    const picked = new Set(topPicks(rowScores, RECOMMEND_LIMITS.bar, RECOMMEND_LIMITS.picks.tools));
    const scores: Scores = new Map();
    const picks = new Set<string>();

    for (const { id, tools } of rows) {
        const p = rowScores.get(id)!;

        for (const name of tools) {
            scores.set(name, Math.max(scores.get(name) ?? 0, p));

            if (picked.has(id)) {
                picks.add(name);
            }
        }
    }

    return answered(model, scores, [...picks]);
}

/** A name that a grant could misread: a server or tool name must hold no `:`, `,`, `*` or space. */
const plainName = (name: string) => /^[^:,*\s]+$/.test(name);

type DiscoveredMcpServer = {
    name: string;
    origin?: string;
    description: string;
    subgroups: McpSubgroup[];
    toolNames: Set<string>;
};

function originOf(url: string | undefined): string | undefined {
    if (typeof url !== "string" || url === "") {
        return undefined;
    }

    try {
        return new URL(url).origin.toLowerCase();
    } catch {
        return undefined;
    }
}

/**
 * Group servers into same-hub families ONLY when they share the exact same URL origin AND overlap on at least one
 * tool name (e.g. multiple role profiles on one hub). Distinct MCP servers (different origin or disjoint tools)
 * remain separate families and are never deduplicated against each other.
 */
function sameHubFamilies(servers: readonly DiscoveredMcpServer[]): DiscoveredMcpServer[][] {
    const byOrigin = new Map<string, DiscoveredMcpServer[]>();
    const families: DiscoveredMcpServer[][] = [];

    for (const server of servers) {
        if (server.origin === undefined) {
            families.push([server]);
            continue;
        }

        const bucket = byOrigin.get(server.origin);

        if (bucket) {
            bucket.push(server);
        } else {
            byOrigin.set(server.origin, [server]);
        }
    }

    const sharesTool = (a: DiscoveredMcpServer, b: DiscoveredMcpServer) =>
        [...a.toolNames].some((name) => b.toolNames.has(name));

    for (const bucket of byOrigin.values()) {
        if (bucket.length === 1) {
            families.push(bucket);
            continue;
        }

        const seen = new Set<number>();

        for (let i = 0; i < bucket.length; i++) {
            if (seen.has(i)) {
                continue;
            }

            const queue = [i];
            const group: DiscoveredMcpServer[] = [];

            seen.add(i);

            while (queue.length > 0) {
                const cur = bucket[queue.shift()!]!;

                group.push(cur);

                for (let j = 0; j < bucket.length; j++) {
                    if (!seen.has(j) && sharesTool(cur, bucket[j]!)) {
                        seen.add(j);
                        queue.push(j);
                    }
                }
            }

            families.push(group);
        }
    }

    return families;
}

/** Precomputed native local-tool flags (from globally installed local tools, never current grants). */
function localAlternativeResolver(installedLocal: readonly { name: string }[]) {
    let hasBrowser = false;
    let hasSamsk = false;

    for (const { name } of installedLocal) {
        if (name === "browser") {
            hasBrowser = true;
        } else if (name.startsWith("samsk_")) {
            hasSamsk = true;
        }
    }

    return (subgroup: McpSubgroup): string | undefined => {
        if (!hasBrowser && !hasSamsk) {
            return undefined;
        }

        const label = subgroup.label.toLowerCase();
        const names = subgroup.tools.map((t) => t.name.toLowerCase());

        if (
            hasBrowser &&
            (label.includes("browser") || names.some((n) => n.includes("browser_")))
        ) {
            return "native local browser tool";
        }

        if (
            hasSamsk &&
            (label.includes("samsk") ||
                label.includes("engram") ||
                names.some((n) => n.includes("samsk_")))
        ) {
            return "native local samsk memory tools";
        }

        return undefined;
    };
}

function preferredServersFrom(grants: readonly string[]): Set<string> {
    const servers = new Set<string>();

    for (const entry of parseMcpEntries(grants)) {
        if (!isMcpDeny(entry)) {
            const sepIndex = entry.indexOf(":");

            servers.add(sepIndex === -1 ? entry : entry.slice(0, sepIndex));
        }
    }

    return servers;
}

function scoreServerTools(scores: Scores, server: DiscoveredMcpServer, value: number) {
    for (const sg of server.subgroups) {
        for (const tool of sg.tools) {
            scores.set(tool.key, value);
        }
    }
}

async function selectMcpServers(
    servers: readonly DiscoveredMcpServer[],
    preferredServers: ReadonlySet<string>,
    scores: Scores,
    score: Score,
): Promise<DiscoveredMcpServer[] | RecommendPending> {
    if (servers.length <= 1) {
        return [...servers];
    }

    const families = sameHubFamilies(servers);
    const serverByName = new Map(servers.map((server) => [server.name, server]));
    const peersByName = new Map<string, string[]>();

    for (const family of families) {
        if (family.length > 1) {
            for (const member of family) {
                peersByName.set(
                    member.name,
                    family.filter((other) => other !== member).map((other) => other.name),
                );
            }
        }
    }

    const serverScores = await score(
        "mcpServers",
        servers.map((server) => {
            const peers = peersByName.get(server.name);

            return {
                id: server.name,
                state: {
                    description: server.description,
                    subgroups: server.subgroups.map((g) => g.label),
                    toolCount: server.toolNames.size,
                    ...(peers ? { sameHubProfiles: peers } : {}),
                },
            };
        }),
        (id) => {
            const desc = serverByName.get(id)?.description;

            return `Should this bot use the MCP server "${id}"${desc ? ` (${desc})` : ""}? Judge by its description and subgroups; avoid redundant profiles from the same hub.`;
        },
        YES_NO_MCP_SERVER,
    );

    if (!(serverScores instanceof Map)) {
        return serverScores;
    }

    const selected: DiscoveredMcpServer[] = [];

    for (const family of families) {
        if (family.length === 1) {
            const solo = family[0]!;
            const p = serverScores.get(solo.name) ?? 0;

            if (p >= RECOMMEND_LIMITS.bar) {
                selected.push(solo);
            } else {
                scoreServerTools(scores, solo, p);
            }

            continue;
        }

        const eligible = family
            .map((member) => ({
                member,
                score: serverScores.get(member.name) ?? 0,
                rank:
                    (serverScores.get(member.name) ?? 0) +
                    (preferredServers.has(member.name) ? SAME_HUB_PREFERENCE_MARGIN : 0),
            }))
            .filter((entry) => entry.score >= RECOMMEND_LIMITS.bar)
            .sort(
                (a, b) =>
                    b.rank - a.rank ||
                    b.score - a.score ||
                    a.member.name.localeCompare(b.member.name, "en"),
            );

        const winner = eligible[0]?.member;

        if (winner) {
            selected.push(winner);
        }

        for (const member of family) {
            if (member !== winner) {
                // Superseded same-hub profile: score 0 so Replace cleanly drops duplicate-hub grants.
                scoreServerTools(
                    scores,
                    member,
                    winner
                        ? 0
                        : Math.min(serverScores.get(member.name) ?? 0, RECOMMEND_LIMITS.bar - 0.01),
                );
            }
        }
    }

    return selected;
}

async function recommendMcp(
    app: NadiApp,
    catalogue: Catalogue,
    preferredServers: ReadonlySet<string>,
    model: string,
    score: Score,
): Promise<RecommendResult> {
    if (!app.mcp.isEnabled()) {
        return pending("catalogue");
    }

    const listing = await app.mcp.list();
    const servers: DiscoveredMcpServer[] = [];

    for (const server of listing.servers) {
        if (
            !server.enabled ||
            server.discovery?.state !== "discovered" ||
            !plainName(server.name)
        ) {
            continue;
        }

        const visible = (server.tools ?? []).filter(
            (tool) => tool.exposure !== "hidden" && plainName(tool.name),
        );
        const subgroups = visible.length > 0 ? mcpSubgroupsForServer(server, visible) : [];

        if (subgroups.length === 0) {
            continue;
        }

        servers.push({
            name: server.name,
            origin: originOf(server.url),
            description: (server.description || server.summary || "")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, RECOMMEND_LIMITS.description),
            subgroups,
            toolNames: new Set(visible.map((tool) => tool.name)),
        });
    }

    if (servers.length === 0) {
        return pending("catalogue");
    }

    const scores: Scores = new Map();
    let selectedServers: DiscoveredMcpServer[] | RecommendPending;

    if (preferredServers.size > 0) {
        const connectedServers = servers.filter((server) => preferredServers.has(server.name));

        // Server-first: if the bot's connected server(s) are temporarily undiscovered/empty,
        // never silently fall back to an unconnected server.
        if (connectedServers.length === 0) {
            return pending("catalogue");
        }

        selectedServers = connectedServers;
    } else {
        selectedServers = await selectMcpServers(servers, preferredServers, scores, score);
    }

    if (!Array.isArray(selectedServers)) {
        return pending(selectedServers);
    }

    if (selectedServers.length === 0) {
        return answered(model, scores, []);
    }

    // Step 2: Score subgroups of surviving servers with separate Read (lax) and Write (strict) passes.
    const resolveLocalAlt = localAlternativeResolver(catalogue.installedLocal);
    const subgroups = selectedServers.flatMap((server) => server.subgroups);
    const readCandidates: Candidate[] = [];
    const writeCandidates: Candidate[] = [];
    const subgroupById = new Map<string, McpSubgroup>();
    const localAltById = new Map<string, string>();

    for (const sg of subgroups) {
        subgroupById.set(sg.id, sg);
        const localAlt = resolveLocalAlt(sg);

        if (localAlt) {
            localAltById.set(sg.id, localAlt);
        }

        const safeReadTools = sg.tools.filter((t) => t.access === "read" && !t.destructive);

        if (safeReadTools.length > 0) {
            readCandidates.push({
                id: sg.id,
                state: {
                    server: sg.server,
                    subgroup: sg.label,
                    readTools: safeReadTools.slice(0, MCP_SAMPLE_TOOLS).map((t) => t.name),
                    readCount: safeReadTools.length,
                    writeCount: sg.writeTools.length,
                    ...(localAlt ? { localAlternative: localAlt } : {}),
                },
            });
        }

        const safeWriteTools = sg.tools.filter((t) => t.access === "write" && !t.destructive);

        if (safeWriteTools.length > 0) {
            writeCandidates.push({
                id: sg.id,
                state: {
                    server: sg.server,
                    subgroup: sg.label,
                    writeTools: safeWriteTools.slice(0, MCP_SAMPLE_TOOLS).map((t) => t.name),
                    writeCount: safeWriteTools.length,
                    ...(localAlt ? { localAlternative: localAlt } : {}),
                },
            });
        }
    }

    const [readScores, writeScores] = await Promise.all([
        score(
            "mcpReadSubgroups",
            readCandidates,
            (id) => {
                const sg = subgroupById.get(id)!;
                const alt = localAltById.get(id);

                return `Would this bot benefit from read access to MCP subgroup "${sg.label}" on "${sg.server}"${alt ? ` (note: ${alt} is already available locally)` : ""}?`;
            },
            YES_NO_MCP_READ,
        ),
        score(
            "mcpWriteSubgroups",
            writeCandidates,
            (id) => {
                const sg = subgroupById.get(id)!;

                return `Does this bot's role and instructions clearly require WRITE/MUTATE access to MCP subgroup "${sg.label}" on "${sg.server}"?`;
            },
            YES_NO_MCP_WRITE,
        ),
    ]);

    if (!(readScores instanceof Map)) {
        return pending(readScores);
    }

    if (!(writeScores instanceof Map)) {
        return pending(writeScores);
    }

    const picked = new Set<string>();

    for (const sg of subgroups) {
        const readP = readScores.get(sg.id);
        const writeP = writeScores.get(sg.id);

        for (const tool of sg.tools) {
            // Destructive/publish MCP tools are left completely unassessed: never auto-equipped,
            // never spammed as optional removals, and never revoked by Replace when granted explicitly.
            if (tool.destructive) {
                continue;
            }

            if (tool.access === "read") {
                const p = readP ?? 0;

                scores.set(tool.key, p);

                if (p >= RECOMMEND_LIMITS.bar) {
                    picked.add(tool.key);
                }
            } else {
                const p = writeP ?? 0;
                const readRejected = readP !== undefined && readP < RECOMMEND_LIMITS.removalBar;

                scores.set(tool.key, readRejected ? Math.min(p, readP) : p);

                if (!readRejected && p >= RECOMMEND_LIMITS.mcpWriteBar) {
                    picked.add(tool.key);
                }
            }
        }
    }

    const picks = [...picked].sort(
        (left, right) =>
            (scores.get(right) ?? 0) - (scores.get(left) ?? 0) || (left < right ? -1 : 1),
    );

    return answered(model, scores, picks);
}

export async function recommend(
    app: NadiApp,
    user: User,
    id: ConversationId,
    body: unknown,
): Promise<RecommendResult | RecommendAllResult> {
    const { tab, model, revision } = parseRequest(body);
    const { bot, subject } = await subjectOf(app, user, id);
    const defaults = await app.toolPolicies.skillDefaults(bot);
    const current = defaults.revision;

    if (typeof revision === "string" && typeof current === "string" && revision !== current) {
        throw new HttpError(
            409,
            "The agent file changed while this sheet was open. Reload file to edit the latest revision.",
        );
    }

    const stop = slotCheck(app, model);

    if (stop !== undefined) {
        return pending(stop);
    }

    const preferredServers = preferredServersFrom(defaults.mcpGrants);

    if (tab === "all") {
        const parallelScore = scorer(app, model, subject, RECOMMEND_LIMITS.parallelChunks);
        const [folders, catalogue] = await Promise.all([
            app.skillFoldersOf(id),
            app.toolPolicies.groups(user),
        ]);
        const [skills, toolsRaw, extensionsRaw, mcp] = await Promise.all([
            recommendSkills(app, bot, subject, app.cwdOf(id), folders, model, parallelScore),
            recommendTools(catalogue, model, parallelScore),
            recommendExtensions(catalogue, model, parallelScore),
            recommendMcp(app, catalogue, preferredServers, model, parallelScore),
        ]);
        const savedTools =
            toolsRaw.status === "answered" || extensionsRaw.status === "answered"
                ? await app.toolPolicies.originalTools(id, bot)
                : undefined;
        const tools =
            toolsRaw.status === "answered" ? { ...toolsRaw, saved: savedTools } : toolsRaw;
        const extensions =
            extensionsRaw.status === "answered"
                ? { ...extensionsRaw, saved: savedTools }
                : extensionsRaw;

        return { status: "answered", model, skills, tools, extensions, mcp };
    }

    const score = scorer(app, model, subject, 1);

    if (tab === "skills") {
        return recommendSkills(
            app,
            bot,
            subject,
            app.cwdOf(id),
            await app.skillFoldersOf(id),
            model,
            score,
        );
    }

    const catalogue = await app.toolPolicies.groups(user);

    if (tab === "mcp") {
        return recommendMcp(app, catalogue, preferredServers, model, score);
    }

    if (tab === "extensions") {
        const result = await recommendExtensions(catalogue, model, score);

        return result.status === "answered"
            ? { ...result, saved: await app.toolPolicies.originalTools(id, bot) }
            : result;
    }

    const result = await recommendTools(catalogue, model, score);

    return result.status === "answered"
        ? { ...result, saved: await app.toolPolicies.originalTools(id, bot) }
        : result;
}
