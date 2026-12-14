import { useState } from "preact/hooks";
import { outcomeTone } from "../access/gate-ui.js";
import { Face, faceOf } from "../faces/face.js";
import { store } from "../sessions/stream/store.js";
import { PopoverMenu } from "../shell/controls.js";
import { html, Icon } from "../shell/ui.js";

// The phone drawer unmounts on navigation. Keep the sort inputs, not stale display marks.
const kept = new Map();
const defaults = { query: "", state: "all", botId: "all", sort: "smart" };
let filters = defaults;

export const clearRanks = () => kept.clear();
export const rowKey = (row) => `${row.sessionId}:${row.scheduleId}`;

export const keepRank = (row) => {
    if (row?.rank && row.rank.tier < 4) {
        kept.set(rowKey(row), row.rank);
    }
};

const botKey = (row) => row.botId ?? "__other__";
const inactive = (row) => !!(row.paused || row.capReached || row.held || row.program?.held);
const ended = (row) => !!(row.ended || row.finished || row.times === 0);
const issues = (row) =>
    row.failed ||
    row.admissionError ||
    (inactive(row) && !row.paused) ||
    outcomeTone(row.lastOutcome?.outcome) === "err";
const states = {
    unread: (r) => r.unread,
    issues,
    paused: (r) => r.paused,
    script: (r) => r.script,
};
const labels = { unread: "Unread", issues: "Issues", paused: "Paused", script: "No model" };
const modes = { smart: "Smart", recent: "Recientes", next: "Próxima" };

function matches(row, { query, state, botId }) {
    const fields = [row.title, row.botName, row.text, row.gate, row.repeat, row.runIn?.title];

    return (
        (state === "all" || states[state](row)) &&
        (botId === "all" || botKey(row) === botId) &&
        fields.join(" ").toLowerCase().includes(query.trim().toLowerCase())
    );
}

export function ranked(row, mark, priority) {
    const tier = priority.indexOf(mark?.shape);
    const rest = ended(row) ? 6 : 4 + Number(inactive(row));
    const liveTier = tier < 0 ? rest : tier;
    const pinned = kept.get(rowKey(row));
    const rank = {
        tier: pinned ? Math.min(pinned.tier, liveTier) : liveTier,
        recent: Math.max(pinned?.recent ?? 0, row.lastRunAt ?? 0),
        next: row.next,
    };

    return { ...row, rank, mark, unread: tier >= 0, failed: mark?.shape === "failed" };
}

function compare(mode, a, b) {
    const next = a.rank.next - b.rank.next;
    const recent = b.rank.recent - a.rank.recent || next;

    if (mode === "recent") {
        return recent;
    }

    if (mode === "next") {
        return Number(ended(a) || inactive(a)) - Number(ended(b) || inactive(b)) || next;
    }

    return a.rank.tier - b.rank.tier || (a.rank.tier < 4 ? recent : next);
}

export function BotLabel({ row, size = 14 }) {
    const profile = store.state.sessions.find((s) => s.bot?.id === row.botId && s.bot)?.bot;

    return html`${row.botId && html`<${Face} ...${faceOf(profile ?? { id: row.botId })} size=${size} />`}${row.botName ?? "Other"}`;
}

export function BotChoices({ rows, value, choose }) {
    return [...new Map(rows.map((row) => [botKey(row), row]))].map(
        ([key, row]) => html`<button
        key=${key}
        class=${`chip toggle ${key === value ? "on" : ""}`}
        aria-pressed=${key === value}
        onClick=${() => choose(key === value ? "all" : key)}
    ><${BotLabel} row=${row} /></button>`,
    );
}

function Controls({ rows, hooks, filter, change }) {
    const [open, setOpen] = useState(false);
    const { state, botId, query, sort } = filter;
    const count = Number(state !== "all") + Number(botId !== "all");
    const cycle = () => change({ sort: { smart: "recent", recent: "next", next: "smart" }[sort] });
    const trigger = html`<button class="chip" aria-expanded=${open} onClick=${() => setOpen(!open)}>
        <${Icon} name="filter" size=${13}/>Filters ${count || ""}
    </button>`;

    return html`<div class="routine-controls">
        <input type="search" placeholder="Filter…" aria-label="Filter" value=${query} onInput=${(e) => change({ query: e.target.value })} />
        <${PopoverMenu} open=${open} label="Filters" trigger=${trigger} onClose=${() => setOpen(false)}>
            <div class="routine-choices">
                ${Object.entries(states).map(([key, test]) => {
                    const n = rows.filter(test).length;

                    return (
                        n > 0 &&
                        html`<button
                        class=${`chip toggle ${state === key ? "on" : ""}`}
                        aria-pressed=${state === key}
                        onClick=${() => change({ state: state === key ? "all" : key })}
                    >${labels[key]} ${n}</button>`
                    );
                })}
                <${BotChoices} rows=${rows} value=${botId} choose=${(id) => change({ botId: id })} />
                <button class="text-action" onClick=${() => change({ ...defaults, sort })}>Clear</button>
            </div>
        <//>
        ${
            !hooks &&
            html`<button class="chip" title="Sort" onClick=${cycle}>
            <${Icon} name="sort" size=${13}/>${modes[sort]}
        </button>`
        }
    </div>`;
}

export function resetTab() {
    clearRanks();
    filters = defaults;
}

export function useRoutineControls(rows, hooks) {
    const [, set] = useState(filters);

    const change = (patch) => {
        filters = { ...filters, ...patch };
        set(filters);
    };

    const visible = rows.length >= 8;
    const filter = visible ? filters : defaults;
    const sorted = rows
        .filter((r) => matches(r, filter))
        .sort((a, b) =>
            hooks
                ? Number(b.unread) - Number(a.unread) || compare("recent", a, b)
                : compare(filter.sort, a, b),
        );

    return {
        sorted,
        flat: filter.sort !== "smart",
        bar:
            visible &&
            html`<${Controls} rows=${rows} hooks=${hooks} filter=${filter} change=${change} />`,
    };
}
