import { useRef, useState } from "preact/hooks";
import { ProfileChatLink } from "../../bots/bot-profile.js";
import { foldedMatch } from "../transcript/format/fold-case.js";
import { allSidebarProfileSessions, profileSessions } from "../../bots/profile-session-list.js";
import {
    archiveAction,
    BulkSelectBar,
    BulkSelectCheckbox,
    isSessionMoving,
    pinAction,
    SessionActionBar,
    useBulkSelect,
} from "../list/session-actions.js";
import {
    displaySessionTitle,
    sessionTitleStatusClass,
    sessionVisualState,
    sheenDelayStyle,
    workingSheenClass,
} from "../list/session-kind.js";
import {
    SessionKindMark,
    SessionNamingCues,
    SessionStateBadge,
} from "../list/session-row-parts.js";
import { sessionMark } from "../list/session-state.js";
import { togglePinnedSession } from "../list/sidebar-layout.js";
import { botDoing } from "../list/sessions.js";
import { forkBranch, groupDirectForks } from "../list/session-kind.js";
import { ForkPill, ForkTwigs } from "../list/session-row-parts.js";
import {
    actions,
    canKeepProfileDraft,
    canSteer,
    closeSheet,
    editSidebar,
    navigate,
    notify,
    store,
    uid,
} from "../stream/store.js";
import { isPinned, prefs } from "../../appearance/theme.js";
import { InfoTip } from "../../shell/controls.js";
import { html, Icon, Sheet, timeAgo } from "../../shell/ui.js";

function subsequenceMatch(haystack, token) {
    let at = 0;

    for (const char of token) {
        at = haystack.indexOf(char, at);

        if (at === -1) {
            return false;
        }

        at += 1;
    }

    return true;
}

function matchesSessionQuery(chat, query) {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);

    if (tokens.length === 0) {
        return true;
    }

    const title = chat.title ?? "New session";
    const loweredTitle = title.toLowerCase();
    const extra = [chat.said, chat.model].filter(Boolean).join(" ");

    return tokens.every(
        (token) =>
            foldedMatch(title, token) !== null ||
            (extra !== "" && foldedMatch(extra, token) !== null) ||
            (token.length >= 2 && subsequenceMatch(loweredTitle, token)),
    );
}

function RecentChat({
    chat,
    current,
    pinned,
    onTogglePin,
    branch,
    forksOpen,
    onToggleForks,
    editMode = false,
    selectable = false,
    selected = false,
    onToggleSelect,
}) {
    const title = chat.title ?? "New session";
    const moving = isSessionMoving(chat.id);

    if (editMode) {
        const displayTitle = displaySessionTitle(chat);
        const mark = sessionMark(chat);
        const visual = sessionVisualState(mark, { steers: canSteer() });
        const status = botDoing(chat);
        const at = chat.updatedAt ? new Date(chat.updatedAt) : null;

        return html`<div
            class=${`profile-chat-line is-editing ${moving ? "moving" : ""} ${selected ? "is-selected" : ""} ${!selectable ? "is-unselectable" : ""}`}
        >
            <button
                type="button"
                class=${`list-item profile-chat profile-chat-select ${selected ? "selected" : ""} ${workingSheenClass(chat, visual.working)}`}
                role=${selectable ? "checkbox" : undefined}
                aria-checked=${selectable ? (selected ? "true" : "false") : undefined}
                aria-disabled=${!selectable ? "true" : undefined}
                data-session-id=${chat.id}
                data-state=${visual.state}
                style=${visual.working ? sheenDelayStyle(chat.id) : undefined}
                onClick=${() => selectable && onToggleSelect?.(chat.id)}
            >
                ${selectable && html`<${BulkSelectCheckbox} checked=${selected} />`}
                <${SessionKindMark} session=${chat} mark=${mark} size=${14} part="sheet-chat-mark" />
                <span class="profile-chat-text">
                    <span class=${`profile-chat-title ${sessionTitleStatusClass(chat)}`}>
                        ${displayTitle}
                    </span>
                    ${status && html`<span class="muted small">${status}</span>`}
                </span>
                <${SessionNamingCues} session=${chat} />
                <${SessionStateBadge} visual=${visual} />
                ${
                    !visual.badge &&
                    at &&
                    html`<time
                        class="muted small"
                        datetime=${at.toISOString()}
                        title=${at.toLocaleString()}
                    >
                        ${timeAgo(chat.updatedAt)}
                    </time>`
                }
            </button>
        </div>`;
    }

    const rowActions = [
        chat.bot?.main !== true &&
            onTogglePin &&
            pinAction(chat, {
                mode: "bot-sidebar",
                pinned,
                onToggle: onTogglePin,
                className: pinned ? "pinned" : "",
            }),
        archiveAction(chat, {
            ariaLabel: `Archive ${title}`,
            title: "Archive",
        }),
    ];

    const forkCount = branch?.forks.length ?? 0;

    return html`<div
            class=${`profile-chat-line ${moving ? "moving" : ""} ${forkCount > 0 ? "has-forks" : ""}`}
        >
            <${ProfileChatLink} chat=${chat} current=${current} status=${botDoing(chat)} />
            <${SessionActionBar}
                actions=${rowActions}
                className="profile-chat-actions"
                buttonClass="icon-button"
                iconSize=${15}
                activeClass="pinned"
            />
            <${ForkPill}
                count=${forkCount}
                expanded=${forksOpen}
                trouble=${forksOpen ? null : branch?.state}
                onToggle=${onToggleForks}
                sessionTitle=${title}
            />
        </div>
        ${forksOpen && html`<${ForkTwigs} ...${branch.twigs} />`}`;
}

