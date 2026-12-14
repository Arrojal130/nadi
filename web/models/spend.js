// Spend: what each session and person cost, and their limits.
import { useEffect, useRef, useState } from "preact/hooks";
import { api, attempt, closeSheet, store } from "../sessions/stream/store.js";
import { FieldError, SaveBar, useSettingsDraft } from "../shell/sheets/settings-form.js";
import { formatTokens, html, Icon, Loader, Sheet } from "../shell/ui.js";

/** The draft's word for "no limit": only the No limit action sets it, so an emptied field never removes a cap. */
const NO_LIMIT = "none";
const money = (amount) => `$${amount.toFixed(2)}`;
const largest = (rows) => rows.reduce((max, row) => Math.max(max, row.spent), 1);

/** A spend limit as the page's draft has it (`form`, under `id`), and (for the owner) a way to change it. */
function SpendLimit({ id, saved, editable, form }) {
    const [editing, setEditing] = useState(false);
    const field = useRef(null);
    const change = useRef(null);
    const edited = useRef(false);
    // What the draft held when Change opened: Cancel and Esc put that back.
    const value = form.value(id);
    const amount = Number(value);
    const opened = useRef(value);

    // Into the field as it opens; back to Change as it closes, so the keyboard keeps its place.
    useEffect(() => {
        if (editing) {
            field.current?.focus();
        } else if (edited.current) {
            change.current?.focus();
        }

        edited.current = editing;
    }, [editing]);

    if (!editing) {
        return html`<span class=${`muted small${form.isChanged(id) ? " changed" : ""}`} data-setting=${id}>
            ${value === NO_LIMIT ? "no limit" : `limit ${Number.isFinite(amount) ? money(amount) : value}`}
        </span>
        ${
            editable
                ? html`<button class="link small spend-change" ref=${change} onClick=${() => {
                      opened.current = value;
                      setEditing(true);
                  }}>
                    Change
                </button>`
                : html`<span class="spend-change" aria-hidden="true"></span>`
        }`;
    }

    const stopEditing = (text) => {
        form.set(id, text);
        setEditing(false);
    };

    return html`<span class="limit-edit" data-setting=${id}>
        $<input type="number" inputmode="decimal" min="0.01" step="0.01" aria-label="Limit in dollars" ref=${field} value=${value === NO_LIMIT ? "" : value} onInput=${(event) => form.set(id, event.currentTarget.value)} onKeyDown=${(
            event,
        ) => {
            // Esc lets go of the change, not the whole sheet.
            if (event.key === "Escape") {
                event.stopPropagation();
                stopEditing(opened.current);
            }
        }} />
        <button class="button small" onClick=${() => setEditing(false)}>Done</button>
        ${
            value !== NO_LIMIT &&
            html`<button class="button small ghost" onClick=${() => stopEditing(NO_LIMIT)}>No limit</button>`
        }
        <button class="icon-button" aria-label="Cancel" onClick=${() => stopEditing(opened.current)}>
            <${Icon} name="close" size=${16} />
        </button>
    </span>`;
}

/** Usage against a limit, or the largest spend in the group when there is no limit. */
function Usage({ row, max }) {
    const percent = Math.min(100, Math.max(0, (row.spent / (row.budget ?? max)) * 100));

    return html`<span
        class=${`spend-usage ${row.budget !== undefined && percent >= 80 ? "warn" : ""}`}
        style=${`--usage:${percent}%`}
        aria-hidden="true"
    ><span></span></span>`;
}

/** The limits a page's draft changed, as `{ person | session, budget }` bodies by draft key; an amount must be above 0. */
function budgetPatch(edits) {
    const patch = {};
    const errors = {};

    for (const [key, text] of Object.entries(edits)) {
        const amount = Number(text);

        if (text === NO_LIMIT) {
            patch[key] = null;
        } else if (text.trim() !== "" && amount > 0) {
            patch[key] = amount;
        } else {
            errors[key] = "Enter an amount above 0, or choose No limit.";
        }
    }

    return { patch, errors };
}

const budgetText = (budget) => (budget === undefined ? NO_LIMIT : String(budget));

