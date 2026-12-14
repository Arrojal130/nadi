import { useState } from "preact/hooks";
import { api } from "../sessions/stream/store.js";
import { html } from "../shell/ui.js";

const lanes = [
    ["apt", "Debian apt", "jq or jq=1.6-2.1"],
    ["npm", "Public npm (no install scripts)", "cowsay or @scope/name@1.2.3"],
    ["python", "PyPI wheels (include dependencies)", "httpie or httpie==3.2.4"],
];

function AppliedPackages({ packages }) {
    if (!packages) {
        return html`<p>No active image is available yet. Start Computer before rebuilding.</p>`;
    }

    return html`<div style="overflow-wrap: anywhere">
        <p><strong>Applied to the active image</strong></p>
        ${lanes.map(([kind, label]) => html`<p key=${kind}>${label}: ${packages.applied[kind].join(", ") || "None"}</p>`)}
        <p>Current image: <code>${packages.imageId}</code></p>
        ${packages.previousGood && html`<p>Previous-good image: <code>${packages.previousGood}</code></p>`}
    </div>`;
}

function ToolList({ title, tools }) {
    return html`<details>
        <summary>${title} (${tools.length})</summary>
        ${tools.map(
            (tool) => html`<p key=${`${tool.manager}:${tool.name}:${tool.version}`}>
            <strong>${tool.name}</strong> · ${tool.version ?? "Version unavailable"} · ${tool.manager}
            ${tool.incomplete && html`<br />Incomplete install. Remove and reinstall this tool.`}
            ${(tool.commands ?? []).map(
                ({ path, shadowedBy }) => html`<span key=${path}>
                <br /><code>${path}</code>${shadowedBy && html`<br />Default: <code>${shadowedBy}</code>`}
            </span>`,
            )}
        </p>`,
        )}
    </details>`;
}

const brewStatus = {
    available: "Brew is not set up; the first managed install can set it up.",
    ready: "Managed Brew is ready (core bottles without runtime dependencies).",
    "brew-unavailable": "Managed Brew is unavailable on this image or platform.",
    "brew-existing":
        "Existing Brew is unchanged; use its existing installation or inspect the prefix before repair.",
    "seed-interrupted":
        "Brew setup was interrupted. Inspect its staging directory before retrying.",
};

function mib(bytes) {
    return bytes === null ? "Unknown" : `${Math.floor(bytes / 1048576)} MiB`;
}

function spaceStatus({ used, free, limit, floor }) {
    if (used === null || free === null) {
        return "New installs paused: disk space could not be verified.";
    }

    if (used >= limit || free < floor) {
        return "New installs paused: free space or remove an installed tool, then refresh.";
    }

    return "Disk space allows new installs.";
}

function ToolsReadback({ readback }) {
    if (readback?.state !== "ready") {
        const text =
            readback?.state === "stopped"
                ? "Computer is stopped. Refresh did not start it."
                : "Inventory is unavailable. Start Computer normally and refresh with a supported image.";

        return html`<p role="status">${text}</p>`;
    }

    const { base, image, tools, disk, results, brew, truncated } = readback;

    return html`<div style="overflow-wrap: anywhere">
        <p role="status">${mib(disk.used)} managed; ${mib(disk.free)} free.<br />
            ${spaceStatus(disk)} The 2 GiB limit and 5 GiB free-space floor are not a quota.</p>
        <p>${brewStatus[brew]}</p>
        <${ToolList} title="Base tools" tools=${base} />
        <${ToolList} title="Owner-image packages" tools=${image} />
        <${ToolList} title="Shared tools" tools=${tools} />
        ${truncated && html`<p>Shared inventory was truncated.</p>`}
        <details>
            <summary>Recent managed results (${results.length})</summary>
            ${[...results].reverse().map(
                ([time, action, manager, name, result, before, after]) => html`<p>
                ${new Date(time * 1000).toLocaleString()} · ${action} ${manager} <strong>${name}</strong>:
                ${result} (${mib(before)} → ${mib(after)})
            </p>`,
            )}
        </details>
    </div>`;
}

