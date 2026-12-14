/**
 * Inject each bot's bounded samskara memory into eligible requests without saving it to session history.
 *
 * Eligible turns are private owner turns in a bot's original session, a fresh bot session, the main bot's main session, an
 * owner-rooted delegation addressed to that bot, or a matched owner B1 routine wake. Shared or invited chats can
 * include shareable profile cards only. Profile opt-out and Start without Samskara stop automatic context, not tools.
 * Subagents, linked sessions and unrelated scheduled messages receive nothing. Each private conversation persists its
 * first rendered block and anchored card-update deltas in `x.nadi.samskara-snapshot` (`fork: "initial"`), verifying
 * every retained card at turn start and after card writes, and failing closed on deletion, redaction, scope/budget
 * changes, compaction, or lookup failure. This extension is off by default; turning it on automatically disables native
 * Memory, and switching it off stops future requests immediately without recalling requests already sent.
 */
import { basename } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    type ConversationId,
    defineExtension,
    GenerationTask,
    hook,
    type TaskId,
} from "@earendil-works/pi-durable";
import {
    SAMSKARA_BUDGET_DEFAULT,
    SAMSKARA_BUDGET_MAX,
    SAMSKARA_BUDGET_MIN,
    SAMSKARA_CARD_LIMIT_DEFAULT,
    SAMSKARA_CARD_LIMIT_MAX,
    SAMSKARA_CARD_LIMIT_MIN,
} from "../runtime/config.ts";
import { HttpError } from "../runtime/errors.ts";
import { isGroupCorrection } from "../nadi/bots/coordination/delegations.ts";
import { type ExtensionWeb, type NadiHost, toolSection } from "../extension-runtime/host.ts";
import {
    SAMSKARA_EXTENSION_NAME,
    SAMSKARA_SNAPSHOT_CACHE_MAX,
    type SamskaraCardSummary,
    type SamskaraFailureReason,
    type SamskaraFetchSuccess,
    type SamskaraPreviewResolution,
    type SamskaraTarget,
    samskaraSnapshotKey,
    fetchSamskaraContext,
    prependSamskaraBlock,
} from "../nadi/context/samskara-context.ts";
import {
    applyPersistedSnapshotInjection,
    buildFreshPersistedSnapshot,
    reconcilePersistedSnapshot,
} from "../nadi/context/samskara-snapshot.ts";
import { SamskaraSnapshotDoc, type SamskaraPersistedSnapshot } from "../storage/docs.ts";
import {
    buildSamskaraTools,
    SAMSKARA_TOOL_GUIDE,
    SAMSKARA_TOOL_NAMES,
    ownerAddSamskaraCard,
    ownerDeleteSamskaraCard,
    ownerGetSamskaraCard,
    ownerSearchSamskara,
    ownerUpdateSamskaraCard,
} from "../nadi/context/samskara-tools.ts";

export const toolGroups = {
    "nadi-memory-tools": [...SAMSKARA_TOOL_NAMES],
    samskara: [...SAMSKARA_TOOL_NAMES],
};
export const toolGroupExclude = [...SAMSKARA_TOOL_NAMES];

type Snapshot = {
    key: string;
    text: string;
    tokens: number;
    included: number;
    omitted: number;
    budget: number;
    scopes: string[];
    cards: SamskaraCardSummary[];
    capturedAt: number;
};

function parseConversationId(raw: string | undefined): ConversationId | undefined {
    if (raw === undefined || !/^\d+$/.test(raw)) {
        return undefined;
    }

    const num = Number(raw);

    return Number.isSafeInteger(num) && num > 0 ? (num as ConversationId) : undefined;
}

function configResponse(budgetTokens: number, cardTokenLimit: number) {
    return {
        budgetTokens,
        min: SAMSKARA_BUDGET_MIN,
        max: SAMSKARA_BUDGET_MAX,
        defaultBudget: SAMSKARA_BUDGET_DEFAULT,
        cardTokenLimit,
        cardLimitMin: SAMSKARA_CARD_LIMIT_MIN,
        cardLimitMax: SAMSKARA_CARD_LIMIT_MAX,
        defaultCardLimit: SAMSKARA_CARD_LIMIT_DEFAULT,
    };
}

