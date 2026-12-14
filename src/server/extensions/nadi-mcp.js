export const nadiApi = 1;

const EMPTY = { name: "", url: "", enabled: true, timeout: 60 };
const EXPOSURES = ["codemode", "direct", "deferred", "hidden"];
const STATUS = {
    blocked: "Blocked by the endpoint policy.",
    "auth-required": "The server requires authentication.",
    "session-expired": "The session expired. Connect again to open a new session.",
    timeout: "Discovery timed out.",
    failed: "Discovery failed. Check the endpoint and try again.",
};

function status(server) {
    if (!server.enabled) {
        return "Disabled";
    }

    const result = server.discovery;

    if (!result) {
        return "Not yet discovered";
    }

    if (result.state === "discovered") {
        const retained = server.tools?.length;
        const count = result.toolCount ?? retained;

        if (count === undefined) {
            return "Discovered";
        }

        const unit = count === 1 ? "tool" : "tools";

        if (retained !== undefined && retained !== count) {
            return `Retained ${retained} of ${count} advertised ${unit}`;
        }

        return `Discovered ${count} ${unit}`;
    }

    return STATUS[result.state];
}

function ServerRow({ html, row, locked, edit, connect }) {
    const summary = row.summary || row.description;

    return html`<div class="settings-row mcp-server-row">
        <div class="settings-row-head">
            <strong class="settings-row-title">${row.name}</strong>
            ${row.requireApproval && html`<small class="chip">Ask before each call</small>`}
        </div>
        <div class="settings-row-description mcp-wrap">${row.url}</div>
        ${summary && html`<div class="settings-row-description mcp-wrap">${summary}</div>`}
        <div class="mcp-server-meta">
            <span class="muted small"
                >Default exposure: <code>${row.exposure ?? "codemode"}</code></span
            >
            <span class="muted small" role="status">
                ${status(row)}${
                    row.discovery && html` · ${new Date(row.discovery.checkedAt).toLocaleString()}`
                }
            </span>
        </div>
        <div class="sheet-actions">
            <button class="button small" disabled=${locked} onClick=${edit}>Edit</button>
            <button
                class="button small primary"
                disabled=${locked || !row.enabled}
                onClick=${connect}
            >
                Connect
            </button>
        </div>
    </div>`;
}

function ExposureSelect({ html, label, value, change, defaultOption }) {
    return html`<label class="field">
        <span class="label mcp-wrap">${label}</span>
        <select
            aria-label=${label}
            value=${value}
            onChange=${(event) => change(event.currentTarget.value)}
        >
            ${defaultOption && html`<option value="">${defaultOption}</option>`}
            ${EXPOSURES.map((mode) => html`<option key=${mode} value=${mode}>${mode}</option>`)}
        </select>
    </label>`;
}

function AddExposurePattern({ html, useState, change }) {
    const [pattern, setPattern] = useState("");
    const [mode, setMode] = useState("");
    const name = pattern.trim();
    const valid = /^[A-Za-z0-9_.*-]{1,128}$/.test(name) && mode !== "";

    const add = () => {
        if (!valid) {
            return;
        }

        change(name, mode);
        setPattern("");
        setMode("");
    };

    return html`<div class="mcp-pattern-row">
        <label class="field">
            <span class="label">Tool name or pattern</span>
            <input
                value=${pattern}
                maxlength="128"
                placeholder="e.g. ga4-*"
                autocapitalize="off"
                spellcheck="false"
                onInput=${(event) => setPattern(event.currentTarget.value)}
                onKeyDown=${(event) => {
                    if (event.key === "Enter") {
                        event.preventDefault();
                        add();
                    }
                }}
            />
        </label>
        <${ExposureSelect}
            html=${html}
            label="Pattern exposure"
            value=${mode}
            change=${setMode}
            defaultOption="Choose exposure"
        />
        <button class="button small" type="button" disabled=${!valid} onClick=${add}>
            Add override
        </button>
    </div>`;
}

function ToolExposureEditor({ html, useState, draft, change }) {
    const overrides = draft.toolExposure ?? {};
    const names = new Set(draft.tools?.map(({ name }) => name));

    for (const name of Object.keys(overrides)) {
        names.add(name);
    }

    const setOverride = (name, mode) => {
        const next = { ...overrides, [name]: mode };

        if (mode === "") {
            delete next[name];
        }

        change("toolExposure", next);
    };

    return html`<details class="mcp-details">
        <summary>Tool exposure overrides</summary>
        <p class="muted small">Exact names win over patterns. The first matching pattern wins.</p>
        <div class="mcp-overrides">
            ${[...names].map(
                (name) =>
                    html`<${ExposureSelect}
                        key=${name}
                        html=${html}
                        label=${`${name} exposure`}
                        value=${Object.hasOwn(overrides, name) ? overrides[name] : ""}
                        change=${(mode) => setOverride(name, mode)}
                        defaultOption="Default"
                    />`,
            )}
        </div>
        <${AddExposurePattern} html=${html} useState=${useState} change=${setOverride} />
    </details>`;
}

function ServerPolicyFields({ html, draft, change }) {
    return html`
        <label class="field">
            <span class="label">Description</span>
            <input
                maxlength="250"
                value=${draft.description ?? ""}
                onInput=${(event) => change("description", event.currentTarget.value)}
            />
        </label>
        <${ExposureSelect}
            html=${html}
            label="Default exposure"
            value=${draft.exposure ?? "codemode"}
            change=${(mode) => change("exposure", mode)}
        />
        <label class="bot-check">
            <input
                type="checkbox"
                checked=${draft.requireApproval ?? false}
                onChange=${(event) => change("requireApproval", event.currentTarget.checked)}
            />
            <span>Ask before each call</span>
        </label>
    `;
}

