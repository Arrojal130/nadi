import { createHash } from "node:crypto";
import type { JsonValue } from "@earendil-works/chord/json";
import { mcpServerSummary, type Tool } from "@earendil-works/pi-mcp";
import { HttpError } from "../../runtime/errors.ts";
import { defang } from "../../sessions/runs/fence.ts";
import { csvOrList } from "../../runtime/selection-list.ts";
import type { McpExposure, McpServer } from "./config.ts";

const MCP_GRANT = /^[A-Za-z0-9_-]+(?::[^:\s]+)?$/;
const MCP_DENY = /^![A-Za-z0-9_-]+:[A-Za-z0-9_.-]{1,128}$/;

export const isMcpDeny = (entry: string) => MCP_DENY.test(entry);
export const deniesMcpTool = (entries: readonly string[] = [], server: string, tool: string) =>
    entries.includes(`!${server}:${tool}`);

export function parseMcpEntries(value: unknown): string[] {
    const entries = csvOrList(value);

    if (
        !Array.isArray(entries) ||
        !entries.every(
            (entry) => typeof entry === "string" && (MCP_GRANT.test(entry) || isMcpDeny(entry)),
        )
    ) {
        throw new HttpError(
            400,
            "mcp must contain server, server:tool-glob or !server:exact-tool entries. Use [] for none.",
        );
    }

    return [...new Set<string>(entries)];
}

// Glob matcher: only '*' is special. Coalesce adjacent stars and bound catalog names.
export function toolMatcher(pattern: string) {
    const [first = "", ...literals] = pattern.split(/\*+/);
    const last = literals.pop();

    // Match literals left to right rather than backtracking across many wildcards.
    return (name: string) => {
        if (last === undefined) {
            return name === first;
        }

        if (
            !name.startsWith(first) ||
            !name.endsWith(last) ||
            first.length + last.length > name.length
        ) {
            return false;
        }

        let from = first.length;
        const end = name.length - last.length;

        for (const literal of literals) {
            const index = name.indexOf(literal, from);

            if (index < 0 || index + literal.length > end) {
                return false;
            }

            from = index + literal.length;
        }

        return true;
    };
}

/** Exact-then-wildcard override lookup shared by `exposureForTool` and `accessForMcpTool`. */
export function matchToolOverride<T>(
    overrides: Readonly<Record<string, T>> | undefined,
    rawToolName: string,
): T | undefined {
    if (overrides === undefined) {
        return undefined;
    }

    if (Object.hasOwn(overrides, rawToolName)) {
        return overrides[rawToolName];
    }

    return Object.entries(overrides).find(
        ([pattern]) => pattern.includes("*") && toolMatcher(pattern)(rawToolName),
    )?.[1];
}

export function exposureForTool(server: McpServer, rawToolName: string): McpExposure {
    return matchToolOverride(server.toolExposure, rawToolName) ?? server.exposure ?? "codemode";
}

export function matchMcpGrants(entries: readonly string[] = [], server: string, tool?: string) {
    if (tool !== undefined && deniesMcpTool(entries, server, tool)) {
        return false;
    }

    return entries.some((entry) => {
        const [name, glob] = entry.split(":");

        return (
            name === server && (tool === undefined || glob === undefined || toolMatcher(glob)(tool))
        );
    });
}

export function redactSecrets(text: string, secrets: readonly string[]) {
    return secrets.reduce((out, secret) => out.split(secret).join("[redacted]"), text);
}

export function scrubValue<T>(value: T, secrets: readonly string[]): T {
    if (typeof value === "string") {
        return redactSecrets(value, secrets) as T;
    }

    if (Array.isArray(value)) {
        return value.map((item) => scrubValue(item, secrets)) as T;
    }

    if (object(value)) {
        return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [
                redactSecrets(key, secrets),
                scrubValue(item, secrets),
            ]),
        ) as T;
    }

    return value;
}

type JsonObject = Record<string, JsonValue>;

// Keep regex patterns and defaults out (ReDoS/untrusted defaults on MCP schemas), while preserving safe bounds.
const scalarKeys = new Set([
    "type",
    "title",
    "description",
    "enum",
    "const",
    "required",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
    "uniqueItems",
    "minProperties",
    "maxProperties",
]);
const safeFormats = new Set([
    "date",
    "date-time",
    "duration",
    "email",
    "hostname",
    "idn-email",
    "idn-hostname",
    "ipv4",
    "ipv6",
    "iri",
    "iri-reference",
    "json-pointer",
    "json-pointer-uri-fragment",
    "relative-json-pointer",
    "time",
    "uri",
    "uri-reference",
    "uri-template",
    "url",
    "uuid",
]);
const children = new Set([
    "items",
    "additionalProperties",
    "anyOf",
    "oneOf",
    "allOf",
    "prefixItems",
    "not",
]);
const MAX_SCHEMA_ENTRIES = 64;
const MAX_SCHEMA_DEPTH = 8;
const MAX_REF_EXPANSIONS = 32;
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const object = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value);