function rememberBounded<T>(map: Map<ConversationId, T>, id: ConversationId, value: T) {
    map.delete(id);
    map.set(id, value);

    if (map.size > SAMSKARA_SNAPSHOT_CACHE_MAX) {
        const oldest = map.keys().next().value;

        if (oldest !== undefined) {
            map.delete(oldest);
        }
    }
}

async function sessionPreviewResponse(
    host: NadiHost,
    web: ExtensionWeb,
    snapshots: Map<ConversationId, Snapshot>,
    rawId: string | undefined,
) {
    const id = parseConversationId(rawId);

    if (id === undefined) {
        throw web.error(400, "Invalid conversation id.");
    }

    const budget = host.samskara.budgetTokens();
    const cardTokenLimit = host.samskara.cardTokenLimit();
    const preview = await host.samskara.previewTarget(id);
    const base = {
        budget,
        cardTokenLimit,
        memoryInjection: preview.memoryInjection !== false,
        samskaraOff: preview.samskaraOff === true,
        samskaraToolsAvailable: await previewToolAccess(host, id, preview),
    };

    return preview.status === "eligible"
        ? { ...base, ...snapshotReadout(preview, budget, snapshots.get(id)) }
        : { ...base, ...inactiveReadout(preview) };
}

async function previewToolAccess(
    host: NadiHost,
    id: ConversationId,
    preview: SamskaraPreviewResolution,
) {
    if (preview.status === "ineligible") {
        return false;
    }

    const tier = preview.status === "eligible" ? preview.target.privacyTier : preview.privacyTier;

    if (tier === "shareable_only") {
        return false;
    }

    const allows = await host.toolsAllowed(id, BACKGROUND_CONTEXT);

    return SAMSKARA_TOOL_NAMES.some(allows);
}

function inactiveReadout(preview: Exclude<SamskaraPreviewResolution, { status: "eligible" }>) {
    if (preview.status === "ineligible") {
        return {
            status: "ineligible",
            label: "Not active here",
            automaticContext: "Not active here",
            reason: preview.reason,
        };
    }

    const label =
        preview.status === "off_profile"
            ? "Off for this profile"
            : "Off for this chat (no Samskara)";

    return { status: preview.status, label, automaticContext: label };
}

function snapshotReadout(
    { target, botName }: Extract<SamskaraPreviewResolution, { status: "eligible" }>,
    budget: number,
    cached: Snapshot | undefined,
) {
    const privacyTier = target.privacyTier ?? "private";
    const key = samskaraSnapshotKey(target, budget);
    const details = {
        botName,
        privacyTier,
        profile: target.profile ?? null,
        project:
            target.projectLabel ?? (target.project === undefined ? null : basename(target.project)),
        placement: target.placement,
    };

    if (cached !== undefined && cached.key === key) {
        return {
            status: "loaded",
            label:
                privacyTier === "shareable_only"
                    ? "Last used in this chat (shareable profile)"
                    : "Last used in this chat",
            ...details,
            automaticContext:
                cached.included === 0
                    ? "On · 0 cards loaded"
                    : `On · last injected ${cached.included} ${cached.included === 1 ? "card" : "cards"}`,
            tokens: cached.tokens,
            included: cached.included,
            omitted: cached.omitted,
            scopes: cached.scopes,
            cards: cached.cards,
            capturedAt: cached.capturedAt,
        };
    }

    return {
        status: "not_loaded",
        label:
            privacyTier === "shareable_only"
                ? "Not loaded yet (shareable profile)"
                : "Not loaded yet",
        ...details,
        automaticContext: "On · not loaded yet",
    };
}

async function mapHttpError<T>(web: ExtensionWeb, run: () => Promise<T>): Promise<T> {
    try {
        return await run();
    } catch (error) {
        if (error instanceof HttpError) {
            throw web.error(error.status, error.message);
        }

        throw web.error(500, "Samskara request failed.");
    }
}

