// Group @mention parsing, autocomplete matching, and insertion with exact parity to
// `addressed()` in `src/server/nadi/bots/coordination/groups.ts`.

const MENTION_TAIL = String.raw`[\p{L}\p{M}\p{N}_]|[.\p{Pd}][\p{L}\p{M}\p{N}_]`;
const MENTION_WORD = /[\p{L}\p{M}\p{N}_]+(?:[.\p{Pd}][\p{L}\p{M}\p{N}_]+)*/uy;
const MENTION_BOUNDARY = /(?<![\p{L}\p{M}\p{N}_%+-])@/gu;
const ACTIVE_MENTION = /(?<![\p{L}\p{M}\p{N}_%+-])@([^\n@]*)$/u;
const TAIL_WORD = /^[\p{L}\p{M}\p{N}_.-]*/u;

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Valid spellings for a member name: trimmed full name and space-stripped compact form. */
export function memberSpellings(member) {
    const name = String(member?.name ?? "");

    return [name.trim(), name.replace(/\s+/g, "")].filter(Boolean);
}

function longestMention(names, text, start) {
    let longest = 0;
    const found = new Set();

    for (const { member, length, pattern } of names) {
        pattern.lastIndex = start;

        if (length < longest || !pattern.test(text)) {
            continue;
        }

        if (length > longest) {
            found.clear();
            longest = length;
        }

        found.add(member.id);
    }

    return { length: longest, found };
}

function compileMemberNames(known) {
    return known.flatMap((member) =>
        memberSpellings(member).map((name) => ({
            member,
            length: name.length,
            pattern: new RegExp(`${escapeRegExp(name)}(?!${MENTION_TAIL})`, "iuy"),
        })),
    );
}

function scanGroupMentions(text, members, known = members) {
    const raw = String(text ?? "");

    if (raw.trim() === "") {
        return {
            named: [],
            unresolved: [],
            unresolvedSpans: [],
            resolvedSpans: [],
            broadcast: true,
        };
    }

    const roster = new Set(members.map(({ id }) => id));
    const names = compileMemberNames(known);
    const named = new Set();
    const unresolved = new Set();
    const unresolvedSpans = [];
    const resolvedSpans = [];

    for (const at of raw.matchAll(MENTION_BOUNDARY)) {
        const start = at.index + 1;
        const { length, found } = longestMention(names, raw, start);
        const current = [...found].filter((id) => roster.has(id));

        if (current.length === 1) {
            named.add(current[0]);
            resolvedSpans.push({
                start: at.index,
                end: start + length,
                text: raw.slice(at.index, start + length),
                botId: current[0],
            });
        } else if (length > 0) {
            const token = raw.slice(at.index, start + length);

            unresolved.add(token);
            unresolvedSpans.push({ start: at.index, end: start + length, text: token });
        } else {
            MENTION_WORD.lastIndex = start;
            const word = MENTION_WORD.exec(raw)?.[0];

            if (word !== undefined) {
                const token = `@${word}`;

                unresolved.add(token);
                unresolvedSpans.push({ start: at.index, end: start + word.length, text: token });
            }
        }
    }

    return {
        named: members.filter(({ id }) => named.has(id)).map(({ id }) => id),
        unresolved: [...unresolved],
        unresolvedSpans,
        resolvedSpans,
        broadcast: named.size === 0 && unresolved.size === 0,
    };
}

/**
 * Parse `@mentions` in a group draft using the server's exact `addressed()` grammar.
 * Returns `{ named, unresolved, broadcast }`.
 */
export function parseGroupMentions(text, members, known = members) {
    const { named, unresolved, broadcast } = scanGroupMentions(text, members, known);

    return { named, unresolved, broadcast };
}

/**
 * Non-overlapping resolved `@mention` spans in `text` for message pill decoration and composer highlight.
 * Uses the exact same boundary and longest-match grammar as server `addressed()`.
 */
export function findMentionSpans(text, members) {
    if (!text || !Array.isArray(members) || members.length === 0) {
        return [];
    }

    const raw = String(text);
    const names = compileMemberNames(members);
    const spans = [];
    let cursor = 0;

    for (const at of raw.matchAll(MENTION_BOUNDARY)) {
        if (at.index < cursor) {
            continue;
        }

        const start = at.index + 1;
        const { length, found } = longestMention(names, raw, start);

        if (length === 0 || found.size === 0) {
            continue;
        }

        const end = start + length;

        spans.push({
            start: at.index,
            end,
            text: raw.slice(at.index, end),
            botId: found.size === 1 ? [...found][0] : "",
        });
        cursor = end;
    }

    return spans;
}

