/**
 * Pi's compaction settings for Pi Durable, with each model's own thresholds: Pi's `compaction.modelOverrides`, keyed
 * by `provider/modelId`, resolved by Pi itself (its checks, project over user settings). Where Pi's settings give no
 * `reserveTokens`, each model gets room for its summary (`summaryReserve`).
 *
 * Precedence, field by field: the owner's Nadi limits (`runtime/limits.ts`, clamped per model) > Pi's settings (a
 * model's own entry, then general) > automatic values (`summaryReserve`, `keepRecentTier`, `summaryBackground`) > Pi
 * Durable's defaults.
 */
import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import {
    type CompactionPolicy,
    type CompactionSettings,
    DEFAULT_COMPACTION_POLICY,
} from "@earendil-works/pi-durable";
import { describe } from "../../runtime/errors.ts";

/** What `summaryReserve` reads of a model. */
export type ReserveModel = {
    readonly provider: string;
    readonly id: string;
    readonly contextWindow: number;
    readonly maxTokens: number;
};

/**
 * The most free context kept by default. Pi Durable's summary budget is then 26,214 tokens: room for a long session's
 * summary (about 16,000 tokens of output, thinking included, in the session that showed the fault), without compacting
 * much earlier than before.
 */
export const RESERVE_LIMIT = 32_768;

/**
 * The free context kept for a model when Pi's settings give none. Pi Durable writes a summary in at most 80% of it
 * (`maxTokens = 0.8 × reserveTokens`), and that budget holds the model's thinking as well as the summary. Its default,
 * 16,384, gives 13,107 tokens, and a long session's summary grows past that: each one folds in the one before, so a
 * session whose summary hits the limit can no longer compact, and every run after fails. This keeps room for all the
 * output the model can write, up to `RESERVE_LIMIT` and a quarter of its context window, and never less than Pi
 * Durable's default.
 */
export function summaryReserve(model: ReserveModel): number {
    const fallback = DEFAULT_COMPACTION_POLICY.reserveTokens;
    const output = model.maxTokens > 0 ? Math.ceil(model.maxTokens / 0.8) : RESERVE_LIMIT;
    const quarter = model.contextWindow > 0 ? Math.floor(model.contextWindow / 4) : fallback;

    return Math.max(fallback, Math.min(output, RESERVE_LIMIT, quarter));
}

/**
 * Extra headroom below the blocking compaction threshold where Pi Durable starts background compaction for very large
 * context windows, so compaction begins before context fills to 950k+ tokens. Undefined leaves Pi Durable's 32,768
 * default in place.
 */
export function summaryBackground(model: Pick<ReserveModel, "contextWindow">): number | undefined {
    if (model.contextWindow >= 1_000_000) {
        return 131_072;
    }

    if (model.contextWindow >= 500_000) {
        return 65_536;
    }

    return undefined;
}

const GENERAL_FIELDS = ["reserveTokens", "keepRecentTokens"] as const;
const OVERRIDE_FIELDS = ["reserveTokens", "keepRecentTokens", "backgroundTokens"] as const;

type RawCompaction = { backgroundTokens?: unknown };
type OverrideFields = Partial<Record<(typeof OVERRIDE_FIELDS)[number], unknown>>;

const whole = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const backgroundOf = (value: unknown): unknown =>
    typeof value === "object" && value !== null
        ? (value as RawCompaction).backgroundTokens
        : undefined;

/** Parse one `compaction.modelOverrides` entry; throws on any invalid field so the reader drops it whole. */
function parseOverrideEntry(name: string, entry: unknown): Partial<CompactionPolicy> {
    if (name.indexOf("/") <= 0) {
        throw new Error("the name must be provider/modelId");
    }

    if (typeof entry !== "object" || entry === null) {
        throw new Error("expected an object");
    }

    const raw = entry as OverrideFields;
    const values: Partial<CompactionPolicy> = {};

    for (const field of OVERRIDE_FIELDS) {
        const value = raw[field] ?? undefined;

        if (value === undefined) {
            continue;
        }

        if (!whole(value)) {
            throw new Error(`${field} ${JSON.stringify(value)} is not a non-negative integer`);
        }

        values[field] = value;
    }

    return values;
}