function checkBoundedInt(
    raw: unknown,
    min: number,
    max: number,
    label: string,
    web: ExtensionWeb,
): number {
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
        throw web.error(400, `${label} must be an integer between ${min} and ${max}.`);
    }

    return raw;
}

function updateSamskaraConfig(
    host: NadiHost,
    web: ExtensionWeb,
    body: Record<string, unknown> | undefined,
    invalidateSnapshots: () => void,
) {
    const prevBudget = host.samskara.budgetTokens();
    const wantBudget = body?.budgetTokens !== undefined || body?.cardTokenLimit === undefined;
    const wantCardLimit = body?.cardTokenLimit !== undefined;
    const validatedBudget = wantBudget
        ? checkBoundedInt(
              body?.budgetTokens,
              SAMSKARA_BUDGET_MIN,
              SAMSKARA_BUDGET_MAX,
              "Budget",
              web,
          )
        : undefined;
    const validatedCardLimit = wantCardLimit
        ? checkBoundedInt(
              body?.cardTokenLimit,
              SAMSKARA_CARD_LIMIT_MIN,
              SAMSKARA_CARD_LIMIT_MAX,
              "Per-card limit",
              web,
          )
        : undefined;
    let nextBudget = prevBudget;
    let nextCardLimit = host.samskara.cardTokenLimit();

    try {
        if (validatedBudget !== undefined) {
            nextBudget = host.samskara.setBudgetTokens(validatedBudget);
        }

        if (validatedCardLimit !== undefined) {
            nextCardLimit = host.samskara.setCardTokenLimit(validatedCardLimit);
        }
    } catch (error) {
        if (error instanceof HttpError) {
            throw web.error(error.status, error.message);
        }

        throw web.error(500, "Could not save the Samskara configuration.");
    }

    if (nextBudget !== prevBudget) {
        invalidateSnapshots();
    }

    return configResponse(nextBudget, nextCardLimit);
}

function registerSamskaraRoutes(
    host: NadiHost,
    web: ExtensionWeb,
    snapshots: Map<ConversationId, Snapshot>,
    invalidateSnapshots: () => void,
) {
    web.route("GET", "config", () =>
        configResponse(host.samskara.budgetTokens(), host.samskara.cardTokenLimit()),
    );
    web.route("PUT", "config", ({ body }) =>
        updateSamskaraConfig(host, web, body, invalidateSnapshots),
    );
    web.route("GET", "session/:id", ({ params }) =>
        sessionPreviewResponse(host, web, snapshots, params.id),
    );
    web.route("GET", "search", ({ query }) =>
        mapHttpError(web, () => {
            const rawLimit = query.get("limit");
            const parsedLimit =
                rawLimit !== null && /^\d+$/.test(rawLimit) ? Number(rawLimit) : undefined;

            return ownerSearchSamskara(host.samskara.ownerEnv(), {
                q: query.get("q") ?? undefined,
                scope: query.get("scope") ?? undefined,
                kind: query.get("kind") ?? undefined,
                profile: query.get("profile") ?? undefined,
                all: query.get("all") === "1" || query.get("all") === "true",
                limit: parsedLimit,
            });
        }),
    );
    web.route("GET", "cards/:id", ({ params, query }) =>
        mapHttpError(web, () =>
            ownerGetSamskaraCard(host.samskara.ownerEnv(), params.id ?? "", {
                scope: query.get("scope") ?? undefined,
                profile: query.get("profile") ?? undefined,
            }),
        ),
    );
    web.route("POST", "cards", ({ body }) =>
        mapHttpError(web, async () => {
            try {
                const result = await ownerAddSamskaraCard(host.samskara.ownerEnv(), body ?? {});

                invalidateSnapshots();

                return result;
            } catch (error) {
                invalidateSnapshots();

                throw error;
            }
        }),
    );
    web.route("PATCH", "cards/:id", ({ params, body }) =>
        mapHttpError(web, async () => {
            try {
                const result = await ownerUpdateSamskaraCard(
                    host.samskara.ownerEnv(),
                    params.id ?? "",
                    body ?? {},
                );

                invalidateSnapshots();

                return result;
            } catch (error) {
                invalidateSnapshots();

                throw error;
            }
        }),
    );
    web.route("DELETE", "cards/:id", ({ params, query }) =>
        mapHttpError(web, async () => {
            const payload = {
                scope: query.get("scope") ?? undefined,
                profile: query.get("profile") ?? undefined,
            };

            try {
                const result = await ownerDeleteSamskaraCard(
                    host.samskara.ownerEnv(),
                    params.id ?? "",
                    payload,
                );

                invalidateSnapshots();

                return result;
            } catch (error) {
                invalidateSnapshots();

                throw error;
            }
        }),
    );
    web.client("nadi-samskara.js");
}