const SKIP_MENTION_PARENT = "code, pre, a, .group-mention-pill, script, style, textarea, input";

/**
 * Post-sanitization DOM decorator: turns resolved `@mention` text into visual pill spans while
 * skipping code blocks, links, existing pills, and email addresses.
 */
export function decorateGroupMentions(root, members) {
    if (!root || !Array.isArray(members) || members.length === 0) {
        return;
    }

    const doc = root.ownerDocument ?? document;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let current = walker.nextNode();

    while (current) {
        const parent = current.parentElement;

        if (
            current.nodeValue &&
            current.nodeValue.includes("@") &&
            parent &&
            !parent.closest(SKIP_MENTION_PARENT)
        ) {
            nodes.push(current);
        }

        current = walker.nextNode();
    }

    for (const node of nodes) {
        const value = node.nodeValue ?? "";
        const spans = findMentionSpans(value, members);

        if (spans.length === 0) {
            continue;
        }

        const fragment = doc.createDocumentFragment();
        let last = 0;

        for (const span of spans) {
            if (span.start > last) {
                fragment.append(doc.createTextNode(value.slice(last, span.start)));
            }

            const pill = doc.createElement("span");

            pill.className = "group-mention-pill";

            if (span.botId) {
                pill.dataset.botId = span.botId;
            }

            pill.textContent = span.text;
            fragment.append(pill);
            last = span.end;
        }

        if (last < value.length) {
            fragment.append(doc.createTextNode(value.slice(last)));
        }

        node.replaceWith(fragment);
    }
}

/**
 * Detect an active `@query` at `caret` for the group mention autocomplete popover.
 * Supports multi-word names without staying open across normal prose after a space.
 */
export function groupMentionAt(text, caret, members = []) {
    const value = String(text ?? "");
    const pos = Math.max(0, Math.min(caret ?? value.length, value.length));
    const match = ACTIVE_MENTION.exec(value.slice(0, pos));

    if (!match) {
        return null;
    }

    const query = match[1];

    if (/\s/.test(query)) {
        if (/\s$/.test(query)) {
            return null;
        }

        const lowered = query.toLowerCase();
        const matchesMultiWord = members.some((member) =>
            member.name.trim().toLowerCase().startsWith(lowered),
        );

        if (!matchesMultiWord) {
            return null;
        }
    }

    const rest = TAIL_WORD.exec(value.slice(pos))?.[0] ?? "";

    return {
        start: pos - query.length - 1,
        end: pos + rest.length,
        query,
    };
}

/**
 * Rank and filter eligible group members for `@query`, matching trimmed and space-stripped names
 * and flagging duplicate display names so the UI can disambiguate them.
 */
