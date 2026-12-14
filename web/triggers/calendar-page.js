import { useRef, useState } from "preact/hooks";
import { Face, faceOf } from "../faces/face.js";
import { actions, navigate, openRoutinePage, store } from "../sessions/stream/store.js";
import { useBack } from "../shell/back.js";
import { html, Icon } from "../shell/ui.js";
import { AutomationHead, useNarrow } from "./automation-page.js";
import { BotChoices, BotLabel } from "./routines-controls.js";
import { RoutineRun, useRoutineData } from "./routines-pane.js";

const date = (day, offset = 0) =>
    new Date(day.getFullYear(), day.getMonth(), day.getDate() + offset);
const monday = (day) => date(day, -((day.getDay() + 6) % 7));
const label = (day) => day.toLocaleDateString([], { dateStyle: "medium" });

function period(day, view) {
    const month = (shift) => new Date(day.getFullYear(), day.getMonth() + shift, 1);
    const week = view === "Week";
    const grid = view === "Month";
    const start = week ? monday(day) : month(0);
    const end = week ? date(start, 7) : month(1);
    const first = grid ? monday(start) : start;
    const days = [];

    for (let d = first; d < end; d = date(d, 1)) {
        days.push(d);
    }

    const title = week
        ? `${label(start)} – ${label(date(end, -1))}`
        : start.toLocaleDateString([], { month: "long", year: "numeric" });

    return {
        days,
        title,
        from: +first,
        to: +end - 1,
        move: (n) => (week ? date(day, n * 7) : month(n)),
    };
}

function openEvent(ev) {
    if (ev.runSessionId || ev.kind === "schedule") {
        navigate(ev.runSessionId ?? ev.sessionId);
    } else {
        openRoutinePage(ev.sessionId, ev.scheduleId);
    }
}

function EventFace({ botId }) {
    if (!botId) {
        return null;
    }

    const profile = store.state.sessions.find((s) => s.bot?.id === botId && s.bot)?.bot;

    return html`<${Face} ...${faceOf(profile ?? { id: botId })} size=${18} />`;
}

