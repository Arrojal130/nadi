/**
 * MCP read/write access classification (3-tier: manual override -> MCP annotations -> name heuristic)
 * and flat virtual MCP subgroups for Hub servers (e.g. `mcphub`) vs standalone MCP servers.
 *
 * Compiles down to Nadi's existing `server`, `server:glob`, and `!server:exact` grant syntax —
 * zero stored-data migration required.
 */
import type { McpExposure, McpServer } from "./config.ts";
import { matchToolOverride, toolMatcher } from "./grants.ts";

export type McpToolAccess = "read" | "write";

export type McpToolMeta = {
    name: string;
    exposure: McpExposure;
    access?: McpToolAccess;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
};

export type McpSubgroupTool = {
    key: string;
    server: string;
    name: string;
    exposure: McpExposure;
    access: McpToolAccess;
    destructive?: boolean;
};

export type McpSubgroup = {
    /** Stable identifier: `server` for standalone servers, `server/slug` for hub/custom subgroups. */
    id: string;
    server: string;
    label: string;
    viaHub: boolean;
    /** Grant pattern covering the whole subgroup (`server` or `server:prefix-*`), if a single glob covers it. */
    glob?: string;
    tools: McpSubgroupTool[];
    readTools: string[];
    writeTools: string[];
};

const WRITE_VERBS = new Set([
    "create",
    "delete",
    "del",
    "rm",
    "remove",
    "update",
    "upsert",
    "write",
    "edit",
    "patch",
    "move",
    "mv",
    "rename",
    "insert",
    "append",
    "add",
    "set",
    "put",
    "post",
    "publish",
    "unpublish",
    "deploy",
    "upload",
    "stage",
    "click",
    "type",
    "press",
    "select",
    "navigate",
    "scroll",
    "back",
    "forward",
    "refresh",
    "close",
    "open",
    "viewport",
    "ops",
    "plan",
    "send",
    "exec",
    "execute",
    "eval",
    "buy",
    "sell",
    "order",
    "cancel",
    "submit",
    "mutate",
    "restart",
    "kill",
    "stop",
    "start",
    "trigger",
    "approve",
    "deny",
    "grant",
    "revoke",
    "save",
    "clear",
    "reset",
    "drop",
    "archive",
    "unarchive",
    "restore",
    "merge",
    "push",
    "commit",
    "sync",
    "import",
    "install",
    "uninstall",
]);

const READ_VERBS = new Set([
    "get",
    "list",
    "read",
    "search",
    "find",
    "query",
    "inspect",
    "describe",
    "info",
    "status",
    "health",
    "profiles",
    "profile",
    "check",
    "view",
    "fetch",
    "lookup",
    "latest",
    "snapshot",
    "screenshot",
    "links",
    "images",
    "extract",
    "context",
    "calendar",
    "clock",
    "news",
    "bars",
    "quotes",
    "quote",
    "trades",
    "trade",
    "chain",
    "movers",
    "actions",
    "values",
    "analyze",
    "report",
    "funnel",
    "realtime",
    "wikilinks",
    "frontmatter",
    "periodic",
    "diff",
    "log",
    "logs",
    "history",
    "count",
    "stats",
    "summary",
    "explain",
    "validate",
    "preview",
    "schema",
    "version",
    "ping",
    "who",
    "whoami",
]);

function splitNamespace(
    name: string,
): { prefix: string; sep: "__" | "-"; action: string } | undefined {
    const dunder = name.lastIndexOf("__");

    if (dunder > 0 && dunder + 2 < name.length) {
        return { prefix: name.slice(0, dunder), sep: "__", action: name.slice(dunder + 2) };
    }

    const dash = name.lastIndexOf("-");

    if (dash > 0 && dash + 1 < name.length) {
        return { prefix: name.slice(0, dash), sep: "-", action: name.slice(dash + 1) };
    }

    return undefined;
}

const DESTRUCTIVE_VERBS = new Set([
    "publish",
    "unpublish",
    "deploy",
    "delete",
    "del",
    "rm",
    "remove",
    "drop",
    "destroy",
    "purge",
    "kill",
    "reset",
    "revoke",
]);

/** High-blast-radius destructive or publishing MCP tools that Auto-equip never silently grants. */
export function isDestructiveMcpTool(tool: Pick<McpToolMeta, "name" | "destructiveHint">): boolean {
    if (tool.destructiveHint === true) {
        return true;
    }

    const stripped = tool.name.replace(/^legacy-/i, "");
    const tokens = stripped
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .toLowerCase()
        .split(/[._-]+/)
        .filter(Boolean);

    return tokens.some((token) => DESTRUCTIVE_VERBS.has(token));
}