/** Pi's general values; one that Pi refuses is left out, not all of them. */
function readGeneral(
    settings: SettingsManager,
    own: unknown,
    once: (message: string) => void,
): Partial<CompactionPolicy> {
    let general: Partial<CompactionPolicy>;

    try {
        general = { ...settings.getCompactionSettings() };
    } catch {
        general = { enabled: settings.getCompactionEnabled() };

        for (const field of GENERAL_FIELDS) {
            try {
                general[field] =
                    field === "reserveTokens"
                        ? settings.getCompactionReserveTokens()
                        : settings.getCompactionKeepRecentTokens();
            } catch (error) {
                once(`Pi's compaction.${field} is left out: ${describe(error)}`);
            }
        }
    }

    const backgroundTokens = backgroundOf(own);

    if (backgroundTokens !== undefined) {
        if (whole(backgroundTokens)) {
            general.backgroundTokens = backgroundTokens;
        } else {
            once(
                `Pi's compaction.backgroundTokens is left out: ${JSON.stringify(backgroundTokens)} is not a non-negative integer`,
            );
        }
    }

    return general;
}

/**
 * The free context that stays the conversation's when a session compacts: its system prompt, tools, and the next
 * message. `clampCompaction` keeps the kept tail and the summary below the thresholds by at least this.
 */
export const COMPACTION_MARGIN = 16_384;

/** Pi Durable writes a summary in at most this share of `reserveTokens`. */
const SUMMARY_SHARE = 0.8;

/** The owner's compaction limits (`limits.ts`); an absent field is automatic. */
export type CompactionLimits = Readonly<
    Partial<Record<"reserveTokens" | "keepRecentTokens" | "backgroundTokens", number>>
>;

/** The recent context kept for large windows when nothing else sets it. */
export function keepRecentTier(model: Pick<ReserveModel, "contextWindow">): number | undefined {
    if (model.contextWindow >= 1_000_000) {
        return 60_000;
    }

    if (model.contextWindow >= 500_000) {
        return 40_000;
    }

    return undefined;
}

const LIMIT_FIELDS = OVERRIDE_FIELDS;

/** Fit the summary and retained tail below both thresholds, with room for prompt overhead and the next turn. */
function clampCompaction(
    contextWindow: number,
    room: Partial<CompactionPolicy>,
    general: Partial<CompactionPolicy>,
): void {
    const valueOf = (field: (typeof LIMIT_FIELDS)[number]) =>
        room[field] ?? general[field] ?? DEFAULT_COMPACTION_POLICY[field];
    const reserve = valueOf("reserveTokens");
    const keep = valueOf("keepRecentTokens");
    const background = valueOf("backgroundTokens");
    const margin = Math.min(COMPACTION_MARGIN, Math.floor(contextWindow / 8));
    // Fit the summary first; keeping a larger tail must not shrink its writing budget.
    const reserveCap = Math.min(
        Math.floor(contextWindow / 2),
        Math.floor((contextWindow - margin) / (1 + SUMMARY_SHARE)),
    );
    const floor = Math.min(DEFAULT_COMPACTION_POLICY.reserveTokens, Math.floor(contextWindow / 4));
    const fitted = Math.max(floor, Math.min(reserve, reserveCap));
    const tailAndBackground = contextWindow - fitted - Math.ceil(SUMMARY_SHARE * fitted) - margin;
    const kept = Math.max(0, Math.min(keep, tailAndBackground));
    const early = Math.max(0, Math.min(background, tailAndBackground - kept));

    if (fitted !== reserve) {
        room.reserveTokens = fitted;
    }

    if (kept !== keep) {
        room.keepRecentTokens = kept;
    }

    if (early !== background) {
        room.backgroundTokens = early;
    }
}

/**
 * The values Pi Durable compacts a conversation on `model` by, from `settings` (what `compactionReader` gives), as Pi
 * Durable resolves them: the model's own entry, the general value, then Pi Durable's default. A conversation's own
 * compaction settings, which Nadi sets only for eval trials, are not seen here.
 */
export function policyFor(
    settings: CompactionSettings,
    model: { readonly provider: string; readonly id: string },
): CompactionPolicy {
    const own = settings.modelOverrides?.[`${model.provider}/${model.id}`];
    const pick = (field: (typeof LIMIT_FIELDS)[number]) =>
        own?.[field] ?? settings[field] ?? DEFAULT_COMPACTION_POLICY[field];

    return {
        enabled: own?.enabled ?? settings.enabled ?? DEFAULT_COMPACTION_POLICY.enabled,
        reserveTokens: pick("reserveTokens"),
        keepRecentTokens: pick("keepRecentTokens"),
        backgroundTokens: pick("backgroundTokens"),
    };
}