export function suggestGroupMembers(members, query = "") {
    const raw = String(query ?? "");
    const lowered = raw.trim().toLowerCase();
    const compact = raw.replace(/\s+/g, "").toLowerCase();
    const counts = new Map();

    for (const member of members) {
        const key = member.name.trim().toLowerCase();

        counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    const scored = [];

    for (let index = 0; index < members.length; index++) {
        const member = members[index];
        const trimmed = member.name.trim();
        const nameLower = trimmed.toLowerCase();
        const compactLower = trimmed.replace(/\s+/g, "").toLowerCase();
        const duplicate = (counts.get(nameLower) ?? 0) > 1;

        if (lowered === "") {
            scored.push({ member, duplicate, score: 0, index, hits: [] });
            continue;
        }

        const directAt = nameLower.indexOf(lowered);
        const compactAt = compact ? compactLower.indexOf(compact) : -1;

        if (directAt === -1 && compactAt === -1) {
            continue;
        }

        const score =
            directAt === 0
                ? nameLower === lowered
                    ? 4
                    : 3
                : compactAt === 0
                  ? 2
                  : directAt > 0
                    ? 1
                    : 0;
        const hits =
            directAt >= 0
                ? Array.from({ length: lowered.length }, (_, offset) => directAt + offset)
                : [];

        scored.push({ member, duplicate, score, index, hits });
    }

    scored.sort((a, b) => b.score - a.score || a.index - b.index);

    return scored.map(({ member, duplicate, hits }) => ({ member, duplicate, hits }));
}

/**
 * Replace the active `@query` range with `@Name` and a trailing space when not already followed by whitespace.
 */
export function applyGroupMention(text, mention, member) {
    const value = String(text ?? "");
    const inserted = `@${member.name.trim()}`;
    const rest = value.slice(mention.end);
    const space = /^\s/.test(rest) ? "" : " ";
    const nextText = `${value.slice(0, mention.start)}${inserted}${space}${rest}`;

    return {
        text: nextText,
        caret: mention.start + inserted.length + 1,
    };
}

/*
 * Picked mentions (contract v2): a bot picked from autocomplete is an entity `{ botId, label }` kept beside the draft.
 * It holds while its `@label` stays whole in the words; an edit inside it drops it. `@text` typed by hand is plain text:
 * it never blocks Send and never picks a bot (`@karpathy`, `@dataclass`, `@scope/pkg`, emails).
 */

/** Where each picked mention's `@label` stands whole in `text`, in order, without overlaps. */
export function pickedMentionSpans(text, mentions) {
    const raw = String(text ?? "");
    const spans = [];

    for (const mention of mentions ?? []) {
        const label = String(mention?.label ?? "").trim();

        if (label === "") {
            continue;
        }

        const pattern = new RegExp(
            `(?<![\\p{L}\\p{M}\\p{N}_%+-])@${escapeRegExp(label)}(?!${MENTION_TAIL})`,
            "giu",
        );

        for (const match of raw.matchAll(pattern)) {
            spans.push({
                start: match.index,
                end: match.index + match[0].length,
                text: match[0],
                botId: mention.botId,
            });
        }
    }

    spans.sort((a, b) => a.start - b.start || b.end - a.end);

    return spans.filter((span, index) => index === 0 || span.start >= spans[index - 1].end);
}

/** The picked mentions still whole in `text`, one per bot: what a draft keeps after an edit. */
export function keptMentions(text, mentions) {
    const present = new Set(pickedMentionSpans(text, mentions).map(({ botId }) => botId));
    const seen = new Set();

    return (mentions ?? []).filter(({ botId }) => {
        if (!present.has(botId) || seen.has(botId)) {
            return false;
        }

        seen.add(botId);

        return true;
    });
}

/** Picked mentions whose bot is no longer in the roster: Send waits until they are removed or picked again. */
export function departedMentions(mentions, members) {
    const roster = new Set((members ?? []).map(({ id }) => id));

    return (mentions ?? []).filter(({ botId }) => !roster.has(botId));
}

function nearlyEqual(a, b) {
    if (Math.abs(a.length - b.length) > 1) {
        return false;
    }

    let i = 0;
    let j = 0;
    let edits = 0;

    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) {
            i++;
            j++;
            continue;
        }

        if (++edits > 1) {
            return false;
        }

        if (a.length > b.length) {
            i++;
        } else if (b.length > a.length) {
            j++;
        } else {
            i++;
            j++;
        }
    }

    return edits + (a.length - i) + (b.length - j) <= 1;
}

/**
 * The first hand-typed `@word` outside picked mentions that closely matches a member (a prefix of the name, the name
 * itself, or one letter off): a quiet hint that it goes to nobody in particular. Never a block.
 */
export function mentionHint(text, members, mentions = []) {
    const raw = String(text ?? "");
    const picked = pickedMentionSpans(raw, mentions);

    for (const at of raw.matchAll(MENTION_BOUNDARY)) {
        if (picked.some((span) => at.index >= span.start && at.index < span.end)) {
            continue;
        }

        MENTION_WORD.lastIndex = at.index + 1;
        const word = MENTION_WORD.exec(raw)?.[0];

        if (word === undefined || word.length < 2) {
            continue;
        }

        const token = word.toLowerCase();
        const member = (members ?? []).find((each) => {
            const name = String(each.name ?? "")
                .trim()
                .toLowerCase();
            const compact = name.replace(/\s+/g, "");

            return (
                name.startsWith(token) ||
                compact.startsWith(token) ||
                (token.length >= 4 && nearlyEqual(token, compact))
            );
        });

        if (member !== undefined) {
            // A multi-word name typed in full is replaced whole, not just its first word.
            const full = member.name.trim();
            const typed = raw.slice(at.index + 1, at.index + 1 + full.length);
            const length = typed.toLowerCase() === full.toLowerCase() ? full.length : word.length;

            return {
                start: at.index,
                end: at.index + 1 + length,
                token: raw.slice(at.index, at.index + 1 + length),
                member,
            };
        }
    }

    return null;
}

/** Turn a hinted hand-typed `@word` into the picked member: the words and the picked list after it. */
export function pickHinted(text, hint, mentions = []) {
    const raw = String(text ?? "");
    const label = hint.member.name.trim();
    const inserted = `@${label}`;

    return {
        text: `${raw.slice(0, hint.start)}${inserted}${raw.slice(hint.end)}`,
        caret: hint.start + inserted.length,
        mentions: [
            ...mentions.filter(({ botId }) => botId !== hint.member.id),
            { botId: hint.member.id, label },
        ],
    };
}