function classifyByAnnotationsOrName(
    tool: Pick<McpToolMeta, "name" | "readOnlyHint" | "destructiveHint">,
): McpToolAccess {
    if (tool.destructiveHint === true) {
        return "write";
    }

    if (tool.readOnlyHint === true) {
        return "read";
    }

    if (tool.readOnlyHint === false) {
        return "write";
    }

    const action = splitNamespace(tool.name)?.action ?? tool.name;
    // Split camelCase BEFORE lowercasing so `getNotes` -> `["get", "notes"]`.
    const tokens = action
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .toLowerCase()
        .split(/[._-]+/)
        .filter(Boolean);

    if (tokens.length === 0) {
        return "write";
    }

    if (tokens.some((token) => WRITE_VERBS.has(token))) {
        return "write";
    }

    if (tokens.some((token) => READ_VERBS.has(token))) {
        return "read";
    }

    return "write";
}

/** Pre-compile `server.toolAccess` wildcard matchers once per server for fast batch classification. */
export function accessClassifierForServer(
    server: Pick<McpServer, "toolAccess">,
): (tool: Pick<McpToolMeta, "name" | "readOnlyHint" | "destructiveHint">) => McpToolAccess {
    const overrides = server.toolAccess;

    if (overrides === undefined) {
        return classifyByAnnotationsOrName;
    }

    const wildcards = Object.entries(overrides)
        .filter(([pattern]) => pattern.includes("*"))
        .map(([pattern, mode]) => ({ match: toolMatcher(pattern), mode }));

    return (tool) => {
        if (Object.hasOwn(overrides, tool.name)) {
            return overrides[tool.name]!;
        }

        const matched = wildcards.find((entry) => entry.match(tool.name));

        return matched === undefined ? classifyByAnnotationsOrName(tool) : matched.mode;
    };
}

/**
 * Classify a single MCP tool as `"read"` or `"write"` using 3 tiers:
 * 1. Explicit owner override in `server.toolAccess` (exact name, then glob).
 * 2. MCP server `annotations` (`destructiveHint`, `readOnlyHint`).
 * 3. Conservative action-name heuristic (ambiguous defaults to `"write"`).
 */
export function accessForMcpTool(
    server: Pick<McpServer, "toolAccess">,
    tool: Pick<McpToolMeta, "name" | "readOnlyHint" | "destructiveHint">,
): McpToolAccess {
    return matchToolOverride(server.toolAccess, tool.name) ?? classifyByAnnotationsOrName(tool);
}

function cleanHubLabel(prefix: string, serverName?: string): string {
    let stripped = prefix.replace(/^legacy-/i, "");
    const serverDash = serverName?.indexOf("-") ?? -1;

    if (serverDash > 0 && serverName !== undefined) {
        const lead = serverName.slice(0, serverDash + 1).toLowerCase();

        if (stripped.toLowerCase().startsWith(lead)) {
            stripped = stripped.slice(lead.length);
        }
    }

    return stripped.length > 0 ? stripped : prefix;
}

function hubBucketEntry(
    compound: string,
    bucket: { sep: "__" | "-"; tools: McpSubgroupTool[] },
    serverName: string,
) {
    const prefix = compound.slice(0, compound.lastIndexOf("\0"));

    return {
        prefix,
        sep: bucket.sep,
        tools: bucket.tools,
        clean: cleanHubLabel(prefix, serverName),
    };
}

function uniqueId(usedIds: Set<string>, base: string, fallback?: string): string {
    if (!usedIds.has(base)) {
        usedIds.add(base);

        return base;
    }

    if (fallback !== undefined && !usedIds.has(fallback)) {
        usedIds.add(fallback);

        return fallback;
    }

    for (let n = 2; ; n++) {
        const candidate = `${base}-${n}`;

        if (!usedIds.has(candidate)) {
            usedIds.add(candidate);

            return candidate;
        }
    }
}

function buildSubgroup(
    id: string,
    server: string,
    label: string,
    viaHub: boolean,
    glob: string | undefined,
    tools: McpSubgroupTool[],
): McpSubgroup {
    const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name, "en"));

    return {
        id,
        server,
        label,
        viaHub,
        ...(glob === undefined ? {} : { glob }),
        tools: sorted,
        readTools: sorted.filter((item) => item.access === "read").map((item) => item.key),
        writeTools: sorted.filter((item) => item.access === "write").map((item) => item.key),
    };
}

/**
 * Group an MCP server's visible tools into flat virtual subgroups:
 * - Reuses precomputed `tool.access` when present (avoiding redundant glob compilation).
 * - Custom `server.subgroups` rules always win first.
 * - Hub servers (4+ tools splitting into 2+ namespaces with at least one multi-tool namespace)
 *   split into flat virtual subgroups (e.g. `mcphub/notes`, `mcphub/memory`).
 * - Standalone servers remain a single flat group (`github`).
 */
