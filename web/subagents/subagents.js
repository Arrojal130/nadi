// A session's subagents: what they are, and the actions on them. They show in the docked lineage bar under the top bar
// (`linked-sessions.js`): while one works or has a report on its way to Pi, and after they finish until the bar is put
// away in this browser. This module keeps what that bar, the board, the menu and the transcript share.
import { waitingOf } from "../bots/agent-now.js";
import { fromServer } from "../sessions/list/seen.js";
import {
    api,
    canSteer,
    navigate,
    notify,
    openSheet,
    readBrowserPreference,
    store,
} from "../sessions/stream/store.js";
import { duration, html, shortModelName } from "../shell/ui.js";

/**
 * When each session's bar was put away, in this browser, as the newest thing its subagents did then (the server's clock,
 * as theirs is): it shows again once one does something newer.
 */
const AWAY_KEY = "nadi.subagentsAway";

export function awayMarks() {
    try {
        return JSON.parse(readBrowserPreference(localStorage, AWAY_KEY) ?? "{}");
    } catch {
        return {};
    }
}

/** The server's time of the newest thing a subagent did: asked, or answered. */
export const newest = (agent) => Math.max(agent.askedAt ?? 0, agent.answeredAt ?? 0);

export function putAway(id, agents) {
    const marks = { ...awayMarks(), [id]: Math.max(0, ...agents.map(newest)) };
    // The newest few sessions' marks are enough.
    const kept = Object.entries(marks)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 50);

    localStorage.setItem(AWAY_KEY, JSON.stringify(Object.fromEntries(kept)));
}

/** Unfold the docked lineage bar, as the top bar's count of working subagents does: for this session only. */
export const openSubagents = () => store.set({ subagentsOpen: store.state.conversationId });

/** Where a subagent is: working, done, stopped, or failed. */
export const stateOf = (agent) =>
    agent.busy ? "working" : agent.stopped ? "stopped" : agent.failed ? "failed" : "done";

/** A failed subagent nobody has dealt with yet: it needs someone, on the board, the rail, and the session list. */
export const unresolved = (agent) => stateOf(agent) === "failed" && agent.dealt !== true;

/** Say a subagent's failure was dealt with: the one this browser shows (by its time), so a newer one still shows. */
export const dismiss = (agent) =>
    api(`c/${agent.conversationId}/dismiss`, { at: agent.answeredAt ?? 0 });

/** Let a finished subagent leave the bar, until it does something newer than this row shows. */
export async function hide(agent) {
    const result = await api(`c/${agent.conversationId}/hidden`, {
        hidden: true,
        at: newest(agent),
    });

    if (result.newer) {
        notify("info", `Not hidden: ${agent.name} did something new.`);
    } else if (!result.hidden) {
        notify("info", `Not hidden: ${agent.name} is active.`);
    }
}

/** Opening a subagent can acknowledge its failure and restore its row. */
export function seenSubagent(agent) {
    if (!agent || !canSteer()) {
        return;
    }

    if (unresolved(agent)) {
        dismiss(agent).catch(() => {});
    }

    if (agent.hidden) {
        api(`c/${agent.conversationId}/hidden`, { hidden: false }).catch(() => {});
    }
}

/**
 * Open a subagent's conversation; a failure it had is seen there. `agentRow`: its row as the lineage tree already gave
 * it (a Group room's or a nested one), which this tab's lists may not hold; `seenSubagent` still asks `canSteer()`.
 */
export function openSubagent(id, agentRow) {
    const { boardAgents, view } = store.state;
    const agent =
        agentRow === undefined
            ? [...(view.subagents ?? []), ...(boardAgents ?? [])].find(
                  (each) => each.conversationId === id,
              )
            : { ...agentRow, conversationId: id };

    seenSubagent(agent);
    navigate(id);
}

/** Whether a subagent shows in its session's bar: at work, reporting, or not hidden and newer than `away`. */
export const shownAgent = (agent, away = 0) =>
    agent.busy || agent.reporting || (!agent.hidden && newest(agent) > away);

/** The mark a row starts with, for a subagent that is not working. */
export const MARKS = { done: "✓", stopped: "■", failed: "!" };

/** How long since `ms`, a time the server took: "45s", "3m 05s", "1h 12m". */
export const elapsed = (ms) => duration(Date.now() - fromServer(ms));

/** Where a subagent is in the lineage bar: one whose call waits for an approval needs someone before it works on. */
export const barState = (agent) => (agent.busy && waitingOf(agent) ? "waiting" : stateOf(agent));

/** The order of the states, in the dots and the rows: waiting for someone, working, then trouble, then done. */
const RANK = { waiting: 0, working: 1, failed: 2, stopped: 3, done: 4 };

/** By state (waiting ones first); working ones newest asked first, the rest newest answer first. */
export function ordered(agents) {
    return [...agents].sort(
        (a, b) =>
            RANK[barState(a)] - RANK[barState(b)] ||
            (a.busy
                ? (b.askedAt ?? 0) - (a.askedAt ?? 0)
                : (b.answeredAt ?? 0) - (a.answeredAt ?? 0)),
    );
}

/** The model a subagent runs on, and its thinking level but "off", in words: "↗ gpt-6.1-sol · max". */
export function modelText(agent, { thinking = true } = {}) {
    const model = agent.runsOn;

    if (!model) {
        return "";
    }

    const level = thinking && model.thinking !== "off" ? model.thinking : undefined;

    return `${model.other ? "↗ " : ""}${shortModelName(model.name)}${level ? ` · ${level}` : ""}`;
}

/**
 * The model a subagent runs on, in a small pill: "↗" before it when it is not its session's model. Nothing before the
 * server knows it.
 */
export function SubagentModel({ agent, thinking = true }) {
    const text = modelText(agent, { thinking });

    return text && html`<span class="agent-model">${text}</span>`;
}

/**
 * Reports a spend limit holds back: why they wait, and for the owner the way to raise it. They go once it is raised.
 * `onRaise`: what holds it (the lineage popover) closes as the spend settings open over it.
 */
export function Held({ why, onRaise }) {
    const owner = store.state.me?.role === "owner";

    return html`<div class="agents-held" role="status">
        <span>Reports wait: ${why}.</span>
        ${
            owner
                ? html`<button
                      class="link"
                      onClick=${() => {
                          onRaise?.();
                          openSheet({ type: "spend" });
                      }}
                  >
                      Raise it
                  </button>`
                : html`<span>They go once the owner raises it.</span>`
        }
    </div>`;
}
