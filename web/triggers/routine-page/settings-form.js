// A routine's settings as its page edits them: the draft, what a Save sends of it (a new routine's whole body, or only
// what changed), and the form.
import { BotChips } from "../../bots/bot-chip.js";
import { actions } from "../../sessions/stream/store.js";
import { html } from "../../shell/ui.js";
import { Section } from "../automation-page.js";
import {
    GateScriptField,
    RunsField,
    SpendCapField,
    buildRoutinePayload,
} from "../routine-fields.js";
import { phraseOf, shapeOf, shapeProblem } from "../routine-when.js";
import { RoutineDestination } from "./model-field.js";
import { WhenEditor } from "./when-editor.js";

const MAX_TIMES = 1000;
const MOVE_NOTE =
    "Save moves it: it starts again in a new chat for that bot, with its spend count at zero. This chat keeps its runs and is archived.";

export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** The draft the settings edit, from the routine as listed. A one-time prompt runs once: it shows no count. */
export function draftOf(row) {
    const counted = row.times !== undefined && row.every !== undefined;

    return {
        bot: row.botId ?? "",
        script: row.script === true,
        modelChoice: row.modelChoice ?? null,
        title: row.title ?? "",
        text: row.text ?? "",
        shape: shapeOf(row.every),
        gate: row.gate ?? "",
        runIn: row.perRun ? "fresh" : (row.runIn?.sessionId ?? null),
        capUnit: row.budget?.unit ?? "none",
        capLimit: row.budget ? String(row.budget.limit) : "",
        ends: counted,
        times: counted ? String(row.times) : "",
        drop: row.drop === true,
    };
}

/** A new routine's draft: for `bot`, from `from` (a routine's draft, when duplicating one). */
export function newDraft(bot, from) {
    return {
        bot,
        script: false,
        modelChoice: null,
        title: "",
        text: "",
        shape: { kind: "daily", at: "09:00" },
        gate: "",
        runIn: "fresh",
        capUnit: "none",
        capLimit: "",
        ends: false,
        times: "",
        drop: true,
        ...from,
    };
}

const once = (draft) => draft.shape.kind === "once";
/** Whether the draft sets how many times it runs: a repeat that ends, or a prompt at one time (once). */
const counted = (draft) => (once(draft) ? !draft.script : draft.ends);

function timesOf(draft) {
    if (!draft.ends) {
        return null;
    }

    const times = Number(draft.times);

    if (!Number.isInteger(times) || times < 1 || times > MAX_TIMES) {
        throw new Error(`Runs: a whole number from 1 to ${MAX_TIMES}.`);
    }

    return times;
}

/** What the draft cannot save as it is; the server checks the rest. */
export function draftProblem(draft) {
    if (!draft.script && draft.modelChoice && draft.runIn !== "fresh") {
        return "Reset the routine model before selecting a retained chat.";
    }

    if (once(draft) && !draft.script && draft.gate !== "") {
        return "A gated routine must repeat: pick a repeat, or no gate script.";
    }

    if (!once(draft)) {
        timesOf(draft);
    }

    return "";
}

/** The body of POST /api/routines for a new routine. */
export function newPayload(draft, attemptId) {
    const problem = draftProblem(draft);

    if (problem) {
        throw new Error(problem);
    }

    const times = once(draft) ? (draft.script ? null : 1) : timesOf(draft);

    const payload = buildRoutinePayload({
        attemptId,
        ...draft,
        when: phraseOf(draft.shape),
        times,
        drop: times !== null && draft.drop,
    });

    return { ...payload, modelChoice: draft.script ? undefined : (draft.modelChoice ?? undefined) };
}

/** Whether a new routine's draft has what it needs: a time, and a script, or a prompt and a complete spend cap. */
export function newReady(draft) {
    if (draft.bot === "" || shapeProblem(draft.shape) !== "") {
        return false;
    }

    if (draft.script) {
        return draft.gate !== "";
    }

    return draft.text.trim() !== "" && (draft.capUnit === "none" || draft.capLimit.trim() !== "");
}

/**
 * What a Save sends: only what changed, in the order the server takes it; `move`, a new bot, goes last, from what was
 * saved.
 */