export function mcpSubgroupsForServer(
    server: Pick<McpServer, "name" | "toolAccess" | "subgroups">,
    rawTools: readonly McpToolMeta[],
): McpSubgroup[] {
    const classify = accessClassifierForServer(server);
    const visible: McpSubgroupTool[] = rawTools
        .filter((tool) => tool.exposure !== "hidden")
        .map((tool) => {
            const access = tool.access ?? classify(tool);
            const destructive = isDestructiveMcpTool(tool);

            return {
                key: `${server.name}:${tool.name}`,
                server: server.name,
                name: tool.name,
                exposure: tool.exposure,
                access,
                ...(destructive ? { destructive: true } : {}),
            };
        });

    if (visible.length === 0) {
        return [];
    }

    const result: McpSubgroup[] = [];
    const usedIds = new Set<string>();
    const claimed = new Set<string>();

    // 1. Owner-configured custom subgroups on this server.
    for (const [label, patterns] of Object.entries(server.subgroups ?? {})) {
        const matchers = patterns.map((pattern) => toolMatcher(pattern));
        const matched = visible.filter(
            (tool) => !claimed.has(tool.name) && matchers.some((match) => match(tool.name)),
        );

        if (matched.length === 0) {
            continue;
        }

        for (const tool of matched) {
            claimed.add(tool.name);
        }

        const slug = label
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, "-")
            .replace(/^-+|-+$/g, "");
        const singleGlob =
            patterns.length === 1 && patterns[0]!.includes("*")
                ? `${server.name}:${patterns[0]}`
                : undefined;

        result.push(
            buildSubgroup(
                uniqueId(usedIds, `${server.name}/${slug || label}`),
                server.name,
                label,
                true,
                singleGlob,
                matched,
            ),
        );
    }

    const remaining = visible.filter((tool) => !claimed.has(tool.name));

    if (remaining.length === 0) {
        return result.sort((a, b) => a.label.localeCompare(b.label, "en"));
    }

    // 2. Auto-detect Hub servers by namespace prefix clustering.
    const buckets = new Map<string, { sep: "__" | "-"; tools: McpSubgroupTool[] }>();
    const unprefixed: McpSubgroupTool[] = [];

    for (const tool of remaining) {
        const split = splitNamespace(tool.name);

        if (split === undefined) {
            unprefixed.push(tool);
            continue;
        }

        const key = `${split.prefix}\0${split.sep}`;
        const existing = buckets.get(key);

        if (existing) {
            existing.tools.push(tool);
        } else {
            buckets.set(key, { sep: split.sep, tools: [tool] });
        }
    }

    const prefixedCount = remaining.length - unprefixed.length;
    const hasMultiToolCluster = [...buckets.values()].some((bucket) => bucket.tools.length >= 2);
    const isHub =
        result.length > 0 ||
        (remaining.length >= 4 &&
            buckets.size >= 2 &&
            hasMultiToolCluster &&
            prefixedCount / remaining.length >= 0.7);

    if (!isHub) {
        result.push(
            buildSubgroup(
                uniqueId(usedIds, server.name),
                server.name,
                server.name,
                false,
                server.name,
                remaining,
            ),
        );

        return result.sort((a, b) => a.label.localeCompare(b.label, "en"));
    }

    // Demote singleton plain-hyphen tools (e.g. `single-tool` with no underscore action and single-word prefix) to `other`.
    for (const [compound, bucket] of [...buckets.entries()]) {
        if (bucket.tools.length === 1) {
            const prefix = compound.slice(0, compound.lastIndexOf("\0"));
            const tool = bucket.tools[0]!;
            const action = splitNamespace(tool.name)?.action ?? tool.name;

            if (!prefix.includes("-") && !action.includes("_")) {
                unprefixed.push(tool);
                buckets.delete(compound);
            }
        }
    }

    // Compute collision-free clean labels for hub prefixes.
    const entries = [...buckets.entries()].map(([compound, bucket]) =>
        hubBucketEntry(compound, bucket, server.name),
    );
    const cleanCounts = new Map<string, number>();

    for (const entry of entries) {
        cleanCounts.set(entry.clean, (cleanCounts.get(entry.clean) ?? 0) + 1);
    }

    for (const entry of entries) {
        const label = (cleanCounts.get(entry.clean) ?? 0) === 1 ? entry.clean : entry.prefix;
        const id = uniqueId(usedIds, `${server.name}/${label}`, `${server.name}/${entry.prefix}`);

        result.push(
            buildSubgroup(
                id,
                server.name,
                label,
                true,
                `${server.name}:${entry.prefix}${entry.sep}*`,
                entry.tools,
            ),
        );
    }

    if (unprefixed.length > 0) {
        result.push(
            buildSubgroup(
                uniqueId(usedIds, `${server.name}/other`),
                server.name,
                `${server.name} (other)`,
                true,
                undefined,
                unprefixed,
            ),
        );
    }

    return result.sort((a, b) => a.label.localeCompare(b.label, "en"));
}

/** Shared flat virtual subgroup listing across all enabled discovered MCP servers. */
export function mcpSubgroupsForListing(listing: {
    servers: readonly (Pick<McpServer, "name" | "enabled" | "toolAccess" | "subgroups"> & {
        discovery?: { state: string };
        tools?: readonly McpToolMeta[];
    })[];
}): McpSubgroup[] {
    return listing.servers
        .filter((server) => server.enabled && server.discovery?.state === "discovered")
        .flatMap((server) => mcpSubgroupsForServer(server, server.tools ?? []))
        .sort((a, b) => a.label.localeCompare(b.label, "en"));
}
