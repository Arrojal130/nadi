import { BlockList, isIP } from "node:net";
import { validateMcpServerConfig, type McpHttpServerConfig } from "@earendil-works/pi-mcp";
import { HttpError } from "../../runtime/errors.ts";
import { isPublicAddress } from "../../access/public-fetch.ts";

export const MCP_FILE = "nadi-mcp.ts";
export const MAX_SERVERS = 32;
export const MCP_EXPOSURES = ["direct", "codemode", "deferred", "hidden"] as const;
export type McpExposure = (typeof MCP_EXPOSURES)[number];

export type McpServer = Pick<McpHttpServerConfig, "url"> & {
    name: string;
    enabled: boolean;
    timeout: number;
    generation: number;
    description?: string;
    exposure?: McpExposure;
    toolExposure?: Record<string, McpExposure>;
    /** Optional owner access overrides (`"read"` or `"write"`) by exact tool name or glob. */
    toolAccess?: Record<string, "read" | "write">;
    /** Optional owner custom subgroup definitions: subgroup display label -> tool globs. */
    subgroups?: Record<string, string[]>;
    requireApproval?: boolean;
};

type Binding = { address: string; bearerEnv?: string };
export type Bindings = ReadonlyMap<string, Binding> | undefined;
const SCHEMES = new Set(["https:", "http:"]);

function endpoint(value: unknown): URL | undefined {
    if (typeof value !== "string" || value.length > 2048 || !URL.canParse(value)) {
        return undefined;
    }

    const url = new URL(value);

    if (
        !SCHEMES.has(url.protocol) ||
        url.hostname.includes("*") ||
        url.username ||
        url.password ||
        /[?#]/.test(url.href)
    ) {
        return undefined;
    }

    return url;
}

export function canonicalAddress(address: string): string | undefined {
    if (isIP(address) === 4) {
        return address;
    }

    if (isIP(address) === 6 && !address.includes("%")) {
        return new URL(`http://[${address}]/`).hostname.slice(1, -1);
    }

    return undefined;
}

const forbidden = new BlockList();

forbidden.addAddress("100.100.100.200");
forbidden.addAddress("168.63.129.16");
forbidden.addAddress("fd00:ec2::254", "ipv6");

const privateRanges = new BlockList();

privateRanges.addSubnet("10.0.0.0", 8);
privateRanges.addSubnet("100.64.0.0", 10);
privateRanges.addSubnet("127.0.0.0", 8);
privateRanges.addSubnet("172.16.0.0", 12);
privateRanges.addSubnet("192.168.0.0", 16);
privateRanges.addSubnet("fc00::", 7, "ipv6");
privateRanges.addAddress("::1", "ipv6");

export function publicMcpAddress(address: string): boolean {
    return (
        isPublicAddress(address) && !forbidden.check(address, isIP(address) === 4 ? "ipv4" : "ipv6")
    );
}

function binding(raw: unknown): [string, Binding] | undefined {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        return undefined;
    }

    const { url: value, address: literal, bearerEnv, ...extra } = raw as Record<string, unknown>;
    const url = endpoint(value);
    const address = typeof literal === "string" ? canonicalAddress(literal) : undefined;

    if (url === undefined || address === undefined || Object.keys(extra).length !== 0) {
        return undefined;
    }

    const family = isIP(address) === 4 ? "ipv4" : "ipv6";

    if (!privateRanges.check(address, family) || forbidden.check(address, family)) {
        return undefined;
    }

    if (bearerEnv === undefined) {
        return [url.href, { address }];
    }

    if (
        url.protocol === "https:" &&
        typeof bearerEnv === "string" &&
        /^[A-Z_][A-Z0-9_]*$/.test(bearerEnv)
    ) {
        return [url.href, { address, bearerEnv }];
    }

    return undefined;
}

/** No partial grants: a malformed or ambiguous operator configuration disables discovery. */
export function mcpBindings(value: string | undefined): Bindings {
    const bindings = new Map<string, Binding>();
    let rows: unknown;

    try {
        rows = JSON.parse(value ?? "[]");
    } catch {
        return undefined;
    }

    if (!Array.isArray(rows) || rows.length > MAX_SERVERS) {
        return undefined;
    }

    for (const row of rows) {
        const entry = binding(row);

        if (entry === undefined || bindings.has(entry[0])) {
            return undefined;
        }

        bindings.set(...entry);
    }

    return bindings;
}

