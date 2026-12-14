import { CONCURRENCY_OPTIONS, parseRepoRoots } from "./model.js";

export function ConcurrencyPicker({ html, value, disabled, label, onChange }) {
    return html`<div class="segmented ev-conc" role="group" aria-label=${label}>
        ${CONCURRENCY_OPTIONS.map(
            (n) =>
                html`<button
                    key=${n}
                    type="button"
                    class=${value === n ? "on" : ""}
                    aria-pressed=${value === n}
                    disabled=${disabled}
                    onClick=${() => onChange(n)}
                >
                    ${n}
                </button>`,
        )}
    </div>`;
}

function SettingsFields({ html, draft, busy, onPatch }) {
    return html`<div class="ev-settings-fields">
        <div class="ev-setting-row">
            <div class="ev-row-main">
                <span class="label">Default concurrency</span>
                <span class="muted small">Parallel trial containers (1–4)</span>
            </div>
            <${ConcurrencyPicker}
                html=${html}
                value=${draft.concurrency}
                disabled=${busy}
                label="Default concurrency"
                onChange=${(concurrency) => onPatch({ concurrency })}
            />
        </div>
        <label class="field">
            <span class="label">Evals root directory</span>
            <input
                value=${draft.evalsRoot}
                placeholder="~/nadi-evals"
                autocapitalize="off"
                spellcheck="false"
                disabled=${busy}
                onInput=${(e) => onPatch({ evalsRoot: e.currentTarget.value })}
            />
        </label>
        <label class="field">
            <span class="label">Allowed repository roots (one per line)</span>
            <textarea
                class="ev-textarea-sm"
                rows="3"
                data-no-swipe=""
                spellcheck="false"
                value=${draft.repoRootsText}
                disabled=${busy}
                onInput=${(e) => onPatch({ repoRootsText: e.currentTarget.value })}
            />
        </label>
    </div>`;
}

function SettingsFooter({ html, saved, dirty, busy, onReset, onSave }) {
    return html`<div class="sheet-actions ev-settings-footer">
        <span class="muted small">${saved ? "Saved" : dirty ? "Unsaved changes" : ""}</span>
        <div class="ev-inline">
            <button type="button" class="button" disabled=${busy || !dirty} onClick=${onReset}>
                Discard
            </button>
            <button
                type="button"
                class="button primary"
                disabled=${busy || !dirty}
                onClick=${onSave}
            >
                Save
            </button>
        </div>
    </div>`;
}

export function SettingsSheet({ nadi, settingsState, busy, onClose, onSave }) {
    const { html, useState, useEffect, SubSheet } = nadi;
    const s = settingsState.data;
    const rootsKey = s.repoRoots.join("\n");
    const init = () => ({
        evalsRoot: s.evalsRoot,
        repoRootsText: rootsKey,
        concurrency: s.concurrency,
    });
    const [draft, setDraft] = useState(init);

    useEffect(() => setDraft(init), [s.evalsRoot, s.concurrency, rootsKey]);

    if (!settingsState.open) {
        return null;
    }

    const dirty =
        draft.evalsRoot.trim() !== s.evalsRoot ||
        draft.concurrency !== s.concurrency ||
        parseRepoRoots(draft.repoRootsText).join("\n") !== rootsKey;
    const save = () =>
        onSave({
            evalsRoot: draft.evalsRoot.trim(),
            repoRoots: parseRepoRoots(draft.repoRootsText),
            concurrency: draft.concurrency,
        });
    const footer = settingsState.supported
        ? html`<${SettingsFooter}
              html=${html}
              saved=${settingsState.saved}
              dirty=${dirty}
              busy=${busy}
              onReset=${() => setDraft(init())}
              onSave=${save}
          />`
        : null;
    const body = html`
        ${settingsState.error && html`<div class="error-box" role="alert">${settingsState.error}</div>`}
        ${
            settingsState.supported &&
            html`<${SettingsFields}
                html=${html}
                draft=${draft}
                busy=${busy}
                onPatch=${(p) => setDraft((c) => ({ ...c, ...p }))}
            />`
        }
        ${
            !settingsState.supported &&
            !settingsState.error &&
            html`<p class="muted small">Settings are unavailable on this server version.</p>`
        }
    `;

    return SubSheet
        ? html`<${SubSheet}
              title="Eval Lab settings"
              subtitle="Host workspace roots and Docker concurrency"
              footer=${footer}
              onClose=${onClose}
          >
              ${body}
          <//>`
        : html`<section class="ev-settings-inline" aria-label="Eval Lab settings">
              <div class="ev-setting-row">
                  <strong>Eval Lab settings</strong>
                  <button type="button" class="button small" onClick=${onClose}>Close</button>
              </div>
              ${body}${footer}
          </section>`;
}