function ServerEditor({ html, useState, draft, busy, change, cancel, save, remove }) {
    const editing = draft.generation !== undefined;

    const submit = (event) => {
        event.preventDefault();
        save();
    };

    return html`<form class="mcp-editor" aria-label="MCP server settings" onSubmit=${submit}>
        <fieldset class="mcp-fieldset" disabled=${busy}>
            <label class="field">
                <span class="label">Server name</span>
                <input
                    required
                    maxlength="48"
                    value=${draft.name}
                    readonly=${editing}
                    onInput=${(event) => change("name", event.currentTarget.value)}
                />
            </label>
            <label class="field">
                <span class="label">Endpoint URL</span>
                <input
                    type="url"
                    required
                    maxlength="2048"
                    value=${draft.url}
                    onInput=${(event) => change("url", event.currentTarget.value)}
                />
            </label>
            <label class="bot-check">
                <input
                    type="checkbox"
                    checked=${draft.enabled}
                    onChange=${(event) => change("enabled", event.currentTarget.checked)}
                />
                <span>Enabled</span>
            </label>
            <label class="field">
                <span class="label">Timeout (seconds)</span>
                <input
                    type="number"
                    required
                    min="1"
                    max="60"
                    step="1"
                    value=${draft.timeout}
                    onInput=${(event) => change("timeout", event.currentTarget.valueAsNumber)}
                />
            </label>
            <${ServerPolicyFields} html=${html} draft=${draft} change=${change} />
            <${ToolExposureEditor}
                html=${html}
                useState=${useState}
                draft=${draft}
                change=${change}
            />
            <div class="sheet-actions">
                <button class="button primary" type="submit">Save</button>
                <button class="button" type="button" onClick=${cancel}>Cancel</button>
                ${
                    editing &&
                    html`<button class="button" type="button" onClick=${remove}>
                        Remove server
                    </button>`
                }
            </div>
        </fieldset>
    </form>`;
}

function serverKey(row) {
    return { name: row.name, generation: row.generation };
}

function serverRequest(draft) {
    const {
        name,
        url,
        enabled,
        timeout,
        generation,
        description,
        exposure,
        requireApproval,
        toolExposure,
        toolAccess,
        subgroups,
    } = draft;

    return {
        name,
        url,
        enabled,
        timeout,
        generation,
        description,
        exposure,
        requireApproval: requireApproval ?? false,
        ...(toolExposure && Object.keys(toolExposure).length > 0 ? { toolExposure } : {}),
        ...(toolAccess && Object.keys(toolAccess).length > 0 ? { toolAccess } : {}),
        ...(subgroups && Object.keys(subgroups).length > 0 ? { subgroups } : {}),
    };
}

function usesCodemode(row) {
    return (
        row.enabled &&
        ((row.exposure ?? "codemode") === "codemode" ||
            Object.values(row.toolExposure ?? {}).includes("codemode"))
    );
}

function ServerList({ html, listing, locked, edit, connect }) {
    const { servers, codemodeOff } = listing;

    return html`
        ${
            codemodeOff &&
            servers.some(usesCodemode) &&
            html`<p role="status">
                Codemode extension is off. Tools exposed through Codemode are hidden.
            </p>`
        }
        ${servers.map(
            (row) =>
                html`<${ServerRow}
                    key=${row.name}
                    html=${html}
                    row=${row}
                    locked=${locked}
                    edit=${() => edit(row)}
                    connect=${() => connect(row)}
                />`,
        )}
    `;
}

function McpSettings({ nadi }) {
    const { html, useEffect, useState } = nadi;
    const [listing, setListing] = useState({ servers: [] });
    const [draft, setDraft] = useState(null);
    const [busy, setBusy] = useState("Loading…");
    const [error, setError] = useState("");
    const load = async () => setListing(await nadi.api("servers"));

    async function run(label, action) {
        setBusy(label);
        setError("");

        try {
            await action();
        } catch (failure) {
            setError(failure.message ?? "The request could not be completed.");
        } finally {
            setBusy("");
        }
    }

    const reload = () => void run("Loading…", load);

    useEffect(reload, []);

    const change = (field, value) => setDraft((current) => ({ ...current, [field]: value }));
    const act = (action, body, label) =>
        void run(label, async () => {
            await nadi.api(action, body);
            setDraft(null);
            await load();
        });
    const locked = busy !== "";

    return html`<div class="settings-rows">
        <p>Servers default to codemode exposure. Bots can use only explicitly granted MCP tools.</p>
        <p>Save an endpoint, then Connect to discover its tools.</p>
        <div role="status" aria-live="polite">${busy}</div>
        ${
            error &&
            html`<p role="alert">
                ${error}
                <button class="button small" disabled=${locked} onClick=${reload}>
                    Reload list
                </button>
            </p>`
        }
        <${ServerList}
            html=${html}
            listing=${listing}
            locked=${locked || draft !== null}
            edit=${setDraft}
            connect=${(row) => act("connect", serverKey(row), "Discovering…")}
        />
        ${
            draft === null &&
            html`<button class="button" disabled=${locked} onClick=${() => setDraft(EMPTY)}>
                Add server
            </button>`
        }
        ${
            draft !== null &&
            html`<${ServerEditor}
                html=${html}
                useState=${useState}
                draft=${draft}
                busy=${locked}
                change=${change}
                cancel=${() => setDraft(null)}
                save=${() => act("save", serverRequest(draft), "Saving…")}
                remove=${() => act("remove", serverKey(draft), "Removing…")}
            />`
        }
    </div>`;
}

export default function setup(nadi) {
    nadi.sheet({ id: "mcp-servers", title: "MCP Servers", component: McpSettings });
    nadi.menu({ id: "mcp-servers", label: "MCP Servers", sheet: "mcp-servers" });
}