function StartWithoutSamskara({ profileId, offline }) {
    const [starting, setStarting] = useState(false);
    const requestId = useRef(null);

    const { sessions, me, server } = store.state;
    const anchor = sessions.find(({ bot }) => bot?.id === profileId);
    const canStartWithoutSamskara =
        !offline &&
        anchor?.bot !== undefined &&
        !anchor.botRetired &&
        anchor.bot.memoryInjection !== false &&
        canKeepProfileDraft(me?.id) &&
        server?.samskaraOptOut === true;

    if (!canStartWithoutSamskara) {
        return null;
    }

    const start = async () => {
        setStarting(true);
        requestId.current ??= uid();

        try {
            const started = await actions.startBotSession(anchor.id, requestId.current, true);

            if (started.samskaraOff !== true) {
                throw new Error("The server did not confirm the Samskara choice.");
            }

            navigate(started.id);
        } catch (error) {
            notify("error", error.message ?? "Could not start the chat.");
        } finally {
            setStarting(false);
        }
    };

    return html`<div class="sheet-shortcuts">
        <button type="button" class="button small" disabled=${starting} onClick=${start}>
            Start without Samskara
        </button>
        <${InfoTip} label="Start without Samskara">
            Turns off automatic Samskara context in the new chat. Chat history is kept as usual, and tool grants stay the same.
        <//>
    </div>`;
}

function sidebarSessionIds(sessions, profileId) {
    const chats = allSidebarProfileSessions(sessions, profileId, { includeDelegations: true });

    return new Set(chats.map((chat) => chat.id));
}

