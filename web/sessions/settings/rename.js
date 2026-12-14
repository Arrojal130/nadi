// Clean session rename sheet: plain-text title body, automatic monochrome SVG kind pill, and 1-tap Status/Effort chips.
import { useState } from "preact/hooks";
import { actions, closeSheet } from "../stream/store.js";
import { resolveSessionNaming, sessionKind } from "../list/session-kind.js";
import { composing, html, Icon, Sheet } from "../../shell/ui.js";

const STATUS_OPTIONS = [
    ["open", "Open"],
    ["close", "Done"],
    ["later", "Later"],
    ["waiting", "Waiting"],
    ["drop", "Drop"],
];

const EFFORT_OPTIONS = [
    [null, "None"],
    ["small", "Small"],
    ["medium", "Medium"],
    ["large", "Large"],
];

export function RenameSheet({ targetId, session }) {
    const initial = resolveSessionNaming(session);
    const kind = sessionKind(session);
    const [body, setBody] = useState(initial.body);
    const [status, setStatus] = useState(initial.status);
    const [effort, setEffort] = useState(initial.effort);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const effortChanged = effort !== initial.effort;
    const useStructured = status !== initial.status || effortChanged || initial.hasStructured;

    const save = async (event) => {
        event?.preventDefault();
        const trimmed = body.trim();

        if (!trimmed || saving) {
            return;
        }

        setSaving(true);
        setError("");

        try {
            const payload = { title: trimmed };

            if (useStructured) {
                const naming = { status };

                if (effortChanged || effort !== null) {
                    naming.effort = effort;
                }

                payload.naming = naming;
            }

            await actions.updateSession(targetId, payload);
            closeSheet();
        } catch (err) {
            setError(err?.message ?? "Could not rename session.");
            setSaving(false);
        }
    };

    const form = html`<form onSubmit=${save}>
        <fieldset class="rename-sheet-form" disabled=${saving}>
            <div class="rename-kind-row" aria-label="Session kind">
                <span class="rename-kind-pill">
                    <${Icon} name=${kind.icon} size=${14} stroke=${1.8} />
                    <span>${kind.label}</span>
                </span>
                <span class="muted small">Icon follows session type automatically</span>
            </div>
            <label class="field">
                <span class="label">Session title</span>
                <input
                    class="input"
                    type="text"
                    value=${body}
                    maxLength=${120}
                    autoFocus=${true}
                    placeholder="Concise session title"
                    onInput=${(event) => setBody(event.currentTarget.value)}
                    onKeyDown=${(event) => {
                        if (event.key === "Enter" && !composing(event)) {
                            event.preventDefault();
                            void save();
                        }
                    }}
                />
            </label>
            <div class="field">
                <span class="label">Status</span>
                <div class="rename-chips" role="group" aria-label="Session status">
                    ${STATUS_OPTIONS.map(
                        ([key, label]) => html`<button
                            key=${key}
                            type="button"
                            class=${`rename-chip ${status === key ? "on" : ""}`}
                            aria-pressed=${status === key ? "true" : "false"}
                            onClick=${() => setStatus(key)}
                        >
                            ${label}
                        </button>`,
                    )}
                </div>
            </div>
            <div class="field">
                <span class="label">Effort</span>
                <div class="rename-chips" role="group" aria-label="Session effort">
                    ${EFFORT_OPTIONS.map(
                        ([key, label]) => html`<button
                            key=${String(key)}
                            type="button"
                            class=${`rename-chip ${effort === key ? "on" : ""}`}
                            aria-pressed=${effort === key ? "true" : "false"}
                            onClick=${() => setEffort(key)}
                        >
                            ${label}
                        </button>`,
                    )}
                </div>
            </div>
            ${error && html`<p class="error" role="alert">${error}</p>`}
            <div class="sheet-actions">
                <button type="button" class="button" disabled=${saving} onClick=${closeSheet}>
                    Cancel
                </button>
                <button
                    type="submit"
                    class="button primary"
                    disabled=${saving || !body.trim()}
                >
                    ${saving ? "Saving…" : "Save"}
                </button>
            </div>
        </fieldset>
    </form>`;

    return html`<${Sheet} title="Rename" onClose=${closeSheet}>
        ${form}
    <//>`;
}
