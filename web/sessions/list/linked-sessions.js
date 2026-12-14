// The docked lineage bar, under the top bar of a 1:1 chat (`LinkedSessions`) and under a Group's head
// (`GroupLineageBar`): one quiet line for everything this conversation is part of (forks, links, hand-offs to other
// bots, its subagents, a Group's work), and a floating tree over the conversation that never moves its scroll. Live
// state, nesting and Stop live here; the transcript keeps only quiet receipts where work was asked.
import { useEffect, useRef, useState } from "preact/hooks";
import { nowDoing } from "../../bots/agent-now.js";
import { agyViewer, openAgyRun } from "../../extensions/agy-links.js";
import { useOnScreen } from "../../shell/peeks.js";
import {
    awayMarks,
    barState,
    elapsed,
    Held,
    hide,
    MARKS,
    openSubagent,
    ordered,
    putAway,
    shownAgent,
    SubagentModel,
    unresolved,
} from "../../subagents/subagents.js";
import { useConversation } from "../stream/conversation-view.js";
import { api, attempt, canSteer, navigate, openTool, store } from "../stream/store.js";
import { fromServer } from "./seen.js";
import { sessionMark } from "./session-state.js";
import {
    compareTreeSiblings,
    displaySessionTitle,
    sessionKind,
    sessionNamingPresentation,
    sessionVisualState,
    stripLeadingTitleMarker,
    sheenDelayStyle,
    workingSheenClass,
} from "./session-kind.js";
import { SessionNamingCues } from "./session-row-parts.js";
import { html, Icon, timeAgo } from "../../shell/ui.js";

/** A chat to open. The Group root, Host runs and unavailable (pruned) targets have no `id`: none is a chat. */
const opensChat = (node) => typeof node.id === "number" && Number.isFinite(node.id);

const plural = (count, word, words = `${word}s`) => `${count} ${count === 1 ? word : words}`;

function nodeIconName(node) {
    if (node.routine !== undefined) {
        return sessionKind(node).icon;
    }

    return (
        {
            group: "users",
            fork: "fork",
            delegation: "bot",
            linked: "bot",
            subagent: "sparkle",
            host: "terminal",
        }[node.edge] ?? "chat"
    );
}

function edgeTag(node) {
    if (node.edge === "delegation") {
        const who = node.botName ? `→ ${node.botName}` : "Delegation";
        const raw = node.status ?? node.outcome;
        let status = raw;

        if (raw === "Needs review") {
            status = node.reviewPending ? undefined : "Result in chat";
        }

        return status ? `${who} · ${status}` : who;
    }

    return (
        {
            root: "Root",
            group: "Group",
            fork: "Fork",
            subagent: "Subagent",
            host: "Host",
        }[node.edge] ?? "Linked"
    );
}

/** A subagent node's row, with what this tab knows now over what the tree said (`view.subagents` is live). */
const agentOf = (node, live) => ({
    name: node.title ?? "subagent",
    ...node.subagent,
    ...live,
    conversationId: node.id,
});

/** Where a subagent's node is in the tree: the dots' and badges' words. */
function agentState(agent) {
    const status = barState(agent);

    if (status === "waiting" || status === "working") {
        return status;
    }

    return unresolved(agent) ? "failed" : "idle";
}

/** Pending result-in-chat metadata carried from server receipt or lineage node. */
function reviewProps(node, receipt) {
    const pending =
        receipt !== undefined ? receipt.reviewPending === true : node.reviewPending === true;
    const reason = receipt?.reviewReason ?? node.reviewReason;

    return {
        ...(pending
            ? { reviewPending: true, reviewDelegationId: receipt?.id ?? node.delegationId }
            : {}),
        ...(reason ? { reviewReason: reason } : {}),
    };
}

/** Preserve pending result-in-chat state when two hand-offs to one reused chat fold into one node. */
function mergeReusedReview(pick, other) {
    if (!pick.reviewPending && other.reviewPending) {
        pick.reviewPending = true;
        pick.reviewDelegationId = other.reviewDelegationId ?? other.delegationId;
        pick.reviewReason = other.reviewReason ?? pick.reviewReason;
    }
}

const hasHostChild = (node) => (node.children ?? []).some((child) => child.edge === "host");

/**
 * Hand-offs to one chat it reused are one node, as the session list shows that chat once: the one still at work
 * (it keeps its Stop), else the newest; it carries the others' children. Receipts with Host runs stay separate so
 * each Host run remains under the receipt whose brief started it.
 */
function foldReusedDelegations(node, startedAt) {
    const byChat = new Map();
    const kept = [];

    for (const child of node.children) {
        foldReusedDelegations(child, startedAt);

        if (child.edge !== "delegation" || child.id === undefined || hasHostChild(child)) {
            kept.push(child);
            continue;
        }

        const first = byChat.get(child.id);

        if (first === undefined) {
            byChat.set(child.id, child);
            kept.push(child);
            continue;
        }

        const at = (each) => each.at ?? startedAt.get(each) ?? 0;
        const pick =
            (child.state !== "idle" && first.state === "idle") ||
            (child.state === first.state && at(child) > at(first))
                ? child
                : first;
        const other = pick === child ? first : child;

        pick.children = [...pick.children, ...other.children];
        pick.reusedTarget = undefined;
        mergeReusedReview(pick, other);
        byChat.set(child.id, pick);
        kept[kept.indexOf(first)] = pick;
    }

    node.children = kept;
}

const EDGE_COUNTS = {
    fork: "forks",
    linked: "linked",
    delegation: "delegations",
    subagent: "subagents",
    host: "hosts",
};

const emptyShapeCounts = () => ({
    forks: 0,
    linked: 0,
    delegations: 0,
    subagents: 0,
    hosts: 0,
    working: 0,
    waiting: 0,
    failed: 0,
    results: 0,
});

