/**
 * Compact capability summaries shared by the `bots` agent tool (~10-15 tokens/bot)
 * and Bot Home's 1-line clickable capability bar (zero extra HTTP calls).
 */
import { basename } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { BotPoliciesDoc, type BotPolicies } from "../../storage/docs.ts";
import type { BotProfile } from "../bots/bots.ts";
import { matchMcpGrants } from "../mcp/grants.ts";
import { mcpSubgroupsForListing } from "../mcp/subgroups.ts";
import { skillSelection } from "../skills/skill-policy.ts";
import { SYSTEM, type BotSystemCapabilities, type BotToolPolicy } from "./policy-types.ts";
import { readTemplates, type TemplateRecipe } from "./tool-templates.ts";

type McpListing = Awaited<ReturnType<NadiApp["mcp"]["list"]>>;

export type McpAccessMode = "r" | "w" | "rw";

export type BotCapabilitySummary = {
    place: "host" | "computer";
    placeLabel: string;
    kit?: string;
    kitLabel?: string;
    toolCount: number | null;
    defaultTools: boolean;
    mcp: { id: string; label: string; access: McpAccessMode }[];
    skillsMode: "all" | "allow" | "deny";
    skillsCount: number | null;
    skillsLabel: string;
    system: (keyof BotSystemCapabilities)[];
    /** Token-budgeted one-line summary for agent prompts (~10-15 tokens). */
    agentTag: string;
};

export type CapabilitySummaryContext = {
    policies: BotPolicies;
    mcpListing: McpListing;
    templates: ReadonlyMap<string, TemplateRecipe>;
};

const SYSTEM_KEYS = Object.keys(SYSTEM) as (keyof BotSystemCapabilities)[];

/** Load shared snapshots once when summarizing multiple bots (e.g. `bots` tool). */
export async function loadCapabilitySummaryContext(
    app: NadiApp,
): Promise<CapabilitySummaryContext> {
    const [policies, mcpListing] = await Promise.all([
        app.harness.snapshot(BotPoliciesDoc, context),
        app.mcp.isEnabled()
            ? app.mcp.list()
            : Promise.resolve({ codemodeOff: false, servers: [] } as McpListing),
    ]);
    const templates = readTemplates(app.home).templates;

    return {
        policies: policies ?? { bots: {} },
        mcpListing,
        templates,
    };
}

function mcpGrantsOf(policy: BotToolPolicy | undefined): string[] {
    return policy?.override?.mcp ?? policy?.file?.mcp ?? [];
}

function systemFlagsOf(policy: BotToolPolicy | undefined, bot: BotProfile) {
    const out: (keyof BotSystemCapabilities)[] = [];

    for (const key of SYSTEM_KEYS) {
        if (key === "desktop" && bot.kind !== "computer") {
            continue;
        }

        const value =
            policy?.override?.system?.[key] ??
            policy?.file?.system?.[key] ??
            (key === "mail" && bot.main === true);

        if (value === true) {
            out.push(key);
        }
    }

    return out;
}

export async function summarizeBotCapabilities(
    app: NadiApp,
    bot: BotProfile,
    id: ConversationId,
    shared?: CapabilitySummaryContext,
): Promise<BotCapabilitySummary> {
    const ctx = shared ?? (await loadCapabilitySummaryContext(app));
    const policy = ctx.policies.bots[bot.id];
    const agent = await app.agentState(id);
    const onHost = app.onHost(id);
    const cwd = app.cwdOf(id);
    const folderName = basename(cwd) || cwd;
    const place: "host" | "computer" = onHost ? "host" : "computer";
    const placeLabel = onHost ? `Host · ${folderName}` : "Computer";

    const kit = policy?.template;
    const kitLabel = kit === undefined ? undefined : (ctx.templates.get(kit)?.label ?? kit);

    const agentTools = agent?.tools;
    const defaultTools = !Array.isArray(agentTools);
    const toolCount = Array.isArray(agentTools)
        ? agentTools.filter((name) => typeof name === "string" && !name.startsWith("mcp__")).length
        : null;

    // Resolve active MCP subgroups and read/write badge.
    const grants = mcpGrantsOf(policy);
    const mcp: BotCapabilitySummary["mcp"] = [];

    if (grants.length > 0 && ctx.mcpListing.servers.length > 0) {
        for (const group of mcpSubgroupsForListing(ctx.mcpListing)) {
            let hasRead = false;
            let hasWrite = false;

            for (const toolName of group.readTools) {
                if (matchMcpGrants(grants, group.server, toolName)) {
                    hasRead = true;
                    break;
                }
            }

            for (const toolName of group.writeTools) {
                if (matchMcpGrants(grants, group.server, toolName)) {
                    hasWrite = true;
                    break;
                }
            }

            if (hasRead || hasWrite) {
                mcp.push({
                    id: group.id,
                    label: group.label,
                    access: hasRead && hasWrite ? "rw" : hasWrite ? "w" : "r",
                });
            }
        }
    }

    // Resolve skills mode/count from effective policy (override > file > bound agent file).
    const fileSkills = bot.main ? undefined : app.bots.boundAgentFile(bot)?.toolSelection;
    const skillSource = policy?.override ?? policy?.file ?? fileSkills;
    const selectedSkills = skillSelection(skillSource);
    let skillsMode: "all" | "allow" | "deny" = "all";
    let skillsCount: number | null = null;
    let skillsLabel = "all";

    if (Array.isArray(selectedSkills)) {
        skillsMode = "allow";
        skillsCount = selectedSkills.length;
        skillsLabel = String(selectedSkills.length);
    } else if (selectedSkills !== undefined && "exclude" in selectedSkills) {
        skillsMode = "deny";
        skillsCount = selectedSkills.exclude.length;
        skillsLabel =
            selectedSkills.exclude.length === 0 ? "all" : `all-${selectedSkills.exclude.length}`;
    }

    const system = systemFlagsOf(policy, bot);

    // Build crisp, token-budgeted tag (~10-15 tokens).
    const parts: string[] = [onHost ? `host(${folderName})` : "computer"];

    if (kit !== undefined) {
        parts.push(toolCount !== null ? `kit:${kit}(${toolCount}t)` : `kit:${kit}`);
    } else if (toolCount !== null) {
        parts.push(`tools:${toolCount}`);
    } else {
        parts.push("tools:default");
    }

    if (mcp.length > 0) {
        const shown = mcp.slice(0, 4).map((g) => `${g.label}(${g.access})`);
        const extra = mcp.length > 4 ? `+${mcp.length - 4}` : "";

        parts.push(`mcp:${shown.join(",")}${extra}`);
    }

    parts.push(`skills:${skillsLabel}`);

    return {
        place,
        placeLabel,
        ...(kit !== undefined ? { kit, kitLabel } : {}),
        toolCount,
        defaultTools,
        mcp,
        skillsMode,
        skillsCount,
        skillsLabel,
        system,
        agentTag: parts.join(" · "),
    };
}
