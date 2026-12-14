import { createHash, randomUUID } from "node:crypto";
import {
    closeSync,
    constants,
    fstatSync,
    openSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
    AuthResult,
    ClassifierApi,
    ClassifierModel,
    Provider,
    ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { getAgentDir, type ModelRuntime } from "@earendil-works/pi-coding-agent";

import { explicitlyNonChat, normalizeChatHints, type ChatHints } from "./endpoint-chat-hints.ts";
import { compatibleImageModel, dedicatedImageId } from "./image-models.ts";
import { THINKING_LEVELS } from "./models.ts";
import { dedicatedSpeechId } from "./speech-models.ts";

// imageIds describes image input to chat; generationIds and speechIds describe separate operations.
type CatalogModels = {
    ids: string[];
    imageIds?: string[];
    chatHints?: (ChatHints & { id: string })[];
    classifierIds?: string[];
    classifierImages?: Record<string, boolean>;
    generationIds?: string[];
    speechIds?: string[];
};
export type SavedCatalog = CatalogModels & { provider: string; binding: string };
type EndpointSkipReason = "incompatible endpoint URL" | "mixed or unsupported API";
export type EndpointFailure =
    "timed out" | "interrupted" | "endpoint unavailable" | "invalid catalog";
export type EndpointDiscoveryStatus = {
    state: "fresh" | "cached" | "skipped" | "failed";
    reason?:
        | EndpointSkipReason
        | EndpointFailure
        | "offline"
        | "cached catalog"
        | "static catalogs enabled"
        | "uses native refresh"
        | "OAuth provider"
        | "not signed in"
        | "not checked yet";
    checkedAt?: number;
    models?: number;
};

export class EndpointDiscoveryError extends Error {
    readonly reason: EndpointFailure;

    constructor(reason: EndpointFailure) {
        super(reason);
        this.reason = reason;
    }
}
const CATALOG_BYTES = 2_000_000;
const cachePath = (dataDir: string) => join(dataDir, "endpoint-catalogs.json");

export function readEndpointCatalogs(dataDir: string): Map<string, SavedCatalog> {
    const saved = new Map<string, SavedCatalog>();
    let fd: number | undefined;

    try {
        fd = openSync(
            cachePath(dataDir),
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        const info = fstatSync(fd);

        if (!info.isFile() || info.size > CATALOG_BYTES) {
            return saved;
        }

        const entries: unknown = JSON.parse(readFileSync(fd, "utf8"));

        if (Array.isArray(entries)) {
            for (const entry of entries as (Partial<SavedCatalog> | null)[]) {
                if (
                    typeof entry?.provider === "string" &&
                    typeof entry.binding === "string" &&
                    /^[0-9a-f]{64}$/.test(entry.binding) &&
                    validIds(entry.ids)
                ) {
                    saved.set(entry.provider, {
                        provider: entry.provider,
                        binding: entry.binding,
                        ids: entry.ids,
                        chatHints: readChatHints(entry.chatHints, entry.ids),
                        imageIds: validIds(entry.imageIds) ? entry.imageIds : undefined,
                        generationIds: validIds(entry.generationIds)
                            ? entry.generationIds
                            : undefined,
                        speechIds: validIds(entry.speechIds) ? entry.speechIds : undefined,
                        classifierImages: readClassifierImages(entry),
                        classifierIds: validIds(entry.classifierIds)
                            ? entry.classifierIds
                            : undefined,
                    });
                }
            }
        }
    } catch {
        // An absent or corrupt cache is not an error: use the configured seed list.
    } finally {
        if (fd !== undefined) {
            closeSync(fd);
        }
    }

    return saved;
}

function readClassifierImages({ classifierIds, classifierImages }: Partial<SavedCatalog>) {
    if (!validIds(classifierIds) || !classifierImages || Array.isArray(classifierImages)) {
        return;
    }

    const flagged = classifierIds.filter((id) => typeof classifierImages[id] === "boolean");

    return Object.fromEntries(flagged.map((id) => [id, classifierImages[id]!]));
}

function readChatHints(value: unknown, ids: string[]): CatalogModels["chatHints"] {
    if (!Array.isArray(value) || value.length > ids.length) {
        return;
    }

    const listed = new Set(ids);

    return value.flatMap((row: (Record<string, unknown> & { id?: string }) | null) => {
        if (typeof row?.id === "string" && listed.has(row.id)) {
            return [{ id: row.id, ...normalizeChatHints(row) }];
        }

        return [];
    });
}

export function writeEndpointCatalogs(dataDir: string, saved: Map<string, SavedCatalog>): void {
    const body = JSON.stringify([...saved.values()]);
    const temp = `${cachePath(dataDir)}.${randomUUID()}.tmp`;

    if (Buffer.byteLength(body) > CATALOG_BYTES) {
        throw new Error("Endpoint catalog cache too large");
    }

    try {
        writeFileSync(temp, body, { flag: "wx", mode: 0o600 });
        renameSync(temp, cachePath(dataDir));
    } finally {
        rmSync(temp, { force: true });
    }
}

function fileRevision(name: string): string | undefined {
    const info = statSync(join(getAgentDir(), name), { bigint: true, throwIfNoEntry: false });

    return info && `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

export function modelsRevision(): string | undefined {
    return fileRevision("models.json");
}

/** Metadata only: never open the credentials file or retain credentials in the cache. */
export function endpointRevision(config: string | undefined): string | undefined {
    return config && `${config}/${fileRevision("auth.json") ?? "absent"}`;
}

function endpointTarget(seed: Provider) {
    const { baseUrl } = seed;
    const url = baseUrl && URL.parse(baseUrl);

    if (
        !url ||
        !/^https?:$/.test(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
    ) {
        return { reason: "incompatible endpoint URL" } as const;
    }

    const seedModels = seed.getModels();

    if (
        seedModels.length === 0 ||
        seedModels.some(
            (model) =>
                model.baseUrl !== baseUrl ||
                !["openai-completions", "openai-responses"].includes(model.api),
        )
    ) {
        return { reason: "mixed or unsupported API" } as const;
    }

    url.pathname = `${url.pathname.replace(/\/+$/, "")}/models`;

    return { url, seedModels, baseUrl };
}

export function endpointSkipReason(seed: Provider): EndpointSkipReason | undefined {
    return endpointTarget(seed).reason;
}

/** Pi's own entry for the classifier behind a Route ID such as `openai/gpt-6-luna`, for its price and image input. */
function builtinClassifier(id: string) {
    const slug = id.slice(id.lastIndexOf("/") + 1);

    return builtinProviders()
        .flatMap((provider) => provider.getAllModels?.() ?? [])
        .filter((model): model is ClassifierModel<ClassifierApi> => model.type === "classifier")
        .find((model) => model.id === slug);
}

/** A model the endpoint lists for `/v1/decisions`: a classifier that answers typed questions, never a chat model. */
function classifierModel(id: string, baseUrl: string | undefined, multimodal?: boolean) {
    const known = builtinClassifier(id);
    let input = known?.input ?? ["text"];

    if (typeof multimodal === "boolean") {
        input = multimodal ? ["text", "image"] : ["text"];
    }

    return {
        type: "classifier" as const,
        id,
        name: known?.name ?? id,
        api: "openai-decisions",
        // Pi finds no classifier defaults to inherit this from, as it does for chat models.
        baseUrl,
        input,
        cost: known?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: known?.contextWindow ?? 128_000,
    };
}

/** Pi can enable omitted levels by default. Explicit nulls restrict the picker to advertised efforts. */
function thinkingCapabilities(efforts: unknown) {
    if (!Array.isArray(efforts)) {
        return undefined;
    }

    const thinkingLevelMap: ThinkingLevelMap = {};
    let reasoning = false;

    for (const level of THINKING_LEVELS) {
        const effort = level === "off" ? "none" : level;
        const supported = efforts.includes(effort);

        thinkingLevelMap[level] = supported ? effort : null;
        reasoning ||= supported && level !== "off";
    }

    return { reasoning, thinkingLevelMap };
}

type EndpointModel = ReturnType<Provider["getModels"]>[number];

function hintedApi(hints: ChatHints | undefined) {
    const mode = hints?.api_modes?.[0];

    if (mode === "responses") {
        return "openai-responses";
    }

    if (mode === "chat_completions") {
        return "openai-completions";
    }
}

// Route's native Responses realms can extend the tools in the transcript.
// Explicit local flags for this API take precedence over these defaults.
const routeToolCompat = {
    supportsAdditionalTools: true,
    supportsToolSearch: true,
    supportsMidConvoSystemMessages: true,
    supportsStrictMode: true,
};

function chatInput(template: EndpointModel, hints: ChatHints | undefined, image: boolean) {
    if (image || hints?.multimodal === true) {
        return ["text", "image"] as const;
    }

    if (hints?.multimodal === false) {
        return ["text"] as const;
    }

    return template.input;
}

function thinkingHints(local: EndpointModel | undefined, hints: ChatHints | undefined) {
    const thinking = thinkingCapabilities(hints?.reasoning_efforts);

    return {
        reasoning: hints?.reasoning ?? thinking?.reasoning ?? local?.reasoning ?? false,
        thinkingLevelMap: thinking?.thinkingLevelMap ?? local?.thinkingLevelMap,
    };
}

function toolCompatibility(
    api: string,
    local: EndpointModel | undefined,
    hints: ChatHints | undefined,
) {
    if (api === "openai-responses" && hints?.tool_capable && hints.reasoning_realm) {
        return { ...routeToolCompat, ...local?.compat };
    }

    return local?.compat;
}

function discoveredModel(
    template: EndpointModel,
    id: string,
    hints: ChatHints | undefined,
    image: boolean,
): EndpointModel {
    const api = hintedApi(hints) ?? template.api;
    const local = template.api === api ? template : undefined;
    const contextWindow = hints?.max_context ?? template.contextWindow;

    return {
        ...local,
        id,
        name: id,
        api,
        baseUrl: template.baseUrl,
        provider: template.provider,
        input: [...chatInput(template, hints, image)],
        contextWindow,
        maxTokens: Math.min(hints?.max_output_tokens ?? template.maxTokens, contextWindow),
        cost: hints?.cost ?? template.cost,
        ...thinkingHints(local, hints),
        compat: toolCompatibility(api, local, hints),
    };
}

function modelListing(seedModels: ReturnType<Provider["getModels"]>, baseUrl: string) {
    // Use the freshly checked file's base; Pi may not know this provider yet when we install the overlay.
    const configured = seedModels.map((model) => ({
        ...model,
        baseUrl,
        headers: undefined,
    }));
    const template = configured[0]!;
    const templates = {
        "openai-completions": configured.find(({ api }) => api === "openai-completions"),
        "openai-responses": configured.find(({ api }) => api === "openai-responses"),
    };
    const byId = new Map(configured.map((model) => [model.id, model]));

    return ({
        ids,
        imageIds,
        chatHints,
        classifierIds,
        classifierImages,
        generationIds,
        speechIds,
    }: CatalogModels) => {
        const legacyImages = generationIds === undefined ? ids.filter(dedicatedImageId) : [];
        const legacySpeech = speechIds === undefined ? ids.filter(dedicatedSpeechId) : [];
        const nonChat = new Set([...legacyImages, ...legacySpeech]);
        const withImages = new Set(imageIds);
        const byHintId = new Map(chatHints?.map((row) => [row.id, row]));
        const chat = ids
            .filter((id) => !nonChat.has(id))
            .map((id) => {
                const hints = byHintId.get(id);
                const api = hintedApi(hints);
                const matching = api && templates[api];

                const model =
                    byId.get(id) ??
                    discoveredModel(matching ?? template, id, hints, withImages.has(id));

                // Route forwards the priority tier for native Codex Responses, including new aliases.
                return api === "openai-responses" && hints?.reasoning_realm === "codex_subscription"
                    ? { ...model, nadiCodexSubscription: true }
                    : model;
            });

        return [
            ...chat,
            ...(classifierIds ?? []).map((id) =>
                classifierModel(id, baseUrl, classifierImages?.[id]),
            ),
            ...(generationIds ?? legacyImages).map((id) => compatibleImageModel(id, baseUrl)),
        ];
    };
}

/** The file owns transport, auth and configured models. The endpoint supplies new IDs and capability hints. */
export function endpointCatalog(seed: Provider, configRevision: string, saved?: SavedCatalog) {
    const { id } = seed;
    const { url, seedModels, baseUrl } = endpointTarget(seed);

    if (url === undefined) {
        return undefined;
    }

    const binding = createHash("sha256")
        .update(JSON.stringify([id, baseUrl]))
        .digest("hex");

    const listed = modelListing(seedModels, baseUrl);
    const speechIds =
        saved?.binding === binding
            ? [...(saved.speechIds ?? saved.ids.filter(dedicatedSpeechId))]
            : seedModels.map(({ id }) => id).filter(dedicatedSpeechId);

    // Pi keeps the registered models array when it recomposes a provider. Replace membership in one synchronous step.
    const models = listed(
        saved?.binding === binding ? saved : { ids: seedModels.map(({ id }) => id) },
    );

    return {
        configRevision,
        binding,
        models,
        speechIds,
        lastMiss: 0,
        discovery: undefined as EndpointDiscoveryStatus | undefined,
        async discover(
            runtime: ModelRuntime,
            signal: AbortSignal,
            current: () => boolean,
            save: (entry: SavedCatalog) => void,
        ) {
            const provider = runtime.getProvider(id);
            // Accept auth renewals between attempts, but fence each attempt to its starting files.
            const revision = endpointRevision(configRevision);

            const checkBinding = () => {
                signal.throwIfAborted();

                if (
                    !current() ||
                    runtime.getProvider(id) !== provider ||
                    provider?.baseUrl !== baseUrl ||
                    runtime.getRegisteredProviderConfig(id)?.models !== models ||
                    endpointRevision(modelsRevision()) !== revision
                ) {
                    throw new EndpointDiscoveryError("interrupted");
                }
            };

            checkBinding();
            const resolution = await runtime.getAuth(id, { signal });

            if (!resolution) {
                throw new EndpointDiscoveryError("endpoint unavailable");
            }

            checkBinding();
            const catalog = await fetchModels(url, catalogHeaders(resolution.auth), signal);

            checkBinding();
            save({ provider: id, binding, ...catalog });
            speechIds.splice(0, speechIds.length, ...(catalog.speechIds ?? []));
            models.splice(0, models.length, ...listed(catalog));

            return catalog.ids.length;
        },
    };
}

export type EndpointCatalog = NonNullable<ReturnType<typeof endpointCatalog>>;

function catalogHeaders(auth: AuthResult["auth"]): Headers {
    const entries = Object.entries(auth.headers ?? {});
    const headers = new Headers(
        entries.filter((pair): pair is [string, string] => pair[1] !== null),
    );

    headers.set("accept", "application/json");

    if (!headers.has("authorization") && auth.apiKey) {
        headers.set("authorization", `Bearer ${auth.apiKey}`);
    }

    return headers;
}

// Bounded reader adapted from Pi Pocket provider-catalog.ts (Tanner Middleton, MIT, 5d2c5e6).
async function fetchModels(url: URL, headers: Headers, signal: AbortSignal) {
    const response = await fetch(url, { headers, signal, redirect: "error" });

    if (!response.ok || response.body === null) {
        await response.body?.cancel();

        throw new EndpointDiscoveryError("endpoint unavailable");
    }

    const chunks: Uint8Array[] = [];
    let size = 0;

    for await (const chunk of response.body) {
        size += chunk.byteLength;

        if (size > CATALOG_BYTES) {
            throw new EndpointDiscoveryError("invalid catalog");
        }

        chunks.push(chunk);
    }

    try {
        return normalizeModels(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
        throw new EndpointDiscoveryError("invalid catalog");
    }
}

type ModelRow = Record<string, unknown> & {
    id: string;
    multimodal?: unknown;
    reasoning_efforts?: unknown;
    input_modalities?: unknown;
    output_modalities?: unknown;
    architecture?: { input_modalities?: unknown; output_modalities?: unknown } | null;
    endpoints?: unknown;
};

/** A router endpoint marks a model that only answers `/v1/decisions` with `endpoints: ["/v1/decisions"]`. */
function listsDecisions(row: ModelRow): boolean {
    return Array.isArray(row.endpoints) && row.endpoints.includes("/v1/decisions");
}

function imageModality(modalities: unknown): boolean {
    return Array.isArray(modalities) && modalities.includes("image");
}

function supportsImages(row: ModelRow): boolean {
    return (
        row.multimodal === true ||
        imageModality(row.input_modalities) ||
        imageModality(row.architecture?.input_modalities)
    );
}

const CHAT_ENDPOINTS = new Set<unknown>(["/v1/chat/completions", "/v1/responses"]);

function imageCapabilities(row: ModelRow) {
    const endpoints: unknown[] = Array.isArray(row.endpoints) ? row.endpoints : [];
    const modalities = [row.output_modalities, row.architecture?.output_modalities].flatMap(
        (output) => (Array.isArray(output) ? output : []),
    );
    const generates = endpoints.includes("/v1/images/generations") || imageModality(modalities);

    if (generates) {
        const chats =
            modalities.includes("text") || endpoints.some((path) => CHAT_ENDPOINTS.has(path));

        return { generates, chats };
    }

    const inferred = endpoints.length === 0 && modalities.length === 0 && dedicatedImageId(row.id);

    return { generates: inferred, chats: !inferred };
}

function speechCapabilities(row: ModelRow) {
    const endpoints: unknown[] = Array.isArray(row.endpoints) ? row.endpoints : [];
    const modalities = [row.output_modalities, row.architecture?.output_modalities].flatMap(
        (output) => (Array.isArray(output) ? output : []),
    );
    const speaks =
        endpoints.includes("/v1/audio/speech") ||
        (modalities.includes("audio") && !modalities.includes("text"));

    if (speaks) {
        const chats =
            modalities.includes("text") || endpoints.some((path) => CHAT_ENDPOINTS.has(path));

        return { speaks, chats };
    }

    const inferred = endpoints.length === 0 && modalities.length === 0 && dedicatedSpeechId(row.id);

    return { speaks: inferred, chats: !inferred };
}

function normalizeModels(value: { data?: unknown } | null) {
    const data = value?.data;

    if (!Array.isArray(data) || data.length > 5_000) {
        throw new Error("Invalid model catalog");
    }

    if (!validIds(data.map((row: { id?: unknown } | null) => row?.id))) {
        throw new Error("Invalid model identity");
    }

    const ids = new Set<string>();
    const chatHints = new Map<string, ChatHints & { id: string }>();
    const imageIds = new Set<string>();
    const classifierIds = new Set<string>();
    const classifierImages: Record<string, boolean> = Object.create(null);
    const generationIds = new Set<string>();
    const speechIds = new Set<string>();

    for (const row of data as ModelRow[]) {
        const { generates, chats: imageChats } = imageCapabilities(row);
        const { speaks, chats: speechChats } = speechCapabilities(row);

        if (generates) {
            generationIds.add(row.id);
        }

        if (speaks) {
            speechIds.add(row.id);
        }

        if (listsDecisions(row)) {
            classifierIds.add(row.id);

            if (typeof row.multimodal === "boolean") {
                classifierImages[row.id] = row.multimodal;
            }
        } else if (imageChats && speechChats && !explicitlyNonChat(row)) {
            ids.add(row.id);
            const hints = normalizeChatHints(row);

            if (Object.values(hints).some((value) => value !== undefined)) {
                chatHints.set(row.id, { id: row.id, ...hints });
            }

            if (supportsImages(row)) {
                imageIds.add(row.id);
            }
        }
    }

    return {
        ids: [...ids].filter((id) => !classifierIds.has(id)),
        imageIds: [...imageIds],
        chatHints: [...chatHints.values()].filter(({ id }) => !classifierIds.has(id)),
        classifierIds: [...classifierIds],
        classifierImages,
        generationIds: [...generationIds],
        speechIds: [...speechIds],
    };
}

function validIds(ids: unknown): ids is string[] {
    return (
        Array.isArray(ids) &&
        ids.length <= 5_000 &&
        ids.every(
            (id) => typeof id === "string" && id.length > 0 && id.length <= 256 && id.trim() === id,
        )
    );
}