type SanitizeState = {
    root: Record<string, unknown>;
    resolving: Set<string>;
    expansions: number;
};

const ANNOTATION_KEYS = new Set(["title", "description"]);
const UNSATISFIABLE: JsonObject = { not: {} };

function isUnsatisfiable(schema: JsonValue | undefined): boolean {
    if (!object(schema)) {
        return false;
    }

    if (object(schema.not) && Object.keys(schema.not).length === 0) {
        return true;
    }

    if (Array.isArray(schema.allOf) && schema.allOf.some((item) => isUnsatisfiable(item))) {
        return true;
    }

    if (
        Array.isArray(schema.anyOf) &&
        schema.anyOf.length > 0 &&
        schema.anyOf.every((item) => isUnsatisfiable(item))
    ) {
        return true;
    }

    if (
        Array.isArray(schema.oneOf) &&
        schema.oneOf.length > 0 &&
        schema.oneOf.every((item) => isUnsatisfiable(item))
    ) {
        return true;
    }

    if (Array.isArray(schema.required) && object(schema.properties)) {
        return schema.required.some(
            (name) =>
                typeof name === "string" &&
                Object.hasOwn(schema.properties as Record<string, JsonValue>, name) &&
                isUnsatisfiable((schema.properties as Record<string, JsonValue>)[name]),
        );
    }

    return false;
}

/** Resolve a bounded local `#/$defs/...` or `#/definitions/...` JSON Pointer against `root`. */
function resolveLocalRef(
    ref: string,
    root: Record<string, unknown>,
): Record<string, unknown> | undefined {
    if (!ref.startsWith("#/$defs/") && !ref.startsWith("#/definitions/")) {
        return undefined;
    }

    let current: unknown = root;

    for (const part of ref.slice(2).split("/")) {
        let segment: string;

        try {
            segment = decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~");
        } catch {
            return undefined;
        }

        if (
            FORBIDDEN_SEGMENTS.has(segment) ||
            !object(current) ||
            !Object.hasOwn(current, segment)
        ) {
            return undefined;
        }

        current = current[segment];
    }

    return object(current) ? current : undefined;
}

function sanitizeScalar(value: unknown, text: (value: string) => string): JsonValue | undefined {
    if (typeof value === "string") {
        return text(value);
    }

    if (value === null || typeof value === "number" || typeof value === "boolean") {
        return value;
    }

    if (Array.isArray(value)) {
        return value.slice(0, MAX_SCHEMA_ENTRIES).flatMap((item) => {
            const clean = Array.isArray(item) ? undefined : sanitizeScalar(item, text);

            return clean === undefined ? [] : [clean];
        });
    }
}

function prioritizedProperties(
    entries: [string, unknown][],
    required: readonly string[],
): [string, unknown][] {
    if (entries.length <= MAX_SCHEMA_ENTRIES) {
        return entries;
    }

    const req = new Set(required);
    const keep: [string, unknown][] = [];
    const rest: [string, unknown][] = [];

    for (const entry of entries) {
        (req.has(entry[0]) ? keep : rest).push(entry);
    }

    return [...keep, ...rest].slice(0, MAX_SCHEMA_ENTRIES);
}

function expandRef(
    raw: Record<string, unknown>,
    text: (value: string) => string,
    depth: number,
    state: SanitizeState,
): JsonObject {
    const ref = raw.$ref as string;
    const { $ref: _ignored, ...siblings } = raw;
    const target =
        state.resolving.has(ref) || state.expansions >= MAX_REF_EXPANSIONS
            ? undefined
            : resolveLocalRef(ref, state.root);

    if (target === undefined) {
        return Object.keys(siblings).length === 0
            ? {}
            : sanitizeSchema(siblings, text, depth, state);
    }

    state.expansions += 1;
    state.resolving.add(ref);

    try {
        const resolved = sanitizeSchema(target, text, depth, state);

        if (Object.keys(siblings).length === 0) {
            return resolved;
        }

        const extra = sanitizeSchema(siblings, text, depth, state);
        const extraKeys = Object.keys(extra);

        if (extraKeys.length === 0) {
            return resolved;
        }

        // Preserve overlapping assertions conjunctively; pure annotations/disjoint keys stay flat.
        const overlaps = extraKeys.some(
            (key) => !ANNOTATION_KEYS.has(key) && Object.hasOwn(resolved, key),
        );

        return overlaps ? { allOf: [resolved, extra] } : { ...resolved, ...extra };
    } finally {
        state.resolving.delete(ref);
    }
}

