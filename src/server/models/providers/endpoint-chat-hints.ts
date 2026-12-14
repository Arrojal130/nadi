import type { ModelCost, ModelCostRates, ModelCostTier } from "@earendil-works/pi-ai";
import { THINKING_LEVELS } from "./models.ts";

const responseRealms = new Set(["codex_subscription", "openai_api"]);
const nonChatApis = new Set([
    "realtime",
    "images",
    "images_generations",
    "images_edits",
    "embeddings",
    "decisions",
    "audio_speech",
]);
const levels = new Set<string>(THINKING_LEVELS.map((level) => (level === "off" ? "none" : level)));
const maximumTokens = 10_000_000;

function strings(value: unknown): string[] | undefined {
    if (
        Array.isArray(value) &&
        value.length <= 16 &&
        value.every((part) => typeof part === "string")
    ) {
        return value;
    }
}

function tokenLimit(value: unknown): number | undefined {
    if (
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value >= 1 &&
        value <= maximumTokens
    ) {
        return value;
    }
}

function flag(value: unknown): boolean | undefined {
    return typeof value === "boolean" ? value : undefined;
}

function amount(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function rates(value: unknown): ModelCostRates | undefined {
    const { input, output, cacheRead, cacheWrite } = (value ?? {}) as Partial<ModelCostRates>;

    if (amount(input) && amount(output) && amount(cacheRead) && amount(cacheWrite)) {
        return { input, output, cacheRead, cacheWrite };
    }
}

function priceTiers(tiers: unknown): ModelCostTier[] | undefined {
    if (!Array.isArray(tiers) || tiers.length > 16) {
        return;
    }

    return tiers.flatMap((tier: Partial<ModelCostTier> | null) => {
        const prices = rates(tier);
        const threshold = tier?.inputTokensAbove;

        if (
            !prices ||
            typeof threshold !== "number" ||
            !Number.isSafeInteger(threshold) ||
            threshold < 0
        ) {
            return [];
        }

        return [{ ...prices, inputTokensAbove: threshold }];
    });
}

function price(value: unknown): ModelCost | undefined {
    const base = rates(value);

    if (base) {
        return { ...base, tiers: priceTiers((value as ModelCost).tiers) };
    }
}

function chatMode(value: unknown) {
    const modes = strings(value);

    if (modes?.includes("responses")) {
        return "responses";
    }

    if (modes?.some((mode) => mode === "chat_completions" || mode === "completions")) {
        return "chat_completions";
    }
}

export function explicitlyNonChat(row: Record<string, unknown>): boolean {
    const api = (row.capabilities as { api?: unknown } | undefined)?.api;

    if (chatMode(row.api_modes)) {
        return false;
    }

    return (
        (typeof api === "string" && nonChatApis.has(api)) ||
        strings(row.api_modes)?.every((mode) => nonChatApis.has(mode)) === true
    );
}

/** Revalidate the same bounded fields on refresh and restore. Transport settings are local. */
export function normalizeChatHints(row: Record<string, unknown>) {
    const mode = chatMode(row.api_modes);
    const realm = row.reasoning_realm;

    return {
        api_modes: mode === undefined ? undefined : [mode],
        max_context: tokenLimit(row.max_context) ?? tokenLimit(row.context_length),
        max_output_tokens: tokenLimit(row.max_output_tokens),
        multimodal: flag(row.multimodal),
        reasoning: flag(row.reasoning),
        reasoning_efforts: strings(row.reasoning_efforts)?.filter((effort) => levels.has(effort)),
        reasoning_realm: typeof realm === "string" && responseRealms.has(realm) ? realm : undefined,
        tool_capable: flag(row.tool_capable),
        cost: price(row.cost),
    };
}

export type ChatHints = ReturnType<typeof normalizeChatHints>;
