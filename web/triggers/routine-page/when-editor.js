// A routine's time as its page edits it: common times, how it repeats, and the next times it gives.
import { ChipPick } from "../../shell/controls.js";
import { formatWhen, html } from "../../shell/ui.js";
import {
    COMMON,
    DAY_SHORT,
    KIND_OPTIONS,
    WEEK,
    phraseOf,
    previewTimes,
    shapeProblem,
} from "../routine-when.js";

const CLOCK_KINDS = new Set(["daily", "weekdays", "days"]);
const toggled = (days, day) =>
    days.includes(day) ? days.filter((each) => each !== day) : [...days, day];

/** `canOnce`: a time that does not repeat will do (a script, or a prompt with no gate). */
export function WhenEditor({ shape, canOnce, saving, untouched, next, onShape }) {
    const set = (change) => onShape({ ...shape, ...change });

    const pick = (kind) => {
        const at = shape.at ?? "09:00";

        onShape(
            kind === "every"
                ? { kind, n: "2", unit: "h" }
                : kind === "cron"
                  ? {
                        kind,
                        cron: phraseOf({ ...shape }).startsWith("cron ") ? shape.cron : "0 9 * * *",
                    }
                  : kind === "once"
                    ? { kind, phrase: "" }
                    : { kind, at, ...(kind === "days" ? { days: shape.days ?? [1] } : {}) },
        );
    };

    // The time as saved needs no checking: a one-time routine's starts with no phrase, and says when it is set for.
    const problem = untouched ? "" : shapeProblem(shape);
    const preview = previewTimes(shape, 3);
    const options = KIND_OPTIONS.filter(
        ([kind]) => kind !== "once" || canOnce || shape.kind === "once",
    );
    const timeField = html`<label class="field routine-page-time">
        <span class="label">Time</span>
        <input
            class="mono"
            type="time"
            aria-label="Time"
            value=${shape.at}
            disabled=${saving}
            onInput=${(event) => set({ at: event.currentTarget.value })}
        />
    </label>`;

    return html`<div class="routine-page-when">
        <div class="chips routine-page-chips" role="group" aria-label="Common times">
            ${COMMON.map(([label, preset]) => {
                const on = phraseOf(preset) === phraseOf(shape);

                return html`<${ChipPick}
                    key=${label}
                    label=${label}
                    on=${on}
                    disabled=${saving}
                    onToggle=${() => onShape(structuredClone(preset))}
                />`;
            })}
        </div>
        <div class="routine-page-row">
            <label class="field routine-page-grow">
                <span class="label">Repeats</span>
                <select
                    aria-label="Repeats"
                    value=${shape.kind}
                    disabled=${saving}
                    onChange=${(event) => pick(event.currentTarget.value)}
                >
                    ${options.map(
                        ([kind, label]) => html`<option
                        key=${kind}
                        value=${kind}
                    >
                        ${label}</option>`,
                    )}
                </select>
            </label>
            ${CLOCK_KINDS.has(shape.kind) && timeField}
            ${
                shape.kind === "every" &&
                html`<label class="field routine-page-n">
                        <span class="label">Every</span>
                        <input
                            class="mono"
                            type="number"
                            min=${shape.unit === "m" ? 10 : 1}
                            aria-label="Every"
                            value=${shape.n}
                            disabled=${saving}
                            onInput=${(event) => set({ n: event.currentTarget.value })}
                        />
                    </label>
                    <label class="field">
                        <span class="label">Unit</span>
                        <select
                            aria-label="Unit"
                            value=${shape.unit}
                            disabled=${saving}
                            onChange=${(event) => set({ unit: event.currentTarget.value })}
                        >
                            <option value="m">minutes</option>
                            <option value="h">hours</option>
                        </select>
                    </label>`
            }
        </div>
        ${
            shape.kind === "days" &&
            html`<div class="chips routine-page-chips" role="group" aria-label="Days">
                ${WEEK.map((day) => {
                    const on = shape.days.includes(day);

                    return html`<${ChipPick}
                        key=${day}
                        label=${DAY_SHORT[day]}
                        on=${on}
                        disabled=${saving}
                        onToggle=${() => set({ days: toggled(shape.days, day) })}
                    />`;
                })}
            </div>`
        }
        ${
            shape.kind === "cron" &&
            html`<label class="field">
                <span class="label">Cron line</span>
                <input
                    class="mono"
                    aria-label="Cron line"
                    placeholder="0 8 * * 1-5"
                    value=${shape.cron}
                    disabled=${saving}
                    onInput=${(event) => set({ cron: event.currentTarget.value })}
                />
            </label>`
        }
        ${
            shape.kind === "once" &&
            html`<label class="field">
                <span class="label">When</span>
                <input
                    class="mono"
                    aria-label="When"
                    placeholder="tomorrow 9:00, fri 17:30, in 7d"
                    value=${shape.phrase}
                    disabled=${saving}
                    onInput=${(event) => set({ phrase: event.currentTarget.value })}
                />
            </label>`
        }
        ${
            problem
                ? html`<span class="error small" role="alert">${problem}</span>`
                : untouched && shape.kind === "once"
                  ? html`<span class="muted small">
                        Set for <span class="mono">${formatWhen(next)}</span>
                    </span>`
                  : preview.length > 0 &&
                    html`<span class="muted small">
                      Next: <span class="mono">${preview.map(formatWhen).join(" · ")}</span>
                  </span>`
        }
    </div>`;
}
