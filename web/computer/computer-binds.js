import { useState } from "preact/hooks";
import { api } from "../sessions/stream/store.js";
import { html } from "../shell/ui.js";

function BindRow({ row, index, relabel, disabled, change, remove }) {
    return html`<div class="settings-row">
        <div class="settings-row-head">
            <span class="settings-row-title">Folder ${index + 1}</span>
            <button class="button small" disabled=${disabled} onClick=${remove}>Remove</button>
        </div>
        <label class="field">
            Host folder
            <input
                value=${row.source}
                disabled=${disabled}
                placeholder="/home/me/exchange"
                onInput=${(event) => change({ source: event.currentTarget.value })}
            />
        </label>
        <label class="field">
            Path in the computer (under /opt, /mnt or /srv)
            <input
                value=${row.target}
                disabled=${disabled}
                placeholder="/mnt/exchange"
                onInput=${(event) => change({ target: event.currentTarget.value })}
            />
        </label>
        <label class="field">
            Access
            <select
                value=${row.mode}
                disabled=${disabled}
                onChange=${(event) => change({ mode: event.currentTarget.value })}
            >
                <option value="ro">Read-only</option>
                <option value="rw">Read-write</option>
            </select>
        </label>
        ${
            relabel &&
            html`<p class="settings-row-description">
            Nadi relabels this folder for containers (SELinux); <code>restorecon -R &lt;folder&gt;</code> undoes it.
        </p>`
        }
    </div>`;
}

function ActiveFolders({ rows }) {
    return html`<div class="settings-row-description">
        <p><strong>Active folders</strong></p>
        ${
            rows.length === 0
                ? html`<p>None.</p>`
                : rows.map(
                      ({ source, target, mode }) => html`
            <p key=${target} style="overflow-wrap: anywhere">
                ${source} → ${target} (${mode === "ro" ? "read-only" : "read-write"})
            </p>
        `,
                  )
        }
    </div>`;
}

function FolderScanLimit({ value, disabled, onChange }) {
    if (value === undefined) {
        return null;
    }

    return html`<label class="field">
        Folder scan limit (entries per host folder)
        <input
            type="number"
            min="1"
            step="1"
            value=${value}
            disabled=${disabled}
            onInput=${(event) => onChange(event.currentTarget.value)}
        />
    </label>`;
}

function FolderForm({ folders, current, disabled, draft, error, edit, save, reload }) {
    const { binds, scanLimit } = current;
    const editRows = (binds) => edit({ binds });
    const editLimit = (scanLimit) => edit({ scanLimit });

    return html`
    <p class="settings-row-description">${
        folders.pending
            ? "Pending — saved, not applied. Recreate the computer to apply these folders."
            : "Save your choices, then Recreate the computer to apply them."
    }</p>
    <${FolderScanLimit}
        value=${scanLimit}
        disabled=${disabled}
        onChange=${(scanLimit) => editLimit(scanLimit)}
    />
    ${binds.map(
        (row, index) => html`<${BindRow}
        row=${row}
        index=${index}
        relabel=${folders.relabel}
        disabled=${disabled}
        change=${(part) => editRows(binds.map((each, at) => (at === index ? { ...each, ...part } : each)))}
        remove=${() => editRows(binds.filter((_, at) => at !== index))}
    />`,
    )}
    <div class="settings-row-head">
        <button
            class="button small"
            disabled=${disabled || binds.length >= 16}
            onClick=${() => editRows([...binds, { source: "", target: "", mode: "ro" }])}
        >Add folder</button>
        <button class="button small" disabled=${disabled || !draft} onClick=${save}>Save folders</button>
        ${
            draft &&
            html`<button class="button small" disabled=${disabled} onClick=${reload}>Reload saved</button>`
        }
    </div>
    <p class="settings-row-description" role="status">${error}</p>
    `;
}

export function ComputerFolders({ folders, working, onSave }) {
    const [draft, setDraft] = useState(null);
    const [sending, setSending] = useState(false);
    const [error, setError] = useState("");
    const current = draft ?? folders;
    const disabled = Boolean(sending || working);

    const edit = (change) => {
        const { revision, binds, scanLimit } = current;

        setDraft({ revision, binds, scanLimit, ...change });
    };

    async function save() {
        const { revision, binds, scanLimit } = current;
        const confirmedWritable = [];

        for (const { source, mode } of binds) {
            if (mode === "rw") {
                if (!window.confirm(`Every computer bot can change files in ${source}.`)) {
                    return;
                }

                confirmedWritable.push(source);
            }
        }

        setSending(true);
        setError("");

        try {
            const saved = await api(
                "computer/binds",
                {
                    revision,
                    binds,
                    confirmedWritable,
                    scanLimit: scanLimit === undefined ? undefined : Number(scanLimit),
                },
                { method: "PUT" },
            );

            onSave(saved);
            setDraft(null);
        } catch (failure) {
            setError(failure.message);
        } finally {
            setSending(false);
        }
    }

    if (!folders) {
        return null;
    }

    return html`<section class="settings-row" aria-label="Host folders">
        <div class="settings-row-head"><span class="settings-row-title">Host folders</span></div>
        <${ActiveFolders} rows=${folders.active} />
        ${
            !folders.available
                ? html`<p>Folder binds are unavailable for this Docker engine</p>`
                : html`<${FolderForm}
                    folders=${folders}
                    current=${current}
                    disabled=${disabled}
                    draft=${draft}
                    error=${error}
                    edit=${edit}
                    save=${save}
                    reload=${() => {
                        setDraft(null);
                        setError("");
                    }}
                />`
        }
    </section>`;
}
