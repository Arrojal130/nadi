import { useEffect, useRef, useState } from "preact/hooks";
import { SubSheet } from "../../shell/controls.js";
import { html, Icon } from "../../shell/ui.js";
import { api, notify } from "../../sessions/stream/store.js";
import { BotSheetFooter } from "./bot-sheet-shell.js";

function AgentFileRow({ triggerRef, open, blocked }) {
    return html`<div class="field">
        <div class="sheet-list">
            <button
                type="button"
                class="list-item bot-instructions-row"
                ref=${triggerRef}
                onClick=${open}
            >
                <span>Agent file</span>
                <${Icon} name="chevron" size=${14} />
            </button>
        </div>
        ${blocked && html`<div class="error small" role="alert">Save or discard bot edits first.</div>`}
    </div>`;
}

function InstructionsSummary({ triggerRef, open, preview, meta }) {
    return html`<div class="field" data-part="bot-instructions-row">
        <div class="label">Instructions</div>
        <div class="sheet-list">
            <button
                type="button"
                class="list-item bot-instructions-row"
                ref=${triggerRef}
                onClick=${open}
            >
                <span class="bot-instructions-summary">
                    <span class="bot-instructions-preview">${preview}</span>
                    <span class="bot-instructions-meta mono">${meta}</span>
                </span>
                <span class="bot-instructions-open">
                    <span>Open</span>
                    <${Icon} name="chevron" size=${14} />
                </span>
            </button>
        </div>
    </div>`;
}

function NewBotInstructions({ triggerRef, open, text, edit }) {
    return html`<div class="field">
        <div class="bot-instructions-label-row">
            <span class="label">Instructions</span>
            <button type="button" class="button small" ref=${triggerRef} onClick=${open}>
                <${Icon} name="expand" size=${13} />
                <span>Expand</span>
            </button>
        </div>
        <textarea
            rows="3"
            aria-label="Instructions"
            value=${text}
            placeholder="e.g. Cite every source."
            onInput=${(event) => edit(event.currentTarget.value)}
        ></textarea>
    </div>`;
}

export function BotTextFields({ existing, instructions, agentFile }) {
    if (!existing) {
        return html`<${NewBotInstructions} ...${instructions} />`;
    }

    return html`
        <${InstructionsSummary} ...${instructions} />
        ${agentFile.owner && agentFile.file !== undefined && html`<${AgentFileRow} ...${agentFile} />`}
    `;
}

function editorText(source) {
    return source.replace(/\r\n?/g, "\n");
}

function fileText(draft, source) {
    // Textareas fold CRLF to LF. Preserve the normal CRLF convention when saving that file.
    const crlf = source.includes("\r\n") && !/[\r\n]/.test(source.replaceAll("\r\n", ""));

    return crlf ? draft.replaceAll("\n", "\r\n") : draft;
}

function AgentFileForm({ state, busy, onEdit }) {
    return html`
        ${state.notices.map((notice) => html`<div class="warn small" role="status">${notice}</div>`)}
        <textarea
            class="bot-instructions-editor"
            aria-label="Agent file source"
            value=${state.draft}
            spellcheck="false"
            autocapitalize="off"
            autocomplete="off"
            readonly=${busy}
            onInput=${(event) => onEdit(event.currentTarget.value)}
        ></textarea>
    `;
}

function useAgentFileDraft(endpoint) {
    const [state, setState] = useState(null);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [failure, setFailure] = useState(null);
    const [conflict, setConflict] = useState(null);
    const request = useRef(null);
    const dirty = state !== null && state.draft !== editorText(state.source);

    const load = async () => {
        const controller = new AbortController();

        request.current = controller;
        setLoading(true);
        setFailure(null);

        try {
            const loaded = await api(endpoint, undefined, { signal: controller.signal });

            setState({ ...loaded, draft: editorText(loaded.source) });
            setConflict(null);
        } catch (error) {
            if (!controller.signal.aborted) {
                setFailure(error.message);
            }
        } finally {
            if (!controller.signal.aborted) {
                setLoading(false);
            }
        }
    };

    useEffect(() => {
        void load();

        return () => request.current?.abort();
    }, [endpoint]);

    const save = async (refresh) => {
        setSaving(true);
        setFailure(null);
        const source = fileText(state.draft, state.source);

        try {
            let saved;

            try {
                saved = await api(endpoint, new Blob([source], { type: "text/markdown" }), {
                    method: "PUT",
                    headers: { "If-Match": `"${state.revision}"` },
                });
            } catch (error) {
                if (error.status === 409) {
                    setConflict({ message: error.message });
                } else {
                    setFailure(error.message);
                }

                return false;
            }

            setState({ ...state, source, ...saved });
            notify("info", "Agent file saved.");

            try {
                await refresh();
            } catch {
                setFailure("The file was saved, but bot settings could not refresh.");

                return false;
            }

            return saved.notices.length === 0;
        } finally {
            setSaving(false);
        }
    };

    const edit = (draft) => setState({ ...state, draft });

    return { state, loading, saving, failure, conflict, dirty, load, save, edit };
}

export function AgentFileSheet({ id, returnFocusTo, onClose, onSaved }) {
    const { state, loading, saving, failure, conflict, dirty, load, save, edit } =
        useAgentFileDraft(`bots/${id}/agent-file`);
    const busy = loading || saving;
    const canSave = !busy && conflict === null && dirty;

    const close = () => {
        if (saving || (dirty && !window.confirm("Discard unsaved agent file edits?"))) {
            return false;
        }

        onClose();
    };

    const submit = async () => {
        if (canSave && (await save(onSaved))) {
            onClose();
        }
    };

    const footer = html`<${BotSheetFooter}
        conflict=${conflict}
        onReload=${load}
        blockedMessage=${failure}
        busy=${busy}
        onClose=${close}
        saveDisabled=${!canSave}
        onSave=${submit}
        saveLabel=${saving ? "Saving…" : "Save"}
    />`;

    return html`<${SubSheet}
        title="Agent file"
        wide=${true}
        sheetClass="bot-instructions-subsheet"
        toolbar=${
            state &&
            html`<div class="bot-instructions-bar">
                <span class="file-path mono muted small">${state.path}</span>
            </div>`
        }
        footer=${footer}
        returnFocusTo=${returnFocusTo}
        onClose=${close}
    >
        <div class="muted small">This file is shared with other harnesses that read it.</div>
        ${state && html`<${AgentFileForm} state=${state} busy=${busy} onEdit=${edit} />`}
        ${!state && busy && html`<div class="muted small" role="status">Loading agent file…</div>`}
        ${
            !state &&
            failure &&
            !busy &&
            html`<div>
                <button type="button" class="button" onClick=${load}>Retry</button>
            </div>`
        }
    <//>`;
}