function injectSnapshot(messages: Parameters<typeof prependSamskaraBlock>[0], text: string) {
    const next = prependSamskaraBlock(messages, text);

    return next === undefined ? undefined : { messages: next };
}

type VerifiedTurn = {
    rev: number;
    key: string;
    budget: number;
    headId: number;
    lastUserEntryId: number;
};

async function fetchVerifiedContext(
    host: NadiHost,
    conversationId: ConversationId,
    taskId: TaskId,
    target: SamskaraTarget,
    budget: number,
    key: string,
    abortSignal: AbortSignal | undefined,
    logOnce: (reason: SamskaraFailureReason) => void,
    isAlive: () => boolean,
    getCacheRev: () => number,
): Promise<{ fetchRev: number; fetched: SamskaraFetchSuccess } | undefined> {
    const fetchRev = getCacheRev();
    const fetched = await fetchSamskaraContext(target, abortSignal, { budget });

    if (abortSignal?.aborted) {
        abortSignal.throwIfAborted();

        return undefined;
    }

    if (!fetched.ok) {
        logOnce(fetched.reason);

        return undefined;
    }

    const after = await host.samskara.target(conversationId, taskId);

    if (
        after === undefined ||
        samskaraSnapshotKey(after, host.samskara.budgetTokens()) !== key ||
        !isAlive() ||
        getCacheRev() !== fetchRev
    ) {
        return undefined;
    }

    return { fetchRev, fetched };
}

function previewFromFetch(
    key: string,
    budget: number,
    fetched: SamskaraFetchSuccess,
    now: number,
): Snapshot {
    return {
        key,
        text: fetched.text,
        tokens: fetched.tokens,
        included: fetched.included,
        omitted: fetched.omitted,
        budget,
        scopes: fetched.scopes,
        cards: fetched.cards,
        capturedAt: now,
    };
}

function isOpeningNewTurn(messages: readonly { role: string }[]): boolean {
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i]!;

        if (message.role !== "system" && !isGroupCorrection(message)) {
            return message.role === "user";
        }
    }

    return false;
}

function liveConversation(host: NadiHost, id: ConversationId, isAlive: () => boolean) {
    return isAlive() && !host.hasConversationEnv?.(id) && !host.cwdOf?.(id)?.startsWith("eval://");
}

