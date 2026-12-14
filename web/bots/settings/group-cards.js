// Pure helpers for group threads: room artifact aggregation, monochrome tool icon mapping,
// inline Ask/Secret timeline placement, and auto-fold state (`h2-auto-open`).

const TOOL_ICONS = new Map([
    ["read", "book"],
    ["edit", "pencil"],
    ["write", "file-plus"],
    ["bash", "terminal"],
    ["antigravity", "terminal"],
    ["shell", "terminal"],
    ["terminal", "terminal"],
    ["grep", "search"],
    ["find", "search"],
    ["search", "search"],
    ["web_search", "search"],
    ["ls", "folder"],
    ["artifact", "artifact"],
    ["codemode", "command"],
    ["browser", "globe"],
    ["read_page", "globe"],
    ["fetch", "download"],
    ["subagent", "fork"],
    ["delegate", "fork"],
    ["memory", "memory"],
    ["samskara", "memory"],
    ["ask", "chat"],
    ["request_secret", "key"],
    ["secret", "key"],
    ["schedule", "clock"],
    ["routine", "clock"],
]);

/** Native Nadi monochrome SVG icon name for a group tool call (zero emojis). */
export function toolIconName(name) {
    const raw = String(name ?? "")
        .trim()
        .toLowerCase();

    if (TOOL_ICONS.has(raw)) {
        return TOOL_ICONS.get(raw);
    }

    const tail = raw.split(/[.:/]/).pop() ?? raw;

    if (TOOL_ICONS.has(tail)) {
        return TOOL_ICONS.get(tail);
    }

    if (/search|grep|find/.test(raw)) {
        return "search";
    }

    if (/read|doc|book|note/.test(raw)) {
        return "book";
    }

    if (/edit|patch|update/.test(raw)) {
        return "pencil";
    }

    if (/write|create/.test(raw)) {
        return "file-plus";
    }

    if (/shell|bash|exec|run|term/.test(raw)) {
        return "terminal";
    }

    if (/browser|web|url|http|page/.test(raw)) {
        return "globe";
    }

    if (/artifact|chart|diagram/.test(raw)) {
        return "artifact";
    }

    if (/secret|vault|key/.test(raw)) {
        return "key";
    }

    return "plug";
}

/**
 * Unique published artifacts across a group's messages, grouped by `(roomId, id)` with all
 * published versions sorted ascending and entries ordered newest-first.
 */
export function collectRoomArtifacts(messages) {
    const byKey = new Map();

    for (const message of messages ?? []) {
        const list = message?.activity?.artifacts;

        if (!Array.isArray(list)) {
            continue;
        }

        for (const item of list) {
            if (!item || item.roomId === undefined || !item.id || item.version === undefined) {
                continue;
            }

            const key = `${item.roomId}:${item.id}`;
            let entry = byKey.get(key);

            if (!entry) {
                entry = {
                    key,
                    roomId: item.roomId,
                    id: item.id,
                    title: item.title || item.id,
                    versions: [],
                    lastAt: 0,
                };
                byKey.set(key, entry);
            }

            if (!entry.versions.some((each) => each.version === item.version)) {
                entry.versions.push({
                    version: item.version,
                    createdAt: message.at ?? 0,
                });
            }

            if ((message.at ?? 0) >= entry.lastAt) {
                entry.title = item.title || entry.title;
                entry.lastAt = message.at ?? entry.lastAt;
            }
        }
    }

    const out = [];

    for (const entry of byKey.values()) {
        entry.versions.sort((a, b) => a.version - b.version);
        out.push({
            ...entry,
            latestVersion: entry.versions.at(-1)?.version,
        });
    }

    out.sort((a, b) => b.lastAt - a.lastAt);

    return out;
}

/**
 * Build an interleaved timeline of messages and inline pending cards.
 * Each card is anchored right after the last message at or before `card.createdAt`
 * (or at the end when at the bottom of the thread), and tagged with `laterCount`:
 * the number of newer non-roster messages that arrived after it.
 */