export function InstalledTools({ checking }) {
    const [readback, setReadback] = useState(null);
    const [reading, setReading] = useState(false);

    async function refresh() {
        setReading(true);

        try {
            setReadback(await api("computer/installed-tools"));
        } catch {
            setReadback({ state: "unavailable" });
        } finally {
            setReading(false);
        }
    }

    return html`<section class="settings-row" aria-label="Installed tools">
        <div class="settings-row-head" style="flex-wrap: wrap">
            <span class="settings-row-title">Installed tools</span>
            <button class="button small" disabled=${reading || checking} onClick=${refresh}>Refresh installed tools</button>
        </div>
        <div class="settings-row-description" aria-busy=${reading}>
            <p>Reads the running Computer without starting it. Project installs and raw shell activity aren’t audited.</p>
            ${readback && html`<${ToolsReadback} readback=${readback} />`}
        </div>
    </section>`;
}

function fields(saved) {
    return Object.fromEntries(lanes.map(([kind]) => [kind, saved[kind].join("\n")]));
}

export function ComputerPackages({ saved, packages, working, save, rebuild }) {
    const [edit, setEdit] = useState(null);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");

    if (!saved) {
        return null;
    }

    const current = edit?.fields ?? fields(saved);
    const disabled = saving || working;

    async function saveDraft() {
        setSaving(true);
        setError("");

        try {
            const lists = Object.fromEntries(
                lanes.map(([kind]) => [
                    kind,
                    current[kind]
                        .split(/\r?\n/)
                        .map((spec) => spec.trim())
                        .filter(Boolean),
                ]),
            );
            const next = await api(
                "computer/packages",
                { revision: edit.revision, ...lists },
                { method: "PUT" },
            );

            save(next);
            setEdit(null);
        } catch (failure) {
            setError(failure.message);
        } finally {
            setSaving(false);
        }
    }

    return html`<section class="settings-row" aria-label="Image packages">
        <div class="settings-row-head"><span class="settings-row-title">Image packages</span></div>
        <div class="settings-row-description">
            <${AppliedPackages} packages=${packages} />
            <p>Saving only updates the draft. Rebuild applies it when idle and keeps active folders unchanged. Recreate does not apply this draft.</p>
            <p>One package per line, 24 total. Homebrew stays in its separate persistent volume.</p>
        </div>
        ${lanes.map(
            ([kind, label, example]) => html`<label class="field" key=${kind}>
            ${label}
            <textarea
                rows="2"
                maxlength="3000"
                spellcheck="false"
                autocapitalize="off"
                disabled=${disabled}
                placeholder=${example}
                value=${current[kind]}
                onInput=${(event) => {
                    const value = event.currentTarget.value;

                    setEdit((previous) => ({
                        revision: previous?.revision ?? saved.revision,
                        fields: { ...(previous?.fields ?? current), [kind]: value },
                    }));
                }}
            ></textarea>
        </label>`,
        )}
        <div class="settings-row-head" style="flex-wrap: wrap">
            <button class="button small" disabled=${disabled || !edit} onClick=${saveDraft}>Save package list</button>
            <button class="button small" disabled=${disabled || !!edit || !packages} onClick=${() => rebuild(saved.revision)}>Rebuild with saved list</button>
            ${
                edit &&
                html`<button class="button small" disabled=${disabled} onClick=${() => {
                    setEdit(null);
                    setError("");
                }}>Reload saved</button>`
            }
        </div>
        <div class="settings-row-description" role="status">
            ${error && html`<p>${error}</p>`}
            <p>Same-input rebuilds can reuse cached packages. Builds need 5 GiB free on each Docker store. A local containerd store requires a one-time host setting.</p>
        </div>
    </section>`;
}
