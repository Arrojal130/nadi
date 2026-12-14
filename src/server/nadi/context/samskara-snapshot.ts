/**
 * Request-local Samskara snapshot verification, fork reuse, delta anchoring, and injection.
 * Keeps the first user message's memory block byte-stable across restarts and card additions/edits
 * while failing closed on deletions, redactions, scope/budget changes, compaction, or unverifiable provenance.
 */
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { isGroupCorrection } from "../bots/coordination/delegations.ts";
import type { SamskaraPersistedSnapshot, SamskaraSnapshotDelta } from "../../storage/docs.ts";
import {
    prependBlockToUserMessage,
    renderSamskaraDeltaBlock,
    type SamskaraCardSummary,
    type SamskaraFetchSuccess,
    type SamskaraTarget,
} from "./samskara-context.ts";

export type CutoffUserEntry = {
    entryId: number;
    timestamp: number;
};

export type SamskaraCutoffView = {
    headId: number;
    userEntries: readonly CutoffUserEntry[];
};

const REDACTION_MARKER = /\[\s*redacted\s*\]/i;

/** Stable provenance key binding a card id to its authorized scope and target. */
export function cardProvenanceKey(
    card: Pick<SamskaraCardSummary, "id" | "scope" | "target">,
): string {
    return `${card.id}\0${card.scope}\0${card.target ?? ""}`;
}

/** Deterministic content signature for detecting edits or redactions on an active card. */
export function cardContentSignature(card: SamskaraCardSummary): string {
    return JSON.stringify([
        card.kind,
        card.always === true,
        card.titleStale === true,
        card.title ?? "",
        card.rule ?? "",
        card.status ?? "active",
    ]);
}

function isRedactedCard(card: SamskaraCardSummary): boolean {
    return REDACTION_MARKER.test(card.title ?? "") || REDACTION_MARKER.test(card.rule ?? "");
}

function splitRenderedLines(text: string): string[] {
    return text.split("\n").filter((line) => line !== "");
}

function buildCardMap(
    cards: readonly SamskaraCardSummary[],
): Map<string, SamskaraCardSummary> | undefined {
    const byKey = new Map<string, SamskaraCardSummary>();

    for (const card of cards) {
        if (!card.id || !card.scope || (card.status !== undefined && card.status !== "active")) {
            return undefined;
        }

        const key = cardProvenanceKey(card);

        if (byKey.has(key)) {
            return undefined;
        }

        byKey.set(key, card);
    }

    return byKey;
}

function cardsRecord(cards: readonly SamskaraCardSummary[]): Record<string, string> {
    const out: Record<string, string> = {};

    for (const card of cards) {
        out[cardProvenanceKey(card)] = cardContentSignature(card);
    }

    return out;
}

/** Match retained cutoff user entries 1-to-1 against `messages` user slots; returns undefined on mismatch. */
export function resolveUserMessageIndices(
    messages: readonly Message[],
    userEntries: readonly CutoffUserEntry[],
): number[] | undefined {
    const indices: number[] = [];

    for (let index = 0; index < messages.length; index++) {
        const message = messages[index];

        if (message?.role === "user" && !isGroupCorrection(message)) {
            indices.push(index);
        }
    }

    if (indices.length === 0 || indices.length !== userEntries.length) {
        return undefined;
    }

    for (let i = 0; i < indices.length; i++) {
        const msg = messages[indices[i]!] as UserMessage;

        if (msg.timestamp !== userEntries[i]!.timestamp) {
            return undefined;
        }
    }

    return indices;
}

/** Build a fresh base snapshot anchored to the conversation's first retained user entry. */
export function buildFreshPersistedSnapshot(
    target: SamskaraTarget,
    key: string,
    budget: number,
    headId: number,
    firstUserEntryId: number,
    fresh: SamskaraFetchSuccess,
): SamskaraPersistedSnapshot {
    return {
        key,
        botId: target.botId,
        ...(target.profile === undefined ? {} : { profile: target.profile }),
        placement: target.placement,
        budget,
        headId,
        baseAnchorEntryId: firstUserEntryId,
        baseText: fresh.text,
        baseCards: cardsRecord(fresh.cards),
        deltas: [],
    };
}

function allRetainedCardsVerified(
    retainedSigs: ReadonlyMap<string, string>,
    freshByKey: ReadonlyMap<string, SamskaraCardSummary>,
): boolean {
    for (const [key, prevSig] of retainedSigs) {
        const current = freshByKey.get(key);

        if (current === undefined) {
            return false;
        }

        if (isRedactedCard(current) && cardContentSignature(current) !== prevSig) {
            return false;
        }
    }

    return true;
}

/**
 * Reconcile a persisted snapshot (the conversation's own, or its direct parent's when `fromFork` is true)
 * against a fresh authorized lookup.
 * For forks, enforces private-owner bot/profile/placement/budget equality and exact line-by-line
 * presence of the parent's first block (labels and notices included) in the fork's fresh block.
 */