export function buildGroupTimeline(messages, pendingCards, tasks = []) {
    const items = withCards(messages, pendingCards);

    // A task's line stays where it was asked, before whatever was said later.
    for (const task of [...tasks].sort((a, b) => a.at - b.at)) {
        const later = items.findIndex(
            (item) => (item.message?.at ?? item.card?.createdAt ?? item.task?.at) > task.at,
        );

        items.splice(later === -1 ? items.length : later, 0, { kind: "task", task });
    }

    return items;
}

function withCards(messages, pendingCards) {
    const list = Array.isArray(messages) ? messages : [];
    const cards = Array.isArray(pendingCards) ? [...pendingCards] : [];

    cards.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));

    if (cards.length === 0) {
        return list.map((message) => ({ kind: "message", message }));
    }

    const items = [];
    let cardIndex = 0;

    const countLater = (fromMessageIndex) => {
        let count = 0;

        for (let i = fromMessageIndex; i < list.length; i++) {
            const msg = list[i];

            if (msg && msg.kind !== "roster") {
                count += 1;
            }
        }

        return count;
    };

    for (let i = 0; i < list.length; i++) {
        const message = list[i];
        const msgAt = message?.at ?? 0;

        // Place any pending card created strictly before this non-roster message ahead of it.
        while (cardIndex < cards.length) {
            const card = cards[cardIndex];
            const cardAt = card?.createdAt ?? Number.POSITIVE_INFINITY;

            if (message?.kind !== "roster" && cardAt < msgAt) {
                items.push({
                    kind: "card",
                    card,
                    laterCount: countLater(i),
                });
                cardIndex += 1;
            } else {
                break;
            }
        }

        items.push({ kind: "message", message });
    }

    while (cardIndex < cards.length) {
        items.push({
            kind: "card",
            card: cards[cardIndex],
            laterCount: 0,
        });
        cardIndex += 1;
    }

    return items;
}

/**
 * Auto-fold state for an inline group Ask/Secret card (`h2-auto-open`):
 * - Starts open at the bottom of the thread (`laterCount === 0`).
 * - Manual toggle (`{ expanded, atLaterCount }`) sticks until a newer reply arrives.
 * - Whenever a newer reply arrives (`laterCount > 0` and > `atLaterCount`), automatically folds
 *   to the compact inline banner so the owner can keep chatting and answer later.
 */
export function isCardFolded(laterCount, manualState = null) {
    const later = Math.max(0, Number(laterCount) || 0);

    if (manualState !== null && manualState.atLaterCount === later) {
        return !manualState.expanded;
    }

    return later > 0;
}

/** Compact inline banner text when a pending Ask/Secret card is folded. */
export function compactCardSummary(card, botName) {
    const who = botName || "Bot";

    if (card?.tool === "antigravity") {
        return { who, detail: "proposes an Antigravity Host launch", cta: "Review" };
    }

    if (card?.tool === "request_secret") {
        const key = card.secret?.name;

        return {
            who,
            detail: key ? `requests secret ${key}` : "requests a secret",
            cta: "Enter",
        };
    }

    const total = Array.isArray(card?.form?.fields) ? card.form.fields.length : 1;
    const noun = total === 1 ? "question" : "questions";

    return {
        who,
        detail: `asks · ${total} ${noun}`,
        cta: "Answer",
    };
}

/** The tracked tasks a call started, by their receipts' ids. A status check starts none. */
export function startedTasks(call, resultText) {
    const id = call.args?.id;
    const starts =
        call.name === "bot_delegate"
            ? !(typeof id === "string" && id.trim())
            : call.name === "codemode" &&
              /bot_delegate/.test(call.args?.code ?? "") &&
              /\bbrief\b/.test(call.args.code);

    return starts ? [...new Set((resultText ?? "").match(/\bdelegation-\d+\b/g) ?? [])] : [];
}