/** A searchable, scrollable view of unarchived sessions for one bot. */
export function ProfileSessionsSheet({ profileId, name }) {
    const { sessions, sessionsLoaded, connection, conversationId, sidebarLayout } = store.state;
    const offline = connection === "closed";
    const [query, setQuery] = useState("");
    const [showDelegations, setShowDelegations] = useState(() => prefs().botDelegations === true);
    const [forkChoices, setForkChoices] = useState(() => new Map());
    const all = profileSessions(sessions, profileId, {
        includeDelegations: showDelegations,
        includeRoutines: "all",
    });
    const shown = all.filter((chat) => matchesSessionQuery(chat, query));
    // Forks under their parents at any depth, as in the session list; a search lists every match flat.
    const tree = query.trim() === "" ? groupDirectForks(shown, { nested: true }) : null;
    const forksOf = (chat) => tree.childrenByParent.get(chat.id) ?? [];
    const markOf = (chat) => sessionMark(chat, sessions);
    const branchOf = (chat) =>
        tree && {
            ...forkBranch(tree.childrenByParent, chat.id, markOf, conversationId),
            twigs: {
                forks: forksOf(chat),
                childrenOf: forksOf,
                currentId: conversationId,
                markOf,
                onOpen: (id) => navigate(id),
            },
        };
    const sidebarEligible = sidebarSessionIds(sessions, profileId);
    const pinnedSet = new Set(sidebarLayout?.pinnedSessions?.[profileId] ?? []);
    const steers = canSteer();
    const bulk = useBulkSelect({
        sessions: shown,
        isPinnedFn: (session) => pinnedSet.has(session.id) || isPinned(session.id),
    });
    const togglePinChat = (chatId) =>
        editSidebar({
            sidebarLayout: togglePinnedSession(store.state.sidebarLayout, profileId, chatId),
        });

    return html`<${Sheet}
        title=${`${name} sessions`}
        onClose=${closeSheet}
        className="profile-sessions-sheet"
    >
        ${offline && html`<p class="error" role="status">Couldn't update recent chats. Reconnecting…</p>`}
        <${StartWithoutSamskara} profileId=${profileId} offline=${offline} />
        ${!sessionsLoaded && !offline && html`<p class="muted" role="status">Loading chats…</p>`}
        ${
            sessionsLoaded &&
            html`<div class="profile-sessions-controls">
                <label class="search">
                    <${Icon} name="search" size=${16} />
                    <input
                        type="search"
                        placeholder="Search sessions…"
                        aria-label=${`Search ${name} sessions`}
                        value=${query}
                        onInput=${(event) => setQuery(event.currentTarget.value)}
                    />
                </label>
                <button
                    type="button"
                    class=${`button small ${showDelegations ? "primary" : "ghost"}`}
                    aria-pressed=${showDelegations}
                    title="Include internal delegation sessions"
                    onClick=${() => setShowDelegations((value) => !value)}
                >
                    Delegations
                </button>
                ${
                    steers &&
                    (bulk.editMode || bulk.hasSelectable) &&
                    html`<button
                        type="button"
                        class=${`button small ${bulk.editMode ? "primary" : ""}`}
                        data-part="profile-sessions-edit"
                        aria-pressed=${bulk.editMode}
                        onClick=${bulk.toggleEdit}
                    >
                        ${bulk.editMode ? "Done" : "Edit"}
                    </button>`
                }
            </div>`
        }
        ${
            sessionsLoaded &&
            shown.length === 0 &&
            html`<p class="muted">
                ${all.length === 0 ? "No unarchived chats." : "No matching sessions."}
            </p>`
        }
        ${
            shown.length > 0 &&
            html`<div class="sheet-list profile-sessions-list" aria-label="Recent chats">
                ${(bulk.editMode ? shown : (tree?.roots ?? shown)).map((chat) => {
                    const branch = branchOf(chat);
                    const forksOpen =
                        (branch?.forks.length ?? 0) > 0 &&
                        (forkChoices.get(chat.id) ?? branch.opens);

                    return html`<${RecentChat}
                        key=${chat.id}
                        chat=${chat}
                        current=${chat.id === conversationId}
                        pinned=${pinnedSet.has(chat.id)}
                        editMode=${bulk.editMode}
                        selectable=${bulk.selectableIdSet.has(chat.id)}
                        selected=${bulk.selected.has(chat.id)}
                        onToggleSelect=${bulk.toggleId}
                        onTogglePin=${
                            sidebarEligible.has(chat.id) ? () => togglePinChat(chat.id) : undefined
                        }
                        branch=${branch}
                        forksOpen=${forksOpen}
                        onToggleForks=${() =>
                            setForkChoices((prev) => new Map(prev).set(chat.id, !forksOpen))}
                    />`;
                })}
            </div>`
        }
        ${
            bulk.editMode &&
            html`<${BulkSelectBar} ...${bulk.barProps} className="is-sheet-sticky" />`
        }
    <//>`;
}