/** What Pi spent, by person and by session, with the owner's limits, which wait for one Save. */
export function SpendSheet() {
    const owner = store.state.me?.role === "owner";
    const [data, setData] = useState(null);

    useEffect(() => {
        attempt(async () => setData(await api("spend")));
    }, []);

    const rows = [
        ...(data?.people ?? []).map((person) => ["person", person.id, person.name, person.budget]),
        ...(data?.sessions ?? []).map((session) => [
            "session",
            session.id,
            session.title,
            session.budget,
        ]),
    ];
    const names = new Map(rows.map(([kind, id, name]) => [`${kind}:${id}`, name]));

    // One request for each limit changed, one after the other: when one is refused, the ones before it stay saved
    // (each answer is the page's new data) and the bar says which.
    const sendBudgets = async (patch) => {
        const done = [];

        for (const [key, budget] of Object.entries(patch)) {
            const colon = key.indexOf(":");

            try {
                setData(
                    await api("spend", { [key.slice(0, colon)]: key.slice(colon + 1), budget }),
                );
                done.push(names.get(key));
            } catch (caught) {
                const saved = done.length > 0 ? `Saved: ${done.join(", ")}. ` : "";
                const refused = new Error(`${saved}${names.get(key)} not saved: ${caught.message}`);

                refused.field = key;

                throw refused;
            }
        }
    };

    const form = useSettingsDraft(
        Object.fromEntries(
            rows.map(([kind, id, , budget]) => [`${kind}:${id}`, budgetText(budget)]),
        ),
        { toPatch: budgetPatch, send: sendBudgets },
    );
    const peopleMax = largest(data?.people ?? []);
    const sessionsMax = largest(data?.sessions ?? []);
    const modelsMax = largest(data?.models ?? []);

    return html`<${Sheet} title="Spend" onClose=${closeSheet} wide=${true}>
        ${data === null && html`<${Loader} label="Adding it up" />`}
        ${
            data?.total !== undefined &&
            html`<p class="spend-total">
                <span>Pi spent</span> <strong>${money(data.total)}</strong> <span>on this server so far.</span>
            </p>`
        }
        <p class="muted small">
            Spend goes to whoever asked for the work. Past a limit, Pi takes no new messages there, a run that crosses it stops, and subagents' reports wait until it is raised.
        </p>
        ${
            data &&
            html`<div class="group">
                <div class="group-title">People</div>
                <div class="sheet-list">
                    ${data.people.map(
                        (person) => html`<div class="spend-row" key=${person.id}>
                            <span class="grow">${person.name}</span>
                            <${Usage} row=${person} max=${peopleMax} />
                            <span class="mono">${money(person.spent)}</span>
                            <${SpendLimit}
                                id=${`person:${person.id}`}
                                saved=${budgetText(person.budget)}
                                editable=${owner && person.id !== store.state.me?.id}
                                form=${form}
                            />
                            <${FieldError} form=${form} name=${`person:${person.id}`} />
                        </div>`,
                    )}
                </div>
            </div>
            <div class="group">
                <div class="group-title">Sessions</div>
                <div class="sheet-list">
                    ${data.sessions.map(
                        (session) => html`<div class="spend-row" key=${session.id}>
                            <span class="grow">${session.title}</span>
                            <${Usage} row=${session} max=${sessionsMax} />
                            <span class="mono">${money(session.spent)}</span>
                            <${SpendLimit}
                                id=${`session:${session.id}`}
                                saved=${budgetText(session.budget)}
                                editable=${owner}
                                form=${form}
                            />
                            <${FieldError} form=${form} name=${`session:${session.id}`} />
                        </div>`,
                    )}
                </div>
            </div>`
        }
        ${
            data?.models?.length > 0 &&
            html`<div class="group">
                <div class="group-title">Models</div>
                <div class="sheet-list">
                    ${data.models.map(
                        (row) => html`<div class="spend-row" key=${row.model}>
                            <span class="grow" title=${row.model}>
                                ${row.model}
                                <span class="muted small"> · ${formatTokens(row.input)} in · ${formatTokens(row.output)} out</span>
                            </span>
                            <${Usage} row=${row} max=${modelsMax} />
                            <span class="mono">${money(row.spent)}</span>
                        </div>`,
                    )}
                </div>
            </div>`
        }
        ${owner && html`<${SaveBar} form=${form} />`}
    <//>`;
}