/**
 * How long each model's synthesized values (over every model Pi knows, about 1,700) are reused. Pi Durable reads these
 * settings at every task step, and building them each time was most of a busy server's CPU; a model added since gets
 * its values within this time, and until then Pi Durable's default. A change to Pi's general values or to the owner's
 * limits builds them again at once.
 */
const RESERVES_FOR_MS = 1000;

type Wanted = { reserve: boolean; keep: boolean; background: boolean };

/** Resolve all sources before clamping: another field in the model's Pi override may change what fits. */
function roomFor(
    model: ReserveModel,
    want: Wanted,
    general: Partial<CompactionPolicy>,
    own: Partial<CompactionPolicy> | undefined,
    limits: CompactionLimits,
): Partial<CompactionPolicy> {
    const room = { ...own };

    if (want.reserve && room.reserveTokens === undefined) {
        room.reserveTokens = summaryReserve(model);
    }

    const keep = want.keep ? keepRecentTier(model) : undefined;

    if (keep !== undefined && room.keepRecentTokens === undefined) {
        room.keepRecentTokens = keep;
    }

    const background = want.background ? summaryBackground(model) : undefined;

    if (background !== undefined && room.backgroundTokens === undefined) {
        room.backgroundTokens = background;
    }

    // Without a window, do not apply a setting we cannot fit to this model.
    if (model.contextWindow > 0) {
        Object.assign(room, limits);
        clampCompaction(model.contextWindow, room, general);
    }

    return room;
}

function readModelOverrides(
    own: ReturnType<SettingsManager["getSettings"]>["compaction"],
    warn: (message: string) => void,
): Record<string, Partial<CompactionPolicy>> {
    const overrides: Record<string, Partial<CompactionPolicy>> = {};

    for (const [name, entry] of Object.entries(own?.modelOverrides ?? {})) {
        try {
            overrides[name] = parseOverrideEntry(name, entry);
        } catch (error) {
            warn(
                `Pi's compaction.modelOverrides[${JSON.stringify(name)}] is left out: ${describe(error)}`,
            );
        }
    }

    return overrides;
}

function resolvedSettings(
    settings: SettingsManager,
    own: ReturnType<SettingsManager["getSettings"]>["compaction"],
    warn: (message: string) => void,
    models: Iterable<ReserveModel>,
    limits: CompactionLimits,
): CompactionSettings {
    const general = readGeneral(settings, own, warn);
    const overrides = readModelOverrides(own, warn);

    const want = {
        reserve: !whole(own?.reserveTokens),
        keep: !whole(own?.keepRecentTokens),
        background: general.backgroundTokens === undefined,
    };

    for (const model of models) {
        const name = `${model.provider}/${model.id}`;
        const room = roomFor(model, want, general, overrides[name], limits);

        if (Object.keys(room).length > 0) {
            overrides[name] = room;
        }
    }

    // Keep Pi's general fields in explicit model entries as the reader did before; the effective policy is the same.
    for (const name of Object.keys(own?.modelOverrides ?? {})) {
        const model = overrides[name];

        if (model !== undefined) {
            for (const field of LIMIT_FIELDS) {
                if (model[field] === undefined && general[field] !== undefined) {
                    model[field] = general[field];
                }
            }
        }
    }

    if (Object.keys(overrides).length === 0) {
        return general;
    }

    return { ...general, modelOverrides: overrides };
}

/** Resolve Pi's settings and the owner's limits once per settings change or model-cache refresh. */
export function compactionReader(
    settings: SettingsManager,
    warn: (message: string) => void,
    models: () => Iterable<ReserveModel> = () => [],
    now: () => number = Date.now,
    limits: () => CompactionLimits = () => ({}),
): () => CompactionSettings {
    const warned = new Set<string>();
    let cache: { at: number; key: string; settings: CompactionSettings } | undefined;

    const once = (message: string) => {
        if (!warned.has(message)) {
            warned.add(message);
            warn(message);
        }
    };

    return () => {
        const own = settings.getSettings().compaction;
        const owner = limits();
        const key = JSON.stringify([own, owner]);
        const at = now();

        if (cache === undefined || cache.key !== key || at - cache.at >= RESERVES_FOR_MS) {
            cache = { at, key, settings: resolvedSettings(settings, own, once, models(), owner) };
        }

        return cache.settings;
    };
}