export function changesOf(row, saved, draft) {
    const problem = draftProblem(draft);

    if (problem) {
        throw new Error(problem);
    }

    const edit = {};

    if (!same(saved.shape, draft.shape)) {
        edit.when = phraseOf(draft.shape);
    }

    if (draft.title.trim() !== saved.title.trim()) {
        edit.title = draft.title.trim();
    }

    if (!row.script && draft.text.trim() !== saved.text.trim()) {
        edit.text = draft.text.trim();
    }

    if (!row.script && (draft.capUnit !== saved.capUnit || draft.capLimit !== saved.capLimit)) {
        const limit = Number(draft.capLimit);

        if (draft.capUnit !== "none" && !(limit > 0)) {
            throw new Error("Enter a positive cap, or choose No cap.");
        }

        edit.budget =
            draft.capUnit === "none"
                ? null
                : {
                      unit: draft.capUnit,
                      limit: draft.capUnit === "tokens" ? Math.round(limit) : limit,
                  };
    }

    // A repeat says its count each time it changes, and when it stops being a time that runs once (whose count is one).
    if (
        !once(draft) &&
        (once(saved) || draft.ends !== saved.ends || (draft.ends && draft.times !== saved.times))
    ) {
        edit.times = timesOf(draft);
    }

    if (counted(draft) && draft.drop !== saved.drop) {
        edit.drop = draft.drop;
    }

    return {
        edit: Object.keys(edit).length > 0 ? edit : null,
        ...Object.fromEntries(
            Object.entries({
                modelChoice: "modelChoice",
                gate: "gate",
                runIn: "runIn",
                move: "bot",
            })
                .filter(([, key]) => !same(saved[key], draft[key]))
                .map(([field, key]) => [field, draft[key]]),
        ),
    };
}

function deliverySteps(home, { program, scheduleId }, { runIn, modelChoice }) {
    // Program destinations use run-in, even when choosing a model in the same Save.
    const freshProgram = program && runIn === "fresh";
    const switchWithModel = !freshProgram && runIn === "fresh" && modelChoice;
    const model = switchWithModel ? { modelChoice, perRun: true } : { modelChoice };
    const chat = ["chat", () => actions.setScheduleRunInFor(home, scheduleId, runIn)];

    return [
        freshProgram && chat,
        modelChoice !== undefined && ["model", () => actions.editRoutine(home, scheduleId, model)],
        runIn !== undefined && !switchWithModel && !freshProgram && chat,
    ];
}

/** One Settings Save, in delivery-safe order. Completed steps remain visible if a later write fails. */
export async function saveRoutineChanges({ home, row, changes, done }) {
    const { scheduleId } = row;
    const { edit, gate, move } = changes;
    const liveSettings = [
        edit && ["settings", () => actions.editRoutine(home, scheduleId, edit)],
        gate !== undefined && [
            "gate",
            () => actions.setScheduleGateIn(home, scheduleId, gate || null),
        ],
    ];

    // Detach a gate before changing to a one-shot; attach after changing to a repeat.
    if (gate === "") {
        liveSettings.reverse();
    }

    const steps = [...liveSettings, ...deliverySteps(home, row, changes)];

    for (const [name, save] of steps.filter(Boolean)) {
        await save();
        done.push(name);
    }

    // Moving copies what was saved, so it goes last.
    return move === undefined ? null : actions.moveRoutine(home, scheduleId, move);
}

function spentWords({ budget, spent }) {
    const limit = Number(budget.limit);

    return budget.unit === "tokens"
        ? `${Math.round(spent).toLocaleString()} of ${limit.toLocaleString()} tokens spent`
        : `$${Number(spent).toFixed(2)} of $${Number(budget.limit).toFixed(2)} spent`;
}