/**
 * The tree as the bar shows it: live states laid over the server's, subagents this browser put away or someone hid left
 * out, this chat's newest subagents added before the next fetch has them, and the counts of what is left.
 */
function shape({ tree, currentId, agents = [], away = 0, sessions, delegations = [] }) {
    const sessionsById = new Map(sessions.map((session) => [session.id, session]));
    const liveAgents = new Map(agents.map((agent) => [agent.conversationId, agent]));
    const receipts = new Map(delegations.map((row) => [row.id, row]));
    const counts = emptyShapeCounts();
    const shownAgents = [];
    // When the rows the tree does not hold yet were started: newest when not known.
    const startedAt = new WeakMap();
    let current = null;
    // A subagent at work anywhere in the tree shown (nested under a hand-off too): its elapsed time ticks.
    let busy = false;

    const decorate = (node, parentId) => {
        const live = opensChat(node) ? sessionsById.get(node.id) : undefined;
        let agent;
        let state = node.state ?? "idle";
        let unread = false;

        if (node.edge === "subagent") {
            agent = agentOf(node, parentId === currentId ? liveAgents.get(node.id) : undefined);

            // Hidden or put away, it leaves the bar; never the conversation being shown.
            if (node.id !== currentId && !shownAgent(agent, parentId === currentId ? away : 0)) {
                return null;
            }

            state = agentState(agent);

            if (parentId === currentId) {
                shownAgents.push(agent);
            }
        } else if (
            live &&
            (node.edge === "root" || node.edge === "fork" || node.edge === "linked")
        ) {
            const visual = sessionVisualState(sessionMark(live, sessions));

            state = visual.state === "unread" ? "idle" : visual.state;
            unread = visual.unread;
        } else if (live && state === "idle") {
            unread = sessionVisualState(sessionMark(live, sessions)).unread;
        }

        const receipt =
            node.delegationId === undefined ? undefined : receipts.get(node.delegationId);
        const out = {
            ...node,
            live,
            agent,
            state,
            unread,
            taskState: receipt?.state ?? node.taskState,
            // How this chat's own receipt reads (Running, Done, Failed): its pill says so, as before.
            status: receipt?.status,
            stopPath: receipt?.state === "Stopped" ? undefined : node.stopPath,
            ...reviewProps(node, receipt),
            children: [],
        };

        if (opensChat(node) && node.id === currentId && current === null) {
            current = out;
        }

        for (const child of node.children ?? []) {
            const kept = decorate(child, opensChat(node) ? node.id : undefined);

            if (kept) {
                out.children.push(kept);
            }
        }

        return out;
    };

    const root = decorate(tree.root, undefined);

    // This chat's subagents the tree does not hold yet (it was fetched before they started), under this chat.
    if (current && agents.length > 0) {
        const listed = new Set(
            current.children.filter((child) => child.edge === "subagent").map((child) => child.id),
        );

        for (const agent of agents) {
            if (!listed.has(agent.conversationId) && shownAgent(agent, away)) {
                const node = {
                    id: agent.conversationId,
                    nodeKey: `subagent:${agent.conversationId}`,
                    edge: "subagent",
                    title: agent.name,
                    agent,
                    state: agentState(agent),
                    unread: false,
                    children: [],
                };

                shownAgents.push(agent);

                if (agent.askedAt === undefined && agent.answeredAt === undefined) {
                    startedAt.set(node, Infinity);
                }

                current.children.push(node);
            }
        }
    }

    // This chat's own hand-offs the tree does not hold: fetched before they started, or not in this person's lineage (an
    // owner limited to some sessions sees no receipts there). Stop only where the server gave its path: a `Running`
    // receipt may be done and awaiting delivery, and an owner limited to some sessions may stop none.
    if (current && delegations.length > 0) {
        const listed = new Set();

        const collect = (node) => {
            if (node.delegationId !== undefined) {
                listed.add(node.delegationId);
            }

            (node.children ?? []).forEach(collect);
        };

        collect(root);
        (tree.overflowActive ?? []).forEach(collect);

        for (const row of delegations) {
            if (listed.has(row.id)) {
                continue;
            }

            const target = Number(row.target);
            const open = row.state === "Queued" || row.state === "Running";
            const node = {
                ...(Number.isFinite(target) ? { id: target } : {}),
                nodeKey: `delegation:${row.id}`,
                delegationId: row.id,
                edge: "delegation",
                botName: row.name,
                live: Number.isFinite(target) ? sessionsById.get(target) : undefined,
                state: open ? "working" : row.status === "Failed" ? "failed" : "idle",
                unread: false,
                taskState: row.state,
                status: row.status,
                place: row.place,
                folder: row.folder,
                ...(typeof row.preview === "string" ? { preview: row.preview } : {}),
                ...(typeof row.stopPath === "string" ? { stopPath: row.stopPath } : {}),
                ...reviewProps(row, row),
                children: [],
            };

            startedAt.set(node, typeof row.at === "number" ? row.at : Infinity);
            current.children.push(node);
        }
    }

    if (root) {
        foldReusedDelegations(root, startedAt);
    }

    // One order for every kind: the way to this chat first, then what is going on (waiting, working, failed), then
    // history, newest first in each; the server's order on a tie.
    const spine = new Set();

    const holdsCurrent = (node) => {
        const holds =
            node === current || node.children.map(holdsCurrent).some((each) => each === true);

        if (holds) {
            spine.add(node);
        }

        return holds;
    };

    const isActive = (node) =>
        node.state === "waiting" || node.state === "working" || node.state === "failed";
    const recencyOf = (node) =>
        Math.max(
            node.updatedAt ?? 0,
            node.at ?? 0,
            node.live?.updatedAt ?? 0,
            node.agent?.askedAt ?? 0,
            node.agent?.answeredAt ?? 0,
            startedAt.get(node) ?? 0,
        );
    const siblings = { isCurrent: (node) => spine.has(node), isActive, recencyOf };

    const settle = (node) => {
        node.children.sort((a, b) => compareTreeSiblings(a, b, siblings));
        node.children.forEach(settle);
    };

    if (root) {
        holdsCurrent(root);
        settle(root);
    }

    // Past the caps: what can be stopped first, then the rest, newest first in each.
    const overflow = (tree.overflowActive ?? [])
        .map((node) => decorate(node, undefined))
        .filter(Boolean)
        .sort((a, b) =>
            compareTreeSiblings(a, b, {
                isActive: (node) => node.stopPath !== undefined,
                recencyOf,
            }),
        );
    const seen = new Set();

    const count = (node, isRoot) => {
        const key = node.nodeKey ?? `${node.edge}:${node.id}`;

        if (seen.has(key)) {
            return;
        }

        seen.add(key);

        if (node.agent?.busy) {
            busy = true;
        }

        if (!isRoot) {
            const kind = EDGE_COUNTS[node.edge];

            if (kind) {
                counts[kind] += 1;
            }
        }

        // The conversation shown, and a Group's own root, sum up the rest: counting them would count their work twice.
        const own = node === current || node.edge === "group";

        if (!own) {
            if (node.state === "working" || node.state === "waiting" || node.state === "failed") {
                counts[node.state] += 1;
            }

            if (node.reviewPending === true) {
                counts.results += 1;
            }
        }

        for (const child of node.children) {
            count(child, false);
        }
    };

    count(root, true);

    for (const node of overflow) {
        count(node, false);
    }

    return { root, overflow, counts, agents: shownAgents, current, busy };
}

