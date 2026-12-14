import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ConversationRetryPolicy } from "@earendil-works/pi-durable";

/**
 * Nadi's gradual backoff defaults for Pi Durable retries:
 * 5 retries starting at 3s (3s -> 6s -> 12s -> 24s -> 48s = ~93s window), capped at 60s per delay.
 */
export const DEFAULT_NADI_RETRY_POLICY: Required<ConversationRetryPolicy> = {
    enabled: true,
    maxRetries: 5,
    baseDelayMs: 3_000,
    maxAgentDelayMs: 60_000,
};

type RawRetrySettings = ReturnType<SettingsManager["getSettings"]>["retry"] & {
    maxDelayMs?: number;
};

/**
 * Effective Pi Durable retry policy for a host session.
 * Reads raw user-configured fields from `settings.getSettings().retry` (not `getRetrySettings()`, which
 * pre-fills Pi defaults and would shadow Nadi's gradual defaults), preserving explicit overrides such as
 * `enabled: false`, `maxRetries: 0`, and partial field overrides.
 */
export function resolveRetrySettings(
    settings: Pick<SettingsManager, "getSettings">,
): Required<ConversationRetryPolicy> {
    let raw: RawRetrySettings | undefined;

    try {
        raw = settings.getSettings().retry as RawRetrySettings | undefined;
    } catch {
        raw = undefined;
    }

    return {
        enabled: raw?.enabled ?? DEFAULT_NADI_RETRY_POLICY.enabled,
        maxRetries: raw?.maxRetries ?? DEFAULT_NADI_RETRY_POLICY.maxRetries,
        baseDelayMs: raw?.baseDelayMs ?? DEFAULT_NADI_RETRY_POLICY.baseDelayMs,
        maxAgentDelayMs:
            raw?.maxAgentDelayMs ?? raw?.maxDelayMs ?? DEFAULT_NADI_RETRY_POLICY.maxAgentDelayMs,
    };
}