export function reconcilePersistedSnapshot(input: {
    candidate: SamskaraPersistedSnapshot;
    fresh: SamskaraFetchSuccess;
    target: SamskaraTarget;
    key: string;
    budget: number;
    headId: number;
    userEntries: readonly CutoffUserEntry[];
    openingNewTurn: boolean;
    fromFork?: boolean;
}): { reuse: true; snapshot: SamskaraPersistedSnapshot; changed: boolean } | { reuse: false } {
    const {
        candidate,
        fresh,
        target,
        key,
        budget,
        headId,
        userEntries,
        openingNewTurn,
        fromFork = false,
    } = input;

    if (
        candidate.headId !== headId ||
        userEntries.length === 0 ||
        candidate.baseAnchorEntryId !== userEntries[0]!.entryId ||
        fresh.text === "" ||
        fresh.cards.length === 0 ||
        Object.keys(candidate.baseCards).length === 0
    ) {
        return { reuse: false };
    }

    if (fromFork) {
        if (
            target.privacyTier !== "private" ||
            candidate.botId !== target.botId ||
            candidate.profile !== target.profile ||
            candidate.placement !== target.placement ||
            candidate.budget !== budget
        ) {
            return { reuse: false };
        }

        const freshLines = new Set(splitRenderedLines(fresh.text));
        const parentBaseLines = splitRenderedLines(candidate.baseText);

        if (
            parentBaseLines.length === 0 ||
            !parentBaseLines.every((line) => freshLines.has(line))
        ) {
            return { reuse: false };
        }
    } else {
        if (candidate.key !== key) {
            return { reuse: false };
        }

        const validEntryIds = new Set(userEntries.map((entry) => entry.entryId));

        for (const delta of candidate.deltas) {
            if (!validEntryIds.has(delta.anchorEntryId)) {
                return { reuse: false };
            }
        }
    }

    const freshByKey = buildCardMap(fresh.cards);

    if (freshByKey === undefined) {
        return { reuse: false };
    }

    const existingDeltas = fromFork ? [] : candidate.deltas;
    const retainedSigs = new Map<string, string>(Object.entries(candidate.baseCards));

    for (const delta of existingDeltas) {
        for (const [cardKey, sig] of Object.entries(delta.cards)) {
            retainedSigs.set(cardKey, sig);
        }
    }

    if (!allRetainedCardsVerified(retainedSigs, freshByKey)) {
        return { reuse: false };
    }

    const diffCards: SamskaraCardSummary[] = [];

    for (const card of fresh.cards) {
        const cardKey = cardProvenanceKey(card);
        const prevSig = retainedSigs.get(cardKey);

        if (prevSig === undefined || prevSig !== cardContentSignature(card)) {
            diffCards.push(card);
        }
    }

    const lastUserEntryId = userEntries[userEntries.length - 1]!.entryId;
    const canAnchorDelta =
        (fromFork || openingNewTurn) &&
        lastUserEntryId !== candidate.baseAnchorEntryId &&
        !existingDeltas.some((delta) => delta.anchorEntryId === lastUserEntryId);

    if (fromFork && diffCards.length > 0 && !canAnchorDelta) {
        return { reuse: false };
    }

    const baseSnapshot: SamskaraPersistedSnapshot = fromFork
        ? {
              key,
              botId: target.botId,
              ...(target.profile === undefined ? {} : { profile: target.profile }),
              placement: target.placement,
              budget,
              headId,
              baseAnchorEntryId: candidate.baseAnchorEntryId,
              baseText: candidate.baseText,
              baseCards: { ...candidate.baseCards },
              deltas: [],
          }
        : candidate;

    if (diffCards.length === 0 || !canAnchorDelta) {
        return { reuse: true, changed: fromFork, snapshot: baseSnapshot };
    }

    const deltaText = renderSamskaraDeltaBlock(
        diffCards,
        fresh.scopes,
        target,
        fresh.isIndex === true,
    );

    if (deltaText === "") {
        return { reuse: true, changed: fromFork, snapshot: baseSnapshot };
    }

    const nextDelta: SamskaraSnapshotDelta = {
        anchorEntryId: lastUserEntryId,
        text: deltaText,
        cards: cardsRecord(diffCards),
    };

    return {
        reuse: true,
        changed: true,
        snapshot: {
            ...baseSnapshot,
            deltas: [...baseSnapshot.deltas, nextDelta],
        },
    };
}

/**
 * Request-locally inject the frozen base block and all anchored deltas into their verified user messages.
 * Returns undefined if any anchor cannot be resolved in the cutoff view.
 */
export function applyPersistedSnapshotInjection(
    messages: readonly Message[],
    userEntries: readonly CutoffUserEntry[],
    snapshot: SamskaraPersistedSnapshot,
): readonly Message[] | undefined {
    if (snapshot.baseText === "") {
        return undefined;
    }

    const userMsgIndices = resolveUserMessageIndices(messages, userEntries);

    if (userMsgIndices === undefined) {
        return undefined;
    }

    const indexByEntryId = new Map<number, number>();

    for (let i = 0; i < userEntries.length; i++) {
        indexByEntryId.set(userEntries[i]!.entryId, userMsgIndices[i]!);
    }

    const baseIndex = indexByEntryId.get(snapshot.baseAnchorEntryId);

    if (baseIndex === undefined) {
        return undefined;
    }

    const insertions = new Map<number, string[]>([[baseIndex, [snapshot.baseText]]]);

    for (const delta of snapshot.deltas) {
        const msgIndex = indexByEntryId.get(delta.anchorEntryId);

        if (msgIndex === undefined) {
            return undefined;
        }

        const list = insertions.get(msgIndex) ?? [];

        list.push(delta.text);
        insertions.set(msgIndex, list);
    }

    const next = [...messages];

    for (const [msgIndex, texts] of insertions) {
        let updated = next[msgIndex] as UserMessage;

        for (let i = texts.length - 1; i >= 0; i--) {
            updated = prependBlockToUserMessage(updated, texts[i]!);
        }

        next[msgIndex] = updated;
    }

    return next;
}