/** "1 fork · 2 delegations · 3 subagents · 1 linked": the kinds there are, none of a kind left out. */
function summaryText(counts, hiddenParent) {
    const parts = [];

    if (counts.forks > 0) {
        parts.push(plural(counts.forks, "fork"));
    }

    if (counts.delegations > 0) {
        parts.push(plural(counts.delegations, "delegation"));
    }

    if (counts.subagents > 0) {
        parts.push(plural(counts.subagents, "subagent"));
    }

    if (counts.hosts > 0) {
        parts.push(plural(counts.hosts, "Host run"));
    }

    if (counts.linked > 0) {
        parts.push(`${counts.linked} linked`);
    }

    if (parts.length === 0 && hiddenParent) {
        parts.push("linked session");
    }

    return parts.join(" · ");
}

/** The tree in rows, depth first, with which ancestors' lines run on past each row. */
function flatten(root) {
    const rows = [];

    const walk = (node, depth, continues, isLast) => {
        rows.push({ node, depth, continues, isLast });
        node.children.forEach((child, index) =>
            walk(child, depth + 1, [...continues, !isLast], index === node.children.length - 1),
        );
    };

    walk(root, 0, [], true);

    return rows;
}

/** What a row says under its title: a subagent's work now, a task's place and folder, what was asked. */
function subtitle(node) {
    if (node.agent) {
        const { agent } = node;

        if (agent.busy) {
            return nowDoing(agent);
        }

        if (barState(agent) === "failed" && agent.error) {
            return agent.error;
        }

        return agent.asked ?? "";
    }

    if (node.edge === "delegation" || node.edge === "host") {
        if (node.reviewPending && node.reviewReason) {
            return node.reviewReason;
        }

        if (node.preview) {
            return node.preview;
        }

        return [node.taskState, node.place, node.folder].filter(Boolean).join(" · ");
    }

    return "";
}

function AgentWhen({ agent }) {
    const status = barState(agent);
    // A failure someone dealt with says so, as the board does.
    const dealt = status === "failed" && agent.dealt ? " · dismissed" : "";
    const when = agent.busy
        ? agent.askedAt && elapsed(agent.askedAt)
        : agent.answeredAt && `${status} ${timeAgo(fromServer(agent.answeredAt))}${dealt}`;

    return when ? html`<span class="lineage-node-when">${when}</span>` : null;
}

function LineageResultBadge({ node, state }) {
    if (!node.reviewPending || state !== "idle") {
        return null;
    }

    return html`<span class="sk-badge is-result" data-part="lineage-row-result"
        >Result in chat</span
    >`;
}

function LineageResultDismiss({ node, title, steers, onDismissReview }) {
    const id = node.reviewDelegationId ?? node.delegationId;

    if (!node.reviewPending || !id || !steers || !onDismissReview) {
        return null;
    }

    return html`<button
        type="button"
        class="icon-button lineage-action"
        data-part="lineage-result-dismiss"
        aria-label=${`Dismiss result notice for ${title}`}
        title="Dismiss without opening"
        onClick=${(event) => {
            event.stopPropagation();
            onDismissReview({ id, label: node.botName || title });
        }}
    >
        <${Icon} name="close" size=${13} />
    </button>`;
}

function LineageResultStripBadge({ count }) {
    if (!count) {
        return null;
    }

    return html`<span class="sk-badge is-result" data-part="lineage-result-badge">
        ${count} ${count === 1 ? "result in chat" : "results in chat"}
    </span>`;
}

function LineageReviewToast({ toast, onUndo, onClose }) {
    if (!toast) {
        return null;
    }

    return html`<div class="lineage-review-toast" role="status" data-part="lineage-review-toast">
        <span>${toast.label} · dismissed</span>
        <span class="lineage-review-toast-actions">
            <button
                type="button"
                class="text-action"
                data-part="lineage-review-undo"
                onClick=${onUndo}
            >
                Undo
            </button>
            <button
                type="button"
                class="icon-button lineage-review-toast-close"
                aria-label="Close"
                onClick=${onClose}
            >
                <${Icon} name="close" size=${12} />
            </button>
        </span>
    </div>`;
}