/** How many times it runs, and whether it leaves Routines after the last: "Ends after N", "Remove when done". */
function TimesField({ draft, set, saving, left }) {
    if (once(draft) && draft.script) {
        return null;
    }

    return html`<div class="field routine-times">
        ${
            !once(draft) &&
            html`<span class="label">Ends</span>
                <div class="routine-page-row">
                    <div class="segmented" role="group" aria-label="Ends">
                        ${[
                            [false, "Never"],
                            [true, "After"],
                        ].map(
                            ([value, label]) => html`<button
                                key=${label}
                                type="button"
                                class=${draft.ends === value ? "on" : ""}
                                aria-pressed=${draft.ends === value}
                                disabled=${saving}
                                onClick=${() => set("ends")(value)}
                            >
                                ${label}
                            </button>`,
                        )}
                    </div>
                    ${
                        draft.ends &&
                        html`<input
                                class="mono routine-times-n"
                                type="number"
                                min="1"
                                max=${MAX_TIMES}
                                aria-label="Runs before it ends"
                                placeholder="3"
                                value=${draft.times}
                                disabled=${saving}
                                onInput=${(event) => set("times")(event.currentTarget.value)}
                            />
                            <span class="muted small">runs</span>`
                    }
                </div>
                ${
                    left !== undefined &&
                    html`<span class="muted small">${left} ${left === 1 ? "run" : "runs"} left</span>`
                }`
        }
        ${
            counted(draft) &&
            html`<label class="bot-check">
                <input
                    type="checkbox"
                    checked=${draft.drop}
                    disabled=${saving}
                    onChange=${(event) => set("drop")(event.currentTarget.checked)}
                />
                <span>Remove when done</span>
            </label>`
        }
    </div>`;
}

/** The settings: Bot, its time, what it does, where it runs and its limits. `row` is absent for a new routine. */
export function SettingsForm({ row, draft, saved, setDraft, saving, bots, untouched }) {
    const set = (field) => (value) => setDraft((current) => ({ ...current, [field]: value }));
    const script = row ? row.script === true : draft.script;

    return html`<fieldset class="routine-page-col" disabled=${saving}>
        ${
            bots.length > 0 &&
            html`<${Section} label="Bot">
                <${BotChips}
                    bots=${bots}
                    value=${draft.bot}
                    onPick=${set("bot")}
                    disabled=${saving}
                />
                ${
                    row &&
                    draft.bot !== saved.bot &&
                    html`<span class="muted small">${MOVE_NOTE}</span>`
                }
            <//>`
        }
        <${Section} label="Schedule">
            <${WhenEditor}
                shape=${draft.shape}
                canOnce=${script || draft.gate === ""}
                saving=${saving}
                untouched=${untouched}
                next=${row?.next}
                onShape=${set("shape")}
            />
            <${TimesField}
                draft=${{ ...draft, script }}
                set=${set}
                saving=${saving}
                left=${row && saved.ends && draft.ends && draft.times === saved.times ? row.times : undefined}
            />
        <//>
        <${Section} label="What it does">
            ${!row && html`<${RunsField} script=${draft.script} saving=${saving} onChange=${set("script")} />`}
            <label class="field">
                <span class="label">Title</span>
                <input
                    aria-label="Title"
                    maxlength="80"
                    placeholder=${row ? undefined : "Daily inbox check"}
                    value=${draft.title}
                    onInput=${(event) => set("title")(event.currentTarget.value)}
                />
            </label>
            ${
                !script &&
                html`<label class="field">
                    <span class="label">Prompt</span>
                    <textarea
                        aria-label="Prompt"
                        rows="4"
                        placeholder=${row ? undefined : "Check status and tell me only what needs action."}
                        value=${draft.text}
                        onInput=${(event) => set("text")(event.currentTarget.value)}
                    >
                        </textarea>
                </label>`
            }
            <${GateScriptField}
                value=${draft.gate}
                onChange=${set("gate")}
                saving=${saving}
                script=${script}
            />
        <//>
        <${Section} label="Where and limits">
            <${RoutineDestination}
                state=${{ ...draft, script }}
                set=${set}
                saving=${saving}
                target=${{ row, saved }}
            />
            ${
                !script &&
                html`<${SpendCapField}
                    capUnit=${draft.capUnit}
                    capLimit=${draft.capLimit}
                    saving=${saving}
                    onUnit=${set("capUnit")}
                    onLimit=${set("capLimit")}
                />`
            }
            ${
                row?.budget &&
                row.spent !== undefined &&
                html`<span class="muted small mono">${spentWords(row)}</span>`
            }
        <//>
    </fieldset>`;
}