export function validateServer(body: Readonly<Record<string, unknown>>, bindings: Bindings) {
    const {
        name,
        url,
        enabled,
        timeout,
        generation: _generation,
        description,
        exposure,
        toolExposure,
        toolAccess,
        subgroups,
        requireApproval,
        ...extra
    } = body;
    const options = validateOptions({
        description,
        exposure,
        toolExposure,
        toolAccess,
        subgroups,
        requireApproval,
    });

    if (typeof name !== "string" || name.length > 48 || Object.keys(extra).length !== 0) {
        throw new HttpError(400, "Enter a valid MCP server name and settings.");
    }

    const parsed = validateMcpServerConfig(name, { url, enabled, timeout });
    const address = endpoint(url);

    if (parsed.kind !== "http" || address === undefined) {
        throw new HttpError(
            400,
            "Use a valid name and HTTP(S) endpoint without credentials, query or fragment.",
        );
    }

    const seconds = parsed.config.timeout ?? 60;

    if (!Number.isInteger(seconds) || seconds > 60) {
        throw new HttpError(400, "Timeout must be a whole number from 1 to 60 seconds.");
    }

    if (address.protocol === "http:" && !bindings?.has(address.href)) {
        throw new HttpError(
            400,
            "HTTPS is required unless the operator explicitly allows this HTTP endpoint.",
        );
    }

    return {
        name,
        url: address.href,
        enabled: parsed.config.enabled ?? true,
        timeout: seconds,
        ...options,
    };
}

const isExposure = (value: unknown): value is McpExposure =>
    MCP_EXPOSURES.some((mode) => mode === value);

function validPatternMap<T>(
    value: unknown,
    max: number,
    validValue: (item: unknown) => item is T,
): value is Record<string, T> | undefined {
    if (value === undefined) {
        return true;
    }

    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }

    const entries = Object.entries(value);

    return (
        entries.length <= max &&
        entries.every(
            ([pattern, mode]) => /^[A-Za-z0-9_.*-]{1,128}$/.test(pattern) && validValue(mode),
        )
    );
}

const isAccess = (value: unknown): value is "read" | "write" =>
    value === "read" || value === "write";

function validSubgroups(value: unknown): value is McpServer["subgroups"] {
    if (value === undefined) {
        return true;
    }

    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }

    const entries = Object.entries(value);

    return (
        entries.length <= 32 &&
        entries.every(
            ([label, patterns]) =>
                label.trim().length > 0 &&
                label.length <= 48 &&
                Array.isArray(patterns) &&
                patterns.length > 0 &&
                patterns.length <= 32 &&
                patterns.every(
                    (pattern) =>
                        typeof pattern === "string" && /^[A-Za-z0-9_.*-]{1,128}$/.test(pattern),
                ),
        )
    );
}

function validateOptions({
    description,
    exposure,
    toolExposure,
    toolAccess,
    subgroups,
    requireApproval,
}: Readonly<Record<string, unknown>>) {
    if (
        (description !== undefined &&
            (typeof description !== "string" || description.length > 250)) ||
        (exposure !== undefined && !isExposure(exposure)) ||
        !validPatternMap(toolExposure, 64, isExposure) ||
        !validPatternMap(toolAccess, 128, isAccess) ||
        !validSubgroups(subgroups) ||
        (requireApproval !== undefined && typeof requireApproval !== "boolean")
    ) {
        throw new HttpError(
            400,
            "Invalid MCP description, exposure, overrides, subgroups or approval setting.",
        );
    }

    return {
        ...(description === undefined ? {} : { description }),
        ...(exposure === undefined ? {} : { exposure }),
        ...(toolExposure === undefined ? {} : { toolExposure }),
        ...(toolAccess === undefined ? {} : { toolAccess }),
        ...(subgroups === undefined ? {} : { subgroups }),
        ...(requireApproval === undefined ? {} : { requireApproval }),
    };
}