function useReviewDismiss(currentId, onRefresh) {
    const [toast, setToast] = useState(null);

    useEffect(() => {
        setToast(null);
    }, [currentId]);

    useEffect(() => {
        if (!toast) {
            return undefined;
        }

        const timer = setTimeout(() => setToast(null), 6000);

        return () => clearTimeout(timer);
    }, [toast]);

    const dismiss = ({ id, label }) => {
        attempt(() =>
            api(`delegations/${encodeURIComponent(id)}/review`, {
                seen: true,
                allForTarget: true,
            }).then((res) => {
                setToast({ id, ids: res?.ids ?? [id], label });
                onRefresh?.();
            }),
        );
    };

    const undo = () => {
        if (!toast) {
            return;
        }

        const { id, ids } = toast;

        setToast(null);
        attempt(() =>
            api(`delegations/${encodeURIComponent(id)}/review`, {
                seen: false,
                ids,
            }).then(() => onRefresh?.()),
        );
    };

    return { toast, dismiss, undo, clear: () => setToast(null) };
}

function LineageRowActions({
    node,
    agent,
    host,
    title,
    steers,
    stopAgent,
    hideAgent,
    stopTask,
    onDismissReview,
}) {
    return html`${
        agent?.busy &&
        steers &&
        html`<button
            type="button"
            class="icon-button lineage-action agent-stop"
            aria-label=${`Stop ${agent.name}`}
            title="Stop"
            onClick=${stopAgent}
        >
            <${Icon} name="stop" size=${13} />
        </button>`
    }${
        agent &&
        !agent.busy &&
        !agent.reporting &&
        steers &&
        html`<button
            type="button"
            class="icon-button lineage-action agent-hide"
            aria-label=${`Hide ${agent.name}`}
            title="Hide for everyone"
            onClick=${hideAgent}
        >
            <${Icon} name="close" size=${13} />
        </button>`
    }${
        !agent &&
        !host &&
        node.stopPath &&
        steers &&
        html`<button
            type="button"
            class="icon-button lineage-action"
            data-part="lineage-stop"
            aria-label=${`Stop task ${title}`}
            title="Stop task"
            onClick=${stopTask}
        >
            <${Icon} name="stop" size=${13} />
        </button>`
    }<${LineageResultDismiss}
        node=${node}
        title=${title}
        steers=${steers}
        onDismissReview=${onDismissReview}
    />`;
}

function lineageStripLabel({ group, summary, counts, steers, lead, open, onRetry }) {
    return [
        group ? "Group lineage" : "Lineage",
        summary,
        counts.working > 0 && `${counts.working} working`,
        counts.waiting > 0 && `${counts.waiting} ${steers ? "needs you" : "waiting"}`,
        counts.failed > 0 && `${counts.failed} failed`,
        counts.results > 0 &&
            `${counts.results} ${counts.results === 1 ? "result in chat" : "results in chat"}`,
        lead && !open && `${lead.name}: ${nowDoing(lead)}`,
        onRetry && "Lineage unavailable",
    ]
        .filter(Boolean)
        .join(" · ");
}

