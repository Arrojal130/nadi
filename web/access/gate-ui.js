// Shared gate and routine UI helpers: owner checks, gate pickers, code tags, and outcome lists.
import { scoped, store } from "../sessions/stream/store.js";
import { formatWhen, html } from "../shell/ui.js";

/** Whether the signed-in user is the unscoped owner (only they see and edit gates and routines). */
export const isUnscopedOwner = (me) => me?.role === "owner" && !scoped();

/** Tell open Routines views to refresh after a routine, schedule, hook, or gate changes. */
export function notifyRoutinesChanged() {
    window.dispatchEvent(new Event("nadi:routines-changed"));
}

/** Semantic tone for a gate log outcome. */
export function outcomeTone(outcome) {
    if (outcome === "woke") {
        return "ok";
    }

    if (outcome === "busy") {
        return "warn";
    }

    if (outcome === "error" || outcome === "turn-failed") {
        return "err";
    }

    return "muted";
}

/** Human-readable label for a gate outcome entry. */
export function outcomeLabel(entry) {
    const base =
        entry.outcome === "turn-failed"
            ? "turn failed"
            : entry.outcome === "woke"
              ? "woke"
              : entry.outcome;

    return entry.reason ? `${base}: ${entry.reason}` : base;
}

/** Format a routine's optional cost or token cap. */
export function formatBudget(budget, spent) {
    if (!budget) {
        return null;
    }

    if (budget.unit === "tokens") {
        const limit = `${Number(budget.limit).toLocaleString("en-US")} tok cap`;

        return spent === undefined
            ? limit
            : `${Math.round(spent).toLocaleString("en-US")} of ${limit}`;
    }

    const limit = `$${Number(budget.limit).toFixed(2)} cap`;

    return spent === undefined ? limit : `$${Number(spent).toFixed(2)} of ${limit}`;
}

/** Quiet monospace code tag showing an attached Host gate script name. */
export function GateBadge({ gate }) {
    if (!gate) {
        return null;
    }

    return html`<code class="gate-tag" data-part="gate-badge" title=${`Gate script: ${gate}`}>
        <span class="gate-tag-key">gate</span>
        <span class="gate-tag-name">${gate}</span>
    </code>`;
}

/** Compact semantic status line for one gate outcome. */
export function OutcomeBadge({ entry, showTime = true, script = false }) {
    if (!entry) {
        return null;
    }

    const label = script && entry.outcome === "woke" ? "delivered" : outcomeLabel(entry);
    const when = showTime && entry.at ? formatWhen(entry.at) : "";

    return html`<span
        class=${`routine-outcome ${outcomeTone(entry.outcome)}`}
        data-part="gate-outcome"
        title=${when ? `${label} · ${when}` : label}
    >
        <span class="routine-outcome-dot" aria-hidden="true"></span>
        <span class="routine-outcome-label">${label}</span>
        ${when && html`<span class="routine-outcome-at mono">${when}</span>`}
    </span>`;
}

/** Latest gate outcome plus collapsible earlier history for schedules and hooks sheets. */
export function GateOutcomeList({ entries, script = false }) {
    if (!entries || entries.length === 0) {
        return null;
    }

    const [latest, ...earlier] = entries;

    return html`<div class="gate-outcomes" data-part="gate-outcomes">
        <div class="small">
            <${OutcomeBadge} entry=${latest} script=${script} />
        </div>
        ${
            earlier.length > 0 &&
            html`<details class="schedule-history small muted">
                <summary>${earlier.length} earlier gate ${earlier.length === 1 ? "outcome" : "outcomes"}</summary>
                <div class="gate-outcomes-list">
                    ${earlier.map(
                        (entry, index) =>
                            html`<div key=${`${entry.at}:${index}`}>
                                <${OutcomeBadge} entry=${entry} script=${script} />
                            </div>`,
                    )}
                </div>
            </details>`
        }
    </div>`;
}

/** Owner-only gate picker fed by GET /api/gates (`{ gates: [{ name, runnable, reason? }] }`). */
export function GateSelect({
    gates,
    value,
    disabled = false,
    required = false,
    label = "Gate script",
    onChange,
}) {
    const list = gates ?? [];
    const missingCurrent = value && !list.some((item) => item.name === value);

    return html`<select
        class="gate-select mono"
        aria-label=${label}
        value=${value ?? ""}
        disabled=${disabled}
        onChange=${(event) => onChange(event.currentTarget.value)}
    >
        <option value="" disabled=${required}>
            ${required ? "Choose a script" : "No gate (always wake)"}
        </option>
        ${missingCurrent && html`<option value=${value}>${value} (missing on host)</option>`}
        ${list.map(
            (item) => html`<option key=${item.name} value=${item.name} disabled=${!item.runnable}>
                ${item.runnable ? item.name : `${item.name} (${item.reason ?? "not runnable"})`}
            </option>`,
        )}
    </select>`;
}

// Hide known shares here. Only the server can check outstanding invitations and recheck on delivery.
function programChat(session, botId) {
    const owner =
        session.bot?.id ??
        session.profileId ??
        session.worksFor?.id ??
        session.forkedFrom?.ownerBot?.botId;

    return (
        Boolean(botId) &&
        owner === botId &&
        !session.groupRoom &&
        !session.shared &&
        !store.state.users?.some(
            (user) => user.id !== store.state.me?.id && user.sessions?.includes(session.id),
        )
    );
}

/** Where a routine delivers: a fresh chat, its own, or another session. */
export function RunChatSelect({
    sessions,
    home,
    value,
    botId,
    fresh = false,
    disabled = false,
    label,
    onChange,
}) {
    const others = sessions.filter(
        (session) =>
            session.id !== home &&
            session.routine === undefined &&
            !session.archived &&
            !session.routineEmptyHome &&
            (botId === undefined || programChat(session, botId)),
    );
    const missing = typeof value === "number" && !others.some((session) => session.id === value);

    const select = html`<select
        aria-label=${label}
        value=${value === null ? "" : String(value)}
        disabled=${disabled}
        onChange=${(event) => {
            const picked = event.currentTarget.value;

            if (picked === "fresh") {
                onChange(picked);
            } else {
                onChange(picked === "" ? null : Number(picked));
            }
        }}
    >
        ${fresh && html`<option value="fresh">New chat each run</option>`}
        <option value="">Its own chat</option>
        ${missing && html`<option disabled value=${String(value)}>Session ${value} (unavailable)</option>`}
        ${others.map(
            (session) => html`<option key=${session.id} value=${String(session.id)}>
                ${session.bot?.name ? `${session.bot.name} · ` : ""}${session.title ?? "New session"}
            </option>`,
        )}
    </select>`;

    return html`${select}
    ${
        typeof value === "number" &&
        html`<span class="muted small">
            Whoever sees that chat sees what is delivered. If it is private now and you share it later, runs come back to the routine's own chat.
        </span>`
    }`;
}

/** What Run now on a script-only routine did, in words. */
export function scriptRunMessage(ran) {
    if (ran.outcome === "failed") {
        return `The script failed: ${ran.reason}.`;
    }

    return ran.outcome === "silent" ? "The script had no output." : "The output was delivered.";
}