function EventRow({ ev }) {
    const clock = new Date(ev.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const flags = [
        ev.botName,
        ev.outcome,
        ev.paused && "Paused",
        ev.capReached && "Cap reached",
        ev.held && "Held",
        ev.ranEarly && "Ran early",
        ev.skipped && !ev.ranEarly && "Skipped",
    ];

    return html`<div class="calendar-event-row" data-paused=${!!ev.paused}>
        <button class="calendar-event-btn" type="button" data-past=${ev.isPast} onClick=${() => openEvent(ev)}>
            <span class="mono muted calendar-event-time">${clock}</span>
            <${EventFace} botId=${ev.botId} />
            <span class="calendar-event-copy">
                <span class="routine-row-title">${ev.title}</span>
                <span class="muted small">${flags.filter(Boolean).join(" · ")}</span>
            </span>
        </button>
        ${!ev.isPast && ev.canRun && html`<${RoutineRun} row=${ev} />`}
    </div>`;
}

function MonthGrid({ days, day, pick, at }) {
    const today = +date(new Date());

    return html`<div class="calendar-grid">
        ${days.slice(0, 7).map((d) => html`<span class="calendar-dow">${d.toLocaleDateString([], { weekday: "short" })}</span>`)}
        ${days.map((d) => {
            const count = at(d).length;

            return html`<button
                type="button"
                class="button small calendar-cell"
                aria-label=${label(d)}
                aria-pressed=${+date(day) === +d}
                data-today=${+d === today}
                disabled=${d.getMonth() !== day.getMonth()}
                onClick=${() => pick(d)}
            >
                <span class="mono">${d.getDate()}</span>
                <small class="mono">${count || ""}</small>
            </button>`;
        })}
    </div>`;
}

function HighFreqStrip({ items }) {
    if (!items.length) {
        return null;
    }

    return html`<div class="calendar-highfreq" aria-label="High frequency">
        <span class="calendar-highfreq-head muted small">
            <${Icon} name="bolt" size=${13} />High frequency
        </span>
        <div class="routine-choices">
            ${items.map(
                (
                    ev,
                ) => html`<button class="chip" type="button" key=${ev.id} onClick=${() => openEvent(ev)}>
                    <${BotLabel} row=${ev} size=${14} /> · ${ev.title} <span class="mono muted">${ev.cadence}</span>
                </button>`,
            )}
        </div>
    </div>`;
}

function CalendarBody({ data, days, day, pick, view, narrow, bot, choose, paused, toggle }) {
    const show = (e) =>
        (paused || e.isPast || !e.paused) && (bot === "all" || bot === (e.botId ?? "__other__"));
    const filtered = data.events.filter(show);
    const events = Map.groupBy(filtered, (e) => new Date(e.at).toDateString());
    const at = (d) => events.get(d.toDateString()) ?? [];
    const list = view === "Month" ? [day] : days;
    const hasPast =
        list.some((d) => at(d).some((ev) => ev.isPast)) || +date(list[0]) < +date(new Date());

    return html`<div class="calendar-body">
        <div class="routine-choices calendar-filters">
            <${BotChoices} rows=${[...data.events, ...data.highFrequency]} value=${bot} choose=${choose} />
            <button
                type="button"
                class=${`chip toggle ${paused ? "on" : ""}`}
                aria-pressed=${paused}
                onClick=${() => toggle(!paused)}
            >
                Show paused
            </button>
        </div>
        <${HighFreqStrip} items=${data.highFrequency.filter(show)} />
        ${view === "Month" && html`<${MonthGrid} days=${days} day=${day} pick=${pick} at=${at} />`}
        ${hasPast && html`<small class="muted">Retained history · last 10 runs per routine</small>`}
        <div class=${view === "Week" && !narrow ? "calendar-week-grid" : "calendar-day-list"}>
            ${list.map(
                (d) =>
                    (view !== "Agenda" || at(d).length > 0) &&
                    html`<section class="calendar-day-section" key=${+d}>
                        <div class="calendar-day-head">
                            <strong>${label(d)}</strong>
                            ${!at(d).length && html`<span class="muted small">No runs</span>`}
                        </div>
                        ${at(d).map((ev) => html`<${EventRow} ev=${ev} key=${ev.id} />`)}
                    </section>`,
            )}
        </div>
    </div>`;
}

export function CalendarPage() {
    const box = useRef(null);
    const narrow = useNarrow(box, true);
    const close = () => store.set({ tool: null, drawer: narrow });

    useBack(true, close);
    const [day, pick] = useState(() => new Date());
    const [view, switchTo] = useState("Month");
    const [bot, choose] = useState("all");
    const [paused, toggle] = useState(false);
    const range = period(day, view);
    const { from, to } = range;
    const { data, error } = useRoutineData(`${from}:${to}`, () =>
        actions.routineCalendar(from, to),
    );

    return html`<section class="board routine-page" data-part="routine-calendar" ref=${box}>
        <${AutomationHead} narrow=${narrow} title="Calendar" onClose=${close} />
        <div class="routine-page-scroll">
            <div class="calendar-toolbar">
                <div class="segmented">
                    ${["Month", "Week", "Agenda"].map(
                        (v) => html`<button
                            type="button"
                            aria-pressed=${view === v}
                            class=${view === v ? "on" : ""}
                            onClick=${() => switchTo(v)}
                        >
                            ${v}
                        </button>`,
                    )}
                </div>
                <div class="calendar-nav">
                    <button class="icon-button calendar-nav-btn" type="button" aria-label="Previous" onClick=${() => pick(range.move(-1))}>
                        <${Icon} name="back" size=${15} />
                    </button>
                    <span class="calendar-period-title">${range.title}</span>
                    <button class="icon-button calendar-nav-btn" type="button" aria-label="Next" onClick=${() => pick(range.move(1))}>
                        <${Icon} name="chevron" size=${15} />
                    </button>
                    <button class="button small" type="button" onClick=${() => pick(new Date())}>Today</button>
                </div>
            </div>
            ${data?.from === from && data.to === to && !error ? html`<${CalendarBody} data=${data} days=${range.days} day=${day} pick=${pick} view=${view} narrow=${narrow} bot=${bot} choose=${choose} paused=${paused} toggle=${toggle} />` : html`<div class="sessions-empty">${error || "Loading…"}</div>`}
        </div>
    </section>`;
}