function LineageRow({ row, currentId, steers, onSelect, onRefresh, onDismissReview }) {
    const { node, depth, continues, isLast } = row;
    const { agent, live } = node;
    const opens = opensChat(node) && node.unavailable !== true;
    const host = node.edge === "host";
    const hostRun = host && node.hostSessionId !== undefined && node.hostRunId && agyViewer();
    const isCurrent = opens && node.id === currentId && !host;
    const sessionLike = {
        ...(live ?? { id: node.id, title: node.title }),
        routine: live?.routine ?? node.routine,
        routineKind: live?.routineKind ?? node.routineKind,
        forkedFrom: live?.forkedFrom ?? (node.edge === "fork" ? 0 : undefined),
        linkedFrom:
            live?.linkedFrom ??
            (node.edge === "delegation" || node.edge === "linked" ? 0 : undefined),
    };
    const pres = sessionNamingPresentation(sessionLike);
    const leftIcon = pres.swapLeftIcon && !agent ? pres.leftIcon : nodeIconName(node);
    const rawTitle =
        agent?.name ??
        live?.title ??
        node.title ??
        (opens ? `Session #${node.id}` : node.unavailable ? "Unavailable chat" : "Task");
    const title = stripLeadingTitleMarker(rawTitle) || rawTitle;
    const { state } = node;
    const working = state === "working";
    const badge =
        state === "waiting"
            ? steers
                ? "Approve"
                : "Waiting"
            : state === "failed"
              ? "Failed"
              : null;
    const idleManualClass = state === "idle" && pres.titleClass ? ` ${pres.titleClass}` : "";
    const status = agent ? barState(agent) : undefined;
    const sub = subtitle(node);
    const boxClass = [
        "lineage-row-box",
        isCurrent && "is-current",
        node.unread && "is-unread",
        agent && `agent-row ${status}`,
        workingSheenClass(sessionLike, working),
    ]
        .filter(Boolean)
        .join(" ");
    const subClass = [
        "lineage-node-sub",
        agent?.busy && "agent-now",
        status === "failed" && "is-error",
    ]
        .filter(Boolean)
        .join(" ");
    const canOpen = opens || Boolean(hostRun);

    const select = () => {
        if (hostRun) {
            onSelect(null);
            openAgyRun(node.hostSessionId, node.hostRunId);
        } else if (agent) {
            onSelect(null);
            openSubagent(node.id, agent);
        } else if (opens) {
            onSelect(node.id);
        }
    };

    const stopAgent = () =>
        attempt(() => api(`c/${node.id}/abort`, {})).finally(() => onRefresh?.());
    const hideAgent = () => attempt(() => hide(agent)).finally(() => onRefresh?.());

    // A task's Stop: the server may have settled it meanwhile (404, 409); the tree says so after it looks again.
    const stopTask = (event) => {
        event.stopPropagation();
        api(node.stopPath, {})
            .catch((error) => {
                if (error?.status !== 404 && error?.status !== 409) {
                    attempt(() => Promise.reject(error));
                }
            })
            .finally(() => onRefresh?.());
    };

    return html`<div
        class="lineage-row"
        role="listitem"
        style=${`--depth:${depth}`}
        data-node-key=${node.nodeKey}
    >
        ${
            depth > 0 &&
            html`<span class="lineage-guides" aria-hidden="true">
                ${continues.slice(1).map((on, index) =>
                    on
                        ? html`<span
                                  key=${index}
                                  class="lineage-trunk"
                                  style=${`--at:${index}`}
                              ></span>`
                        : null,
                )}
                ${!isLast && html`<span class="lineage-trunk" style=${`--at:${depth - 1}`}></span>`}
                <span
                    class=${`lineage-elbow ${isLast ? "" : "is-tee"}`}
                    style=${`--at:${depth - 1}`}
                ></span>
            </span>`
        }
        <div
            class=${boxClass}
            data-state=${state}
            data-peek=${agent?.busy ? node.id : undefined}
            style=${working ? sheenDelayStyle(node.id) : undefined}
        >
            <button
                type="button"
                class="lineage-node"
                data-part="lineage-node"
                data-session-id=${opens ? node.id : undefined}
                data-depth=${depth}
                data-state=${state}
                aria-current=${isCurrent ? "page" : undefined}
                title=${node.preview ? `${rawTitle}\n${node.preview}` : rawTitle}
                disabled=${!canOpen}
                onClick=${select}
            >
                <span class=${`sk-mark is-${state}${idleManualClass}`} aria-hidden="true">
                    ${
                        agent && !agent.busy && status !== "waiting"
                            ? html`<span class="lineage-agent-mark">${MARKS[status]}</span>`
                            : html`<${Icon} name=${leftIcon} size=${13} stroke=${1.8} />`
                    }
                </span>
                <span class="lineage-node-main">
                    <span class="lineage-node-line">
                        <span class=${`lineage-node-title ${agent ? "mono" : pres.titleClass}`}>
                            ${title}
                        </span>
                        ${agent && html`<${AgentWhen} agent=${agent} />`}
                        ${agent && html`<${SubagentModel} agent=${agent} />`}
                        ${
                            agent?.reporting &&
                            html`<span class="agent-chip">report on its way to Pi</span>`
                        }
                    </span>
                    ${
                        sub &&
                        html`<span
                            class=${subClass}
                        >
                            ${sub}
                        </span>`
                    }
                </span>
                <span class="lineage-node-right">
                    ${!agent && html`<${SessionNamingCues} session=${sessionLike} />`}
                    ${badge && html`<span class=${`sk-badge is-${state}`}>${badge}</span>`}
                    <${LineageResultBadge} node=${node} state=${state} />
                    <span class="lineage-node-edge">${edgeTag(node)}</span>
                    ${
                        node.reusedTarget &&
                        html`<span class="lineage-node-reused" title="Reused existing session">
                            reused
                        </span>`
                    }
                </span>
            </button>
            <${LineageRowActions}
                node=${node}
                agent=${agent}
                host=${host}
                title=${title}
                steers=${steers}
                stopAgent=${stopAgent}
                hideAgent=${hideAgent}
                stopTask=${stopTask}
                onDismissReview=${onDismissReview}
            />
        </div>
    </div>`;
}

/** The floating tree, opening out of the strip (its head): a spend limit holding reports back, the rows, and live work past the tree's caps. */
function Popover({ shaped, tree, currentId, held, label, onSelect, onRefresh, review }) {
    const scrollRef = useRef(null);
    const steers = canSteer();
    const rows = flatten(shaped.root);

    // The rows' peeks: what each working subagent does now.
    useOnScreen(scrollRef);

    return html`<div
        class="lineage-popover"
        role="dialog"
        aria-label=${label}
        data-part="lineage-popover"
    >
        <div class="lineage-scroll" ref=${scrollRef}>
            ${held && html`<${Held} why=${held} onRaise=${() => onSelect(null)} />`}
            ${
                tree.hiddenParent &&
                html`<div class="lineage-note muted small">Earlier parent session is private</div>`
            }
            <div class="lineage-tree" role="list">
                ${rows.map(
                    (row) => html`<${LineageRow}
                        key=${row.node.nodeKey ?? `${row.node.edge}:${row.node.id}:${row.depth}`}
                        row=${row}
                        currentId=${currentId}
                        steers=${steers}
                        onSelect=${onSelect}
                        onRefresh=${onRefresh}
                        onDismissReview=${review?.dismiss}
                    />`,
                )}
            </div>
            ${
                tree.truncated &&
                html`<div class="lineage-note muted small">Showing nearest branch window</div>`
            }
            ${
                shaped.overflow.length > 0 &&
                html`<section class="lineage-overflow" aria-label="Active beyond tree">
                    <div class="lineage-section-label">Active beyond tree</div>
                    <div class="lineage-tree" role="list">
                        ${shaped.overflow.map(
                            (node) => html`<${LineageRow}
                                key=${`overflow:${node.nodeKey ?? node.id}`}
                                row=${{ node, depth: 0, continues: [], isLast: true }}
                                currentId=${currentId}
                                steers=${steers}
                                onSelect=${onSelect}
                                onRefresh=${onRefresh}
                                onDismissReview=${review?.dismiss}
                            />`,
                        )}
                    </div>
                    ${
                        tree.overflowTruncated &&
                        html`<div class="lineage-note muted small">
                            More work is running than this list shows
                        </div>`
                    }
                </section>`
            }
        </div>
        <${LineageReviewToast}
            toast=${review?.toast}
            onUndo=${review?.undo}
            onClose=${review?.clear}
        />
    </div>`;
}