function buildSamskaraHook(
    host: NadiHost,
    snapshots: Map<ConversationId, Snapshot>,
    verifiedAt: Map<ConversationId, VerifiedTurn>,
    logOnce: (reason: SamskaraFailureReason) => void,
    isAlive: () => boolean,
    getCacheRev: () => number,
) {
    return hook(GenerationTask, {
        beforeRequest: async ({ messages }, api, context) => {
            if (!liveConversation(host, api.conversationId, isAlive)) {
                return undefined;
            }

            const clearPersisted = async (known?: SamskaraPersistedSnapshot | null) => {
                if (host.samskara.saveSnapshot === undefined) {
                    return;
                }

                const existing =
                    known === undefined
                        ? (await api.snapshot(SamskaraSnapshotDoc, api.conversationId, context))
                              ?.snapshot
                        : known;

                if (existing !== undefined && existing !== null) {
                    await host.samskara.saveSnapshot(api.conversationId, undefined, context);
                }
            };

            // Recheck at use; an extension hot reload can also run on the older host until restart.
            const stillAllowed = () =>
                isAlive() && host.samskara.injectionAllowed?.(api.conversationId) !== false;
            const target = await host.samskara.target(api.conversationId, api.taskId);

            if (target === undefined || !stillAllowed()) {
                verifiedAt.delete(api.conversationId);

                if (!stillAllowed()) {
                    await clearPersisted();
                }

                return undefined;
            }

            const budget = host.samskara.budgetTokens();
            const key = samskaraSnapshotKey(target, budget);

            // Shared chats (`shareable_only`) never persist or replay private state; keep fresh lookup.
            if (target.privacyTier === "shareable_only") {
                verifiedAt.delete(api.conversationId);
                await clearPersisted();

                const verified = await fetchVerifiedContext(
                    host,
                    api.conversationId,
                    api.taskId,
                    target,
                    budget,
                    key,
                    context.abortSignal,
                    logOnce,
                    isAlive,
                    getCacheRev,
                );

                if (verified === undefined || !stillAllowed()) {
                    return undefined;
                }

                rememberBounded(
                    snapshots,
                    api.conversationId,
                    previewFromFetch(key, budget, verified.fetched, Date.now()),
                );

                return injectSnapshot(messages, verified.fetched.text);
            }

            const dropStaleState = async (known?: SamskaraPersistedSnapshot | null) => {
                verifiedAt.delete(api.conversationId);
                snapshots.delete(api.conversationId);
                await clearPersisted(known);
            };

            const bindingStillValid = async (expectedRev: number): Promise<boolean> => {
                if (!stillAllowed() || getCacheRev() !== expectedRev) {
                    return false;
                }

                const latest = await host.samskara.target(api.conversationId, api.taskId);

                return (
                    latest !== undefined &&
                    samskaraSnapshotKey(latest, host.samskara.budgetTokens()) === key &&
                    stillAllowed() &&
                    getCacheRev() === expectedRev
                );
            };

            const cutoff = await host.samskara.cutoffView?.(
                api.conversationId,
                api.taskId,
                context,
            );

            if (cutoff === undefined || cutoff.userEntries.length === 0) {
                return undefined;
            }

            const firstUserEntryId = cutoff.userEntries[0]!.entryId;
            const lastUserEntryId = cutoff.userEntries[cutoff.userEntries.length - 1]!.entryId;
            const persisted = (await api.snapshot(SamskaraSnapshotDoc, api.conversationId, context))
                ?.snapshot;
            const lastVerified = verifiedAt.get(api.conversationId);

            // Within the same turn with no card writes or restarts, reuse the already-verified snapshot.
            if (
                persisted !== undefined &&
                lastVerified !== undefined &&
                lastVerified.rev === getCacheRev() &&
                lastVerified.key === key &&
                lastVerified.headId === cutoff.headId &&
                lastVerified.lastUserEntryId === lastUserEntryId
            ) {
                const injected = applyPersistedSnapshotInjection(
                    messages,
                    cutoff.userEntries,
                    persisted,
                );

                if (injected !== undefined) {
                    if (await bindingStillValid(lastVerified.rev)) {
                        return { messages: injected };
                    }

                    // Recheck failed after cutoff/snapshot awaits: if only cacheRev bumped on a still-valid
                    // binding, fall through to fresh verification; otherwise revoke and drop stored copy.
                    const latest = stillAllowed()
                        ? await host.samskara.target(api.conversationId, api.taskId)
                        : undefined;

                    if (
                        latest === undefined ||
                        samskaraSnapshotKey(latest, host.samskara.budgetTokens()) !== key ||
                        !stillAllowed()
                    ) {
                        await dropStaleState(persisted);

                        return undefined;
                    }
                }
            }

            // At turn start, after any card write in Nadi, after restart/reload, or on first/fork turn:
            // always verify against current authorized memory. Fail closed (inject nothing) on error.
            const verified = await fetchVerifiedContext(
                host,
                api.conversationId,
                api.taskId,
                target,
                budget,
                key,
                context.abortSignal,
                logOnce,
                isAlive,
                getCacheRev,
            );

            if (verified === undefined || !stillAllowed()) {
                verifiedAt.delete(api.conversationId);

                return undefined;
            }

            const { fetchRev, fetched } = verified;

            const recordVerified = () => {
                rememberBounded(
                    snapshots,
                    api.conversationId,
                    previewFromFetch(key, budget, fetched, Date.now()),
                );
                rememberBounded(verifiedAt, api.conversationId, {
                    rev: fetchRev,
                    key,
                    budget,
                    headId: cutoff.headId,
                    lastUserEntryId,
                });
            };

            if (fetched.text === "") {
                await clearPersisted(persisted ?? null);

                if (await bindingStillValid(fetchRev)) {
                    recordVerified();
                } else {
                    verifiedAt.delete(api.conversationId);
                    snapshots.delete(api.conversationId);
                }

                return undefined;
            }

            const fromFork = persisted === undefined;
            const candidate = fromFork
                ? await host.samskara.parentSnapshot?.(api.conversationId, context)
                : persisted;

            if (!(await bindingStillValid(fetchRev))) {
                await dropStaleState(persisted ?? null);

                return undefined;
            }

            const reconciled =
                candidate === undefined
                    ? { reuse: false as const }
                    : reconcilePersistedSnapshot({
                          candidate,
                          fresh: fetched,
                          target,
                          key,
                          budget,
                          headId: cutoff.headId,
                          userEntries: cutoff.userEntries,
                          openingNewTurn: isOpeningNewTurn(messages),
                          fromFork,
                      });
            const nextSnapshot = reconciled.reuse
                ? reconciled.snapshot
                : buildFreshPersistedSnapshot(
                      target,
                      key,
                      budget,
                      cutoff.headId,
                      firstUserEntryId,
                      fetched,
                  );
            const shouldSave = !reconciled.reuse || reconciled.changed;
            const injected = applyPersistedSnapshotInjection(
                messages,
                cutoff.userEntries,
                nextSnapshot,
            );

            if (injected === undefined) {
                return undefined;
            }

            if (shouldSave && host.samskara.saveSnapshot !== undefined) {
                await host.samskara.saveSnapshot(api.conversationId, nextSnapshot, context);

                if (!(await bindingStillValid(fetchRev))) {
                    await dropStaleState(nextSnapshot);

                    return undefined;
                }
            }

            recordVerified();

            return { messages: injected };
        },
    });
}

