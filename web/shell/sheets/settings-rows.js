// The rows Settings pages are made of: a setting's name with its control, and the fields of a page's draft
// (`useSettingsDraft`, in `settings-form.js`) that wait for the page's Save.
import { SwitchLine } from "../controls.js";
import { html } from "../ui.js";
import { FieldError } from "./settings-form.js";

/** One setting, as pi-web-desktop lays it out: its name with the control at its end, and what it does under them. */
export function Row({ title, about, footer, children }) {
    return html`<div class="settings-row">
        <div class="settings-row-head">
            <span class="settings-row-title">${title}</span>
            ${children}
        </div>
        <div class="settings-row-description">${about}</div>
        ${footer}
    </div>`;
}

/**
 * What a page sends for the settings its draft changed: blank text clears the owner's value, and seconds are checked
 * here (`timeouts`: by key, `{ bounds, errorText }`) so a typo never reaches the server.
 */
export function modelPatch(edits, timeouts = {}) {
    const patch = {};
    const errors = {};

    for (const [key, value] of Object.entries(edits)) {
        const timeout = timeouts[key];

        if (timeout === undefined) {
            patch[key] = typeof value === "string" ? value.trim() || null : value;
        } else {
            const seconds = String(value).trim();
            const outside =
                Number(seconds) < timeout.bounds.min || Number(seconds) > timeout.bounds.max;

            if (seconds === "") {
                patch[key] = null;
            } else if (!/^\d+$/.test(seconds) || outside) {
                errors[key] = timeout.errorText;
            } else {
                patch[key] = Number(seconds);
            }
        }
    }

    return { patch, errors };
}

/** A model, language or text setting of a page's draft: it waits for the page's Save. */
export function FunctionModelRow({
    form,
    field,
    title,
    label = title,
    about,
    options,
    optionGroups = [],
    placeholder,
    maxLength,
}) {
    const onInput = (event) => form.set(field, event.target.value);

    return html`<div class="settings-rows">
        <${Row} title=${title} about=${about} />
        ${
            options
                ? html`<select
                    aria-label=${label}
                    data-setting=${field}
                    disabled=${form.saving}
                    value=${form.value(field)}
                    onChange=${onInput}
                >
                ${modelOptions(options)}
                ${optionGroups.map(
                    ({ id, name, options }) => html`<optgroup key=${id} label=${name}>
                    ${modelOptions(options)}
                </optgroup>`,
                )}
            </select>`
                : html`<input
                    aria-label=${label}
                    data-setting=${field}
                    disabled=${form.saving}
                    value=${form.value(field)}
                    placeholder=${placeholder}
                    maxLength=${maxLength}
                    onInput=${onInput}
                />`
        }
        <${FieldError} form=${form} name=${field} />
    </div>`;
}

/** One of a few choices in a page's draft. `matches` says which choice a saved value is. */
export function SegmentedRow({
    form,
    field,
    title,
    about,
    choices,
    matches = (left, right) => left === right,
}) {
    const selected = form.value(field);

    return html`<div class="settings-rows">
        <${Row} title=${title} about=${about} />
        <div class="row">
            <div class="segmented" role="radiogroup" aria-label=${title} data-setting=${field}>
                ${choices.map(([value, name]) => {
                    const on = matches(selected, value);

                    return html`<button
                        key=${value}
                        type="button"
                        role="radio"
                        disabled=${form.saving}
                        class=${on ? "on" : ""}
                        aria-checked=${String(on)}
                        onClick=${() => form.set(field, value)}
                    >
                        ${name}
                    </button>`;
                })}
            </div>
        </div>
        <${FieldError} form=${form} name=${field} />
    </div>`;
}

function modelOptions(options) {
    return options.map(
        ([value, label]) => html`<option key=${value} value=${value}>${label}</option>`,
    );
}

export function offModelOptions(saved, listed) {
    return [["", "Off"], ...(saved && !listed ? [[saved, `${saved} (unavailable)`]] : [])];
}

export const COMPACTION_LEVELS = [
    ["", "Model default"],
    ...["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((level) => [level, level]),
];
export const VISION_MODES = [
    ["describe", "Describe"],
    ["on-demand", "On-demand"],
    ["native", "Native"],
];
export const VISION_TIMEOUT = { default: 30, min: 5, max: 120 };
const VISION_TIMEOUT_ERROR = "visionTimeoutSec: use whole seconds from 5 to 120.";

export const TRANSCRIPTION_TIMEOUT = { default: 60, min: 5, max: 300 };
const TRANSCRIPTION_TIMEOUT_ERROR = "transcriptionTimeoutSec: use whole seconds from 5 to 300.";

export const TRANSCRIPTION_LANGUAGES = ["auto", "es", "en"];
export const VISION_FALLBACKS = [
    ["own", "Use the bot's own model"],
    ["none", "Say it failed"],
];

export const SECONDS_FIELDS = {
    visionTimeoutSec: { bounds: VISION_TIMEOUT, errorText: VISION_TIMEOUT_ERROR },
    transcriptionTimeoutSec: {
        bounds: TRANSCRIPTION_TIMEOUT,
        errorText: TRANSCRIPTION_TIMEOUT_ERROR,
    },
};

export function TimeoutRow({ form, field, title, label = title, about }) {
    const { bounds } = SECONDS_FIELDS[field];

    return html`<div class="settings-rows">
        <${Row} title=${title} about=${about} />
        <input
            type="text"
            inputmode="numeric"
            pattern="[0-9]*"
            placeholder=${String(bounds.default)}
            aria-label=${label}
            aria-invalid=${form.errors[field] ? "true" : undefined}
            disabled=${form.saving}
            data-setting=${field}
            value=${form.value(field)}
            onInput=${(event) => form.set(field, event.currentTarget.value)}
        />
        <${FieldError} form=${form} name=${field} />
    </div>`;
}

/** One thing on or off in a page's draft: it waits for the page's Save. */
export function SwitchRow({ form, field, title, about }) {
    return html`<div class="settings-row">
        <div data-setting=${field}>
            <${SwitchLine}
                label=${title}
                on=${form.value(field)}
                disabled=${form.saving}
                onChange=${(next) => form.set(field, next)}
            />
        </div>
        <div class="settings-row-description">${about}</div>
        <${FieldError} form=${form} name=${field} />
    </div>`;
}