/**
 * The bar itself, shared by chats and Groups: always drawn while it shows, so its hooks (peeks, ticking times, Escape)
 * hold. `putAwayAgents`: this browser may put it away, as it only shows finished subagents.
 */
function LineageDock({
    shaped,
    tree,
    currentId,
    open,
    setOpen,
    held,
    group = false,
    putAwayAgents,
    onPutAway,
    onRefresh,
    onRetry,
}) {
    const wrapRef = useRef(null);
    const stripRef = useRef(null);
    const triggerRef = useRef(null);
    const [, tick] = useState(0);
    const { counts, agents } = shaped;
    const working = agents.filter((agent) => agent.busy);
    const anyWorking = counts.working > 0;
    const lead = ordered(working)[0];
    const steers = canSteer();
    const summary = summaryText(counts, tree.hiddenParent);
    const review = useReviewDismiss(currentId, onRefresh);

    // The folded line's peek: what the newest working subagent does now.
    useOnScreen(stripRef);
    // Elapsed times tick while a subagent works anywhere in the tree, past its caps too.
    useEffect(() => {
        if (!shaped.busy) {
            return undefined;
        }

        const timer = setInterval(() => tick((count) => count + 1), 1000);

        return () => clearInterval(timer);
    }, [shaped.busy]);

    useEffect(() => {
        if (!open) {
            return undefined;
        }

        const dismiss = (restoreFocus) => {
            setOpen(false);

            if (restoreFocus) {
                triggerRef.current?.focus({ preventScroll: true });
                requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
            }
        };

        const onPointerDown = (event) => {
            if (wrapRef.current && !wrapRef.current.contains(event.target)) {
                dismiss(Boolean(wrapRef.current.contains(document.activeElement)));
            }
        };

        const onKeyDown = (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                dismiss(true);
            }
        };

        document.addEventListener("pointerdown", onPointerDown, true);
        document.addEventListener("keydown", onKeyDown, true);

        return () => {
            document.removeEventListener("pointerdown", onPointerDown, true);
            document.removeEventListener("keydown", onKeyDown, true);
        };
    }, [open]);

    const select = (id) => {
        setOpen(false);

        if (id !== null && Number.isFinite(id) && id !== currentId) {
            navigate(id);
        }
    };

    const label = lineageStripLabel({ group, summary, counts, steers, lead, open, onRetry });

    const stripClass = [
        "lineage-strip",
        open && "is-open",
        anyWorking && "is-working",
        held && "is-held",
    ]
        .filter(Boolean)
        .join(" ");
    const body = html`<div class="lineage-dock-gutter">
            <div class="lineage-dock-col">
                <div class="lineage-strip-row" ref=${stripRef}>
                    <button
                        ref=${triggerRef}
                        type="button"
                        class=${stripClass}
                        data-part="lineage-strip"
                        aria-expanded=${open ? "true" : "false"}
                        aria-haspopup="dialog"
                        aria-label=${label}
                        onClick=${() => setOpen(!open)}
                    >
                        <span class="lineage-strip-left">
                            <${Icon} name="fork" size=${13} stroke=${1.9} />
                            <span class="lineage-strip-label">
                                ${group ? "Group work" : "Lineage"}
                            </span>
                            ${summary && html`<span class="lineage-strip-meta">· ${summary}</span>`}
                            ${
                                anyWorking &&
                                html`<span class="lineage-strip-working">
                                    <span class="lineage-dot" aria-hidden="true"></span>
                                    ${counts.working} working
                                </span>`
                            }
                            ${
                                counts.waiting > 0 &&
                                html`<span class="sk-badge is-waiting">
                                    ${counts.waiting} ${steers ? "needs you" : "waiting"}
                                </span>`
                            }
                            ${
                                counts.failed > 0 &&
                                html`<span class="sk-badge is-failed">
                                    ${counts.failed} failed
                                </span>`
                            }
                            <${LineageResultStripBadge} count=${counts.results} />
                            ${held && html`<span class="lineage-strip-held">Reports wait</span>`}
                            ${
                                onRetry &&
                                html`<span class="lineage-strip-unavailable">
                                    Lineage unavailable
                                </span>`
                            }
                            ${
                                lead &&
                                !open &&
                                html`<span
                                    class="lineage-strip-lead"
                                    data-peek=${lead.conversationId}
                                >
                                    ${lead.name}: ${nowDoing(lead)}
                                </span>`
                            }
                        </span>
                        <span class="lineage-strip-chevron" aria-hidden="true">
                            <${Icon} name="down" size=${12} />
                        </span>
                    </button>
                    ${onRetry && html`<${RetryLineage} onRetry=${onRetry} />`}
                    ${
                        putAwayAgents &&
                        html`<button
                            type="button"
                            class="icon-button lineage-put-away"
                            aria-label="Put the subagents bar away in this browser"
                            title="Put away in this browser"
                            onClick=${() => {
                                putAway(currentId, putAwayAgents);
                                onPutAway();
                            }}
                        >
                            <${Icon} name="close" size=${13} />
                        </button>`
                    }
                </div>
                <${LineageReviewToast}
                    toast=${open ? null : review.toast}
                    onUndo=${review.undo}
                    onClose=${review.clear}
                />
            </div>
        </div>
        ${
            open &&
            html`<div class="lineage-layer">
                <div class="lineage-dock-col">
                    <${Popover}
                        shaped=${shaped}
                        tree=${tree}
                        currentId=${currentId}
                        held=${held}
                        label=${group ? "Group lineage" : "Conversation lineage"}
                        onSelect=${select}
                        onRefresh=${onRefresh}
                        review=${review}
                    />
                </div>
            </div>`
        }`;

    // Themes know the subagents' bar by its old name: it is this bar while it holds subagents.
    return agents.length > 0
        ? html`<div
              class=${`lineage-dock ${group ? "is-group" : ""}`}
              data-part="lineage-dock subagents-bar"
              ref=${wrapRef}
          >
              ${body}
          </div>`
        : html`<div
              class=${`lineage-dock ${group ? "is-group" : ""}`}
              data-part="lineage-dock"
              ref=${wrapRef}
          >
              ${body}
          </div>`;
}