export default function samskaraExtension(host: NadiHost, web: ExtensionWeb) {
    const snapshots = new Map<ConversationId, Snapshot>();
    const verifiedAt = new Map<ConversationId, VerifiedTurn>();
    const logged = new Set<SamskaraFailureReason>();
    let alive = true;
    let cacheRev = 0;

    const invalidateSnapshots = () => {
        cacheRev++;
        snapshots.clear();
        verifiedAt.clear();
    };

    const isAlive = () => alive && host.hasExtension(SAMSKARA_EXTENSION_NAME);
    const unregisterReplayCheck = host.samskara.registerReplayCheck?.((id) => {
        if (!isAlive()) {
            return false;
        }

        const entry = verifiedAt.get(id);

        return (
            entry !== undefined &&
            entry.rev === cacheRev &&
            entry.budget === host.samskara.budgetTokens()
        );
    });

    web.onDispose(() => {
        alive = false;
        unregisterReplayCheck?.();
        invalidateSnapshots();
    });

    const logOnce = (reason: SamskaraFailureReason) => {
        if (!logged.has(reason)) {
            logged.add(reason);
            host.samskara.log(`samskara: context unavailable (${reason})`);
        }
    };

    registerSamskaraRoutes(host, web, snapshots, invalidateSnapshots);

    return defineExtension({
        name: SAMSKARA_EXTENSION_NAME,
        sections: [toolSection("samskara_memory", "samsk_search", () => SAMSKARA_TOOL_GUIDE)],
        hooks: [buildSamskaraHook(host, snapshots, verifiedAt, logOnce, isAlive, () => cacheRev)],
        tools: buildSamskaraTools(host, isAlive, invalidateSnapshots),
    });
}