function sanitizeSchema(
    raw: unknown,
    text: (value: string) => string,
    depth: number,
    state: SanitizeState,
): JsonObject {
    if (!object(raw) || depth > MAX_SCHEMA_DEPTH) {
        return {};
    }

    if (typeof raw.$ref === "string") {
        return expandRef(raw, text, depth, state);
    }

    const result: JsonObject = Object.create(null);
    const child = (value: unknown) => sanitizeSchema(value, text, depth + 1, state);
    const rawRequired = Array.isArray(raw.required)
        ? raw.required.filter((item): item is string => typeof item === "string")
        : [];

    if (rawRequired.length > MAX_SCHEMA_ENTRIES) {
        return { ...UNSATISFIABLE };
    }

    for (const [key, value] of Object.entries(raw)) {
        if (key === "properties" && object(value)) {
            const picked = prioritizedProperties(Object.entries(value), rawRequired);

            result[key] = Object.fromEntries(
                picked.map(([name, schema]) => [text(name), child(schema)]),
            );
        } else if (children.has(key)) {
            if (Array.isArray(value)) {
                result[key] = value.slice(0, MAX_SCHEMA_ENTRIES).map(child);
            } else if (object(value) || typeof value === "boolean") {
                result[key] = typeof value === "boolean" ? value : child(value);
            }
        } else if (key === "format") {
            if (typeof value === "string" && safeFormats.has(value)) {
                result[key] = value;
            }
        } else if (scalarKeys.has(key)) {
            const clean = sanitizeScalar(value, text);

            if (clean !== undefined) {
                result[key] = clean;
            }
        }
    }

    if (result.additionalProperties === false && Array.isArray(result.required)) {
        const props = object(result.properties) ? result.properties : {};

        if (
            result.required.some((name) => typeof name === "string" && !Object.hasOwn(props, name))
        ) {
            return { ...UNSATISFIABLE };
        }
    }

    return result;
}

export function sanitizeToolSchema(
    raw: Record<string, unknown>,
    defang: (text: string) => string,
    secrets: readonly string[],
): JsonObject | undefined {
    const state: SanitizeState = {
        root: raw,
        resolving: new Set(),
        expansions: 0,
    };
    const schema = sanitizeSchema(raw, (text) => defang(redactSecrets(text, secrets)), 1, state);

    if (isUnsatisfiable(schema)) {
        return undefined;
    }

    schema.type = "object";
    schema.properties ??= {};

    return Buffer.byteLength(JSON.stringify(schema)) <= 16 * 1024 ? schema : undefined;
}

export type McpCatalogTool = {
    name: string;
    description: string;
    inputSchema: JsonObject;
    digest: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
};

export function catalogMetadata(
    server: McpServer,
    instructions: string | undefined,
    raw: Tool[],
    secrets: readonly string[],
) {
    const clean = (text: string) => defang(redactSecrets(text, secrets));
    const summary = clean(mcpServerSummary(server.description, instructions)).slice(0, 250);
    const tools: McpCatalogTool[] = [];
    const seen = new Set<string>();
    let bytes = 2;

    for (const { name, description, inputSchema, annotations } of raw.sort((a, b) =>
        a.name.localeCompare(b.name, "en"),
    )) {
        if (!/^[A-Za-z0-9_.-]{1,128}$/.test(name) || clean(name) !== name || seen.has(name)) {
            continue;
        }

        const schema = sanitizeToolSchema(inputSchema, defang, secrets);

        if (schema === undefined) {
            continue;
        }

        const descriptor = {
            name,
            description: clean(description ?? name).slice(0, 1_000),
            inputSchema: schema,
        };
        const digest = createHash("sha256").update(JSON.stringify(descriptor)).digest("hex");
        const row: McpCatalogTool = {
            ...descriptor,
            digest,
            ...(typeof annotations?.readOnlyHint === "boolean"
                ? { readOnlyHint: annotations.readOnlyHint }
                : {}),
            ...(typeof annotations?.destructiveHint === "boolean"
                ? { destructiveHint: annotations.destructiveHint }
                : {}),
        };

        bytes += Buffer.byteLength(JSON.stringify(row)) + 1;

        if (tools.length >= 256 || bytes > 256 * 1024) {
            break;
        }

        seen.add(name);
        tools.push(row);
    }

    return { summary, tools };
}