/** How long a lineage read that failed for a moment (the network, the server) waits before each next try. */
const RETRY_MS = [1500, 3000, 6000];

/**
 * The server's tree at `path`, fetched again whenever `key` changes: one request at a time and one after it, a late
 * answer for a path left behind dropped, the last good tree kept while the next comes, none once access is gone (403,
 * 404). A read that fails otherwise tries again a few times by itself and says it failed (the third item), so the bar
 * can offer Retry: its Stop must not wait for some other change. `refresh` asks now, with its tries afresh.
 */
function useLineage(path, key) {
    const [got, setGot] = useState({ path: null, tree: null, failed: false });
    const run = useRef({ path: null, busy: false, again: false, tries: 0, timer: 0 });

    const stopRetry = () => {
        clearTimeout(run.current.timer);
        run.current.timer = 0;
    };

    const fetchNow = () => {
        const state = run.current;

        if (state.path === null) {
            return;
        }

        if (state.busy) {
            state.again = true;

            return;
        }

        const asked = state.path;

        stopRetry();
        state.busy = true;
        api(asked)
            .then((tree) => {
                if (state.path === asked) {
                    state.tries = 0;
                    setGot({ path: asked, tree, failed: false });
                }
            })
            .catch((error) => {
                if (state.path !== asked) {
                    return;
                }

                if (error?.status === 403 || error?.status === 404) {
                    state.tries = 0;
                    setGot({ path: asked, tree: null, failed: false });

                    return;
                }

                setGot((last) => ({
                    path: asked,
                    tree: last.path === asked ? last.tree : null,
                    failed: true,
                }));

                // A read already waits to go (`again`): it is the next try.
                if (!state.again && state.tries < RETRY_MS.length) {
                    state.timer = setTimeout(fetchNow, RETRY_MS[state.tries]);
                    state.tries += 1;
                }
            })
            .finally(() => {
                state.busy = false;

                if (state.again) {
                    state.again = false;
                    fetchNow();
                }
            });
    };

    const refresh = () => {
        run.current.tries = 0;
        fetchNow();
    };

    useEffect(() => {
        if (run.current.path !== path) {
            stopRetry();
        }

        run.current.path = path;

        if (path !== null) {
            refresh();
        }
    }, [path, key]);

    useEffect(
        () => () => {
            run.current.path = null;
            stopRetry();
        },
        [],
    );

    const here = got.path === path;

    return [here ? got.tree : null, refresh, here && got.failed];
}

/** Ask for the lineage again, after a read failed: where a task's Stop comes back. */
function RetryLineage({ onRetry }) {
    return html`<button
        type="button"
        class="text-action lineage-retry"
        data-part="lineage-retry"
        title="Read the lineage again"
        onClick=${onRetry}
    >
        Retry
    </button>`;
}

/** The bar while its lineage cannot be read and work runs: it says so, and Retry asks again. */
function LineageUnavailable({ group = false, onRetry }) {
    return html`<div class=${`lineage-dock ${group ? "is-group" : ""}`} data-part="lineage-dock">
        <div class="lineage-dock-gutter">
            <div class="lineage-dock-col">
                <div class="lineage-strip-row">
                    <div class="lineage-strip is-unavailable" role="status">
                        <span class="lineage-strip-left">
                            <${Icon} name="fork" size=${13} stroke=${1.9} />
                            <span class="lineage-strip-label">
                                ${group ? "Group work" : "Lineage unavailable"}
                            </span>
                            ${
                                group &&
                                html`<span class="lineage-strip-unavailable">
                                    · Lineage unavailable
                                </span>`
                            }
                        </span>
                    </div>
                    <${RetryLineage} onRetry=${onRetry} />
                </div>
            </div>
        </div>
    </div>`;
}

/** Above a Group's internal room: whose room it is, private to its bot, and the way back to its Group. */
export function GroupRoomStrip() {
    const { conversationId, sessions } = store.state;
    const open = sessions.find((session) => session.id === conversationId);
    const room = open?.groupRoom;

    if (room === undefined) {
        return null;
    }

    const bot = sessions.find((session) => session.bot?.id === room.botId)?.bot;

    return html`<div class="lineage-dock" data-part="group-room-strip">
        <div class="lineage-dock-gutter">
            <div class="lineage-dock-col">
                <div class="lineage-strip-row">
                    <button
                        type="button"
                        class="lineage-strip"
                        title="Open the Group"
                        onClick=${() => openTool("groups", { groupId: room.groupId })}
                    >
                        <span class="lineage-strip-left">
                            <${Icon} name="users" size=${13} stroke=${1.9} />
                            <span class="lineage-strip-label">
                                Internal room for ${open.groupName ?? "a Group"}
                            </span>
                            <span class="lineage-strip-meta">
                                · private to ${bot?.name ?? open.title}
                            </span>
                        </span>
                        <span class="lineage-strip-chevron is-side" aria-hidden="true">
                            <${Icon} name="chevron" size=${12} />
                        </span>
                    </button>
                </div>
            </div>
        </div>
    </div>`;
}

/** Receipt and subagent changes invalidate the tree for the open chat. */
function sessionLineageSignature(delegations, agents, sessionsRevision, open) {
    const delegationSig = delegations
        .map((d) => `${d.id}:${d.state}:${d.status}:${d.reviewPending ? "r" : ""}`)
        .join(",");
    const subagentSig = agents
        .map((a) =>
            [
                a.conversationId,
                a.busy,
                a.reporting,
                a.failed,
                a.stopped,
                a.hidden,
                a.dealt,
                a.askedAt,
                a.answeredAt,
            ].join(":"),
        )
        .join(",");

    return `${delegationSig}|${subagentSig}|${sessionsRevision}|${open ? "open" : "closed"}`;
}

function useLineageOpen(conversationId, main, subagentsOpen) {
    const [openedId, setOpenedId] = useState(null);
    const open =
        conversationId !== null &&
        (openedId === conversationId || (main && subagentsOpen === conversationId));

    const setOpen = (next) => {
        setOpenedId(next ? conversationId : null);

        if (main || (!next && subagentsOpen === conversationId)) {
            store.set({ subagentsOpen: next ? conversationId : null });
        }
    };

    return [open, setOpen];
}

function onlyFinishedSubagents(root, conversationId, tree, overflow) {
    return (
        root.id === conversationId &&
        tree.hiddenParent !== true &&
        overflow.length === 0 &&
        root.children.every(
            (child) =>
                child.edge === "subagent" &&
                child.agent &&
                !child.agent.busy &&
                !child.agent.reporting &&
                child.children.length === 0,
        )
    );
}

/** A 1:1 chat's bar: its lineage, hand-offs and subagents. The top bar's count of working subagents unfolds it. */
export function LinkedSessions() {
    const { id: conversationId, view, main } = useConversation();
    const { sessions, sessionsLoaded, sessionsRevision, subagentsOpen } = store.state;
    const [, setAwayTick] = useState(0);
    const here = view.conversation?.id === conversationId;
    const delegations = here ? (view.delegations ?? []) : [];
    const agents = here ? (view.subagents ?? []) : [];
    const [open, setOpen] = useLineageOpen(conversationId, main, subagentsOpen);
    const path =
        sessionsLoaded && conversationId !== null && conversationId !== undefined
            ? `sessions/${conversationId}/lineage`
            : null;
    const [fetched, refresh, failed] = useLineage(
        path,
        sessionLineageSignature(delegations, agents, sessionsRevision, open),
    );

    if (path === null) {
        return null;
    }

    const away = awayMarks()[conversationId] ?? 0;
    const loaded = fetched !== null && fetched.currentId === conversationId;
    // Work runs and its lineage cannot be read: Retry, as the tasks' Stop come only with it.
    const unavailable = failed && !loaded && (delegations.length > 0 || agents.length > 0);
    const tree = loaded
        ? fetched
        : {
              currentId: conversationId,
              root: {
                  id: conversationId,
                  nodeKey: `session:${conversationId}`,
                  edge: "root",
                  state: "idle",
                  children: [],
              },
              counts: {},
          };
    const shaped = shape({ tree, currentId: conversationId, agents, away, sessions, delegations });
    const { root, overflow } = shaped;
    const relations =
        root.id !== conversationId ||
        root.children.length > 0 ||
        tree.hiddenParent === true ||
        overflow.length > 0;

    if (!relations) {
        return unavailable ? html`<${LineageUnavailable} onRetry=${refresh} />` : null;
    }

    // Only finished subagents of this chat keep the bar: this browser may put it away until one does something newer.
    const onlyFinishedAgents = onlyFinishedSubagents(root, conversationId, tree, overflow);

    return html`<${LineageDock}
        key=${conversationId}
        shaped=${shaped}
        tree=${tree}
        currentId=${conversationId}
        open=${open}
        setOpen=${setOpen}
        held=${here ? view.subagentsHeld : null}
        putAwayAgents=${onlyFinishedAgents ? shaped.agents : null}
        onPutAway=${() => {
            setOpen(false);
            setAwayTick((count) => count + 1);
        }}
        onRefresh=${refresh}
        onRetry=${unavailable ? refresh : undefined}
    />`;
}

/** A Group's bar, under its head: what its rooms handed out, their subagents and Host runs, nested, with Stop. */
export function GroupLineageBar({ group, onRefresh }) {
    const { groupsRevision, sessions } = store.state;
    const [open, setOpen] = useState(false);
    const tasksSig = (group?.tasks ?? []).map((task) => `${task.id}:${task.state}`).join(",");
    const liveSig = (group?.live ?? []).map((row) => `${row.botId}:${row.messageId}`).join(",");
    const path = group?.id ? `groups/${group.id}/lineage` : null;
    const [tree, refresh, failed] = useLineage(
        path,
        `${tasksSig}|${liveSig}|${groupsRevision}|${open ? "open" : "closed"}`,
    );

    useEffect(() => setOpen(false), [group?.id]);

    if (!tree || tree.groupId !== group.id) {
        // Its work runs and the lineage cannot be read: Retry, as each task's Stop comes only with it.
        const active = (group?.tasks?.length ?? 0) > 0 || (group?.live?.length ?? 0) > 0;

        return failed && active
            ? html`<${LineageUnavailable} group=${true} onRetry=${refresh} />`
            : null;
    }

    const shaped = shape({ tree, currentId: undefined, sessions });

    if (shaped.root.children.length === 0 && shaped.overflow.length === 0) {
        return null;
    }

    return html`<${LineageDock}
        key=${group.id}
        shaped=${shaped}
        tree=${tree}
        currentId=${undefined}
        open=${open}
        setOpen=${setOpen}
        group=${true}
        onRefresh=${() => {
            refresh();
            onRefresh?.();
        }}
    />`;
}
