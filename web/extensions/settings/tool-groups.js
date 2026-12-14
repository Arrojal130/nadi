// Owner-only Tool groups management page in Settings, in three sections: built-in groups, the owner's own
// (create, edit, remove), and extensions' groups (one per extension module, read-only), with which bots use each.
import { useEffect, useState } from "preact/hooks";
import { InfoTip } from "../../shell/controls.js";
import { api, attempt, notify } from "../../sessions/stream/store.js";
import { html } from "../../shell/ui.js";

const STATUS_LABELS = {
    active: "active",
    "reload-failed": "reload failed; previous active",
    disabled: "disabled",
    unavailable: "unavailable",
};

function parseToolNames(text) {
    return [
        ...new Set(
            text
                .split(/[,\n\s]+/)
                .map((name) => name.trim())
                .filter(Boolean),
        ),
    ];
}

function groupPayload(draft) {
    const label = draft.label.trim();
    const description = draft.description.trim();

    return {
        ...(label ? { label } : {}),
        ...(description ? { description } : {}),
        tools: parseToolNames(draft.tools),
    };
}

function GroupForm({ initial, mode, busy, onSubmit, onCancel }) {
    const [id, setId] = useState(initial.id ?? "");
    const [label, setLabel] = useState(initial.label ?? "");
    const [description, setDescription] = useState(initial.description ?? "");
    const [tools, setTools] = useState(initial.tools ?? "");
    const creating = mode === "create";

    const submit = (event) => {
        event.preventDefault();
        onSubmit({ id: id.trim(), label, description, tools });
    };

    return html`<form class="tg-form" onSubmit=${submit}>
        ${
            creating &&
            html`<label class="field">
                <span class="label">Group ID</span>
                <input
                    required
                    aria-label="Group ID"
                    autocapitalize="off"
                    spellcheck="false"
                    maxlength="48"
                    placeholder="e.g. external-history"
                    value=${id}
                    onInput=${(event) => setId(event.currentTarget.value)}
                />
            </label>`
        }
        <label class="field">
            <span class="label">Label</span>
            <input
                aria-label="Group label"
                maxlength="80"
                placeholder="e.g. External history"
                value=${label}
                onInput=${(event) => setLabel(event.currentTarget.value)}
            />
        </label>
        <label class="field">
            <span class="label">Description</span>
            <input
                aria-label="Group description"
                maxlength="400"
                placeholder="Short summary of when a bot should use this group"
                value=${description}
                onInput=${(event) => setDescription(event.currentTarget.value)}
            />
        </label>
        <label class="field">
            <span class="label">Owner tools</span>
            <input
                aria-label="Group tools"
                autocapitalize="off"
                spellcheck="false"
                placeholder="read, write, edit, bash"
                value=${tools}
                onInput=${(event) => setTools(event.currentTarget.value)}
            />
        </label>
        <p class="muted small">
            Separate local tool names with commas or spaces. Extension contributions stay listed
            separately.
        </p>
        <div class="sheet-actions">
            <button class="button small" type="button" disabled=${busy} onClick=${onCancel}>
                Cancel
            </button>
            <button
                class="button small primary"
                type="submit"
                disabled=${busy || (creating && !id.trim())}
            >
                ${creating ? "Create group" : "Save group"}
            </button>
        </div>
    </form>`;
}

function GroupBadges({ group }) {
    const failed = group.extensions?.some(({ status }) => status === "reload-failed");

    return html`<div class="tg-badges">
        ${group.missing && html`<span class="chip warn">Missing definition</span>`}
        ${group.builtIn && group.owner && html`<span class="chip">Changed by you</span>`}
        ${group.extensions?.length > 0 && html`<span class="chip">Extension</span>`}
        ${failed && html`<span class="chip warn">Reload failed; previous active</span>`}
    </div>`;
}

function GroupCard({ group, editing, busy, onEdit, onCancelEdit, onSave, onDelete }) {
    const canDelete = Boolean(group.owner);
    const deleteLabel = group.builtIn || group.extensions?.length > 0 ? "Reset custom" : "Delete";

    if (editing) {
        return html`<div class="tg-card" data-group-id=${group.id}>
            <div class="tg-card-head">
                <span class="tg-title">${group.label ?? group.id}</span>
                <code class="tg-id">${group.id}</code>
            </div>
            <${GroupForm}
                mode="edit"
                busy=${busy}
                initial=${{
                    id: group.id,
                    label: group.owner?.label ?? group.label ?? "",
                    description: group.owner?.description ?? group.description ?? "",
                    tools: (group.owner?.tools ?? []).join(", "),
                }}
                onSubmit=${(draft) => onSave(group.id, draft)}
                onCancel=${onCancelEdit}
            />
        </div>`;
    }

    return html`<div class="tg-card" data-group-id=${group.id}>
        <div class="tg-card-head">
            <div class="tg-heading">
                <span class="tg-title">${group.label ?? group.id}</span>
                <code class="tg-id">${group.id}</code>
            </div>
            <div class="tg-actions">
                <button class="button small" type="button" disabled=${busy} onClick=${onEdit}>
                    Edit
                </button>
                ${
                    canDelete &&
                    html`<button
                        class="button small danger"
                        type="button"
                        disabled=${busy}
                        onClick=${onDelete}
                    >
                        ${deleteLabel}
                    </button>`
                }
            </div>
        </div>
        <${GroupBadges} group=${group} />
        ${group.description && html`<p class="muted small tg-desc">${group.description}</p>`}
        <${ToolChips} tools=${group.tools} />
        ${
            group.extensions?.length > 0 &&
            html`<div class="muted small tg-meta">
                Extensions:${" "}
                ${group.extensions
                    .map(
                        ({ file, status, tools }) =>
                            `${file} (${STATUS_LABELS[status] ?? status}: ${tools.join(", ")})`,
                    )
                    .join(" · ")}
            </div>`
        }
        ${
            group.bots.length > 0 &&
            html`<div class="muted small tg-meta">
                Used by:${" "}
                ${group.bots
                    .map(
                        ({ name, source, selected }) =>
                            `${name} (${source}${selected ? "" : ", shadowed"})`,
                    )
                    .join(" · ")}
            </div>`
        }
    </div>`;
}

/** A group's tools as chips; one that is not installed here is dashed. */
function ToolChips({ tools, empty = "No tools." }) {
    return html`<div class="chips">
        ${
            tools.length === 0
                ? html`<span class="muted small">${empty}</span>`
                : tools.map(
                      ({ name, available }) => html`<span
                          key=${name}
                          class=${`chip pick static ${available ? "" : "dim"}`}
                          title=${available ? name : `${name} · not installed or turned off`}
                      >
                          <span>${name}</span>
                      </span>`,
                  )
        }
    </div>`;
}

/** A titled part of the page: its head, its count, an (i), and its cards. */
function GroupSection({ title, info, count, action, children }) {
    return html`<section class="tg-section" aria-label=${title}>
        <div class="tg-section-title">
            <span class="label">${title}</span>
            <span class="chip-set-count">${count}</span>
            ${info && html`<${InfoTip} label=${title}>${info}<//>`}
            ${action}
        </div>
        ${children}
    </section>`;
}

/** An extension's own group: the tools its module registers, read-only. Bots pick it in Edit bot → Tools. */
function PluginCard({ row }) {
    const status = row.source?.status;
    const off = status === "disabled" || status === "unavailable";

    return html`<div class="tg-card" data-group-id=${row.id}>
        <div class="tg-card-head">
            <div class="tg-heading">
                <span class="tg-title">${row.label ?? row.id}</span>
                <code class="tg-id">${row.source?.file ?? row.id}</code>
            </div>
            ${
                status &&
                status !== "active" &&
                html`<span class=${`chip ${status === "reload-failed" ? "warn" : ""}`}>
                    ${STATUS_LABELS[status] ?? status}
                </span>`
            }
        </div>
        <${ToolChips} tools=${row.members} empty=${off ? "Turned off." : "No tools."} />
    </div>`;
}

export function ToolGroupsPage() {
    const [data, setData] = useState(null);
    const [busy, setBusy] = useState(false);
    const [creating, setCreating] = useState(false);
    const [editingId, setEditingId] = useState(null);

    const load = () => {
        setBusy(true);
        attempt(async () => setData(await api("tool-groups"))).finally(() => setBusy(false));
    };

    useEffect(load, []);

    const createGroup = (draft) => {
        setBusy(true);
        attempt(async () => {
            const next = await api("tool-groups", { id: draft.id, ...groupPayload(draft) });

            setData(next);
            setCreating(false);
            notify("info", `Tool group “${draft.id}” created.`);
        }).finally(() => setBusy(false));
    };

    const saveGroup = (id, draft) => {
        setBusy(true);
        attempt(async () => {
            const next = await api(`tool-groups/${encodeURIComponent(id)}`, groupPayload(draft), {
                method: "PUT",
            });

            setData(next);
            setEditingId(null);
            notify("info", `Tool group “${id}” saved.`);
        }).finally(() => setBusy(false));
    };

    const removeGroup = (id) => {
        setBusy(true);
        attempt(async () => {
            const next = await api(`tool-groups/${encodeURIComponent(id)}`, undefined, {
                method: "DELETE",
            });

            setData(next);
            setEditingId(null);
            notify("info", `Removed custom definition for “${id}”.`);
        }).finally(() => setBusy(false));
    };

    if (data === null) {
        return html`<p class="muted small" role="status">Loading tool groups…</p>`;
    }

    const failedExtensions = (data.extensions ?? []).filter(
        ({ status }) => status === "reload-failed",
    );
    const inactiveExtensions = (data.extensions ?? []).filter(
        ({ status }) => status === "disabled" || status === "unavailable",
    );

    const builtIn = data.groups.filter((group) => group.builtIn);
    const yours = data.groups.filter((group) => !group.builtIn && group.owner);
    const missing = data.groups.filter((group) => !group.builtIn && !group.owner && group.missing);
    const contributed = data.groups.filter(
        (group) => !group.builtIn && !group.owner && !group.missing && group.extensions?.length > 0,
    );
    const plugins = (data.recommended ?? []).filter(
        ({ kind }) => kind === "plugin" || kind === "evals",
    );

    return html`<div class="tg-page">
        ${
            failedExtensions.length > 0 &&
            html`<div class="error-box small" role="status">
                Reload failed for ${failedExtensions.map(({ file }) => file).join(", ")}; previous
                tool-group memberships stay active until fixed.
            </div>`
        }
        ${
            missing.length > 0 &&
            html`<${GroupSection}
                title="Missing"
                count=${missing.length}
                info="Groups still referenced by a bot, but without a saved definition. Edit one to recreate it."
            >
                <div class="tg-list">
                    ${missing.map(
                        (group) => html`<${GroupCard}
                            key=${group.id}
                            group=${group}
                            editing=${editingId === group.id}
                            busy=${busy}
                            onEdit=${() => {
                                setCreating(false);
                                setEditingId(group.id);
                            }}
                            onCancelEdit=${() => setEditingId(null)}
                            onSave=${saveGroup}
                            onDelete=${() => removeGroup(group.id)}
                        />`,
                    )}
                </div>
            <//>`
        }
        <${GroupSection}
            title="Built in"
            count=${builtIn.length}
            info="Groups that come with Nadi. Edit one to add your own tools to it; Reset custom takes your change back."
        >
            <div class="tg-list">
                ${builtIn.map(
                    (group) => html`<${GroupCard}
                        key=${group.id}
                        group=${group}
                        editing=${editingId === group.id}
                        busy=${busy}
                        onEdit=${() => {
                            setCreating(false);
                            setEditingId(group.id);
                        }}
                        onCancelEdit=${() => setEditingId(null)}
                        onSave=${saveGroup}
                        onDelete=${() => removeGroup(group.id)}
                    />`,
                )}
            </div>
        <//>
        <${GroupSection}
            title="Yours"
            count=${yours.length}
            info="Groups you made. A group's tools reach a bot's new chats, and a chat already open after a reload."
            action=${
                !creating &&
                html`<button
                    class="button small tg-new"
                    type="button"
                    disabled=${busy}
                    onClick=${() => {
                        setEditingId(null);
                        setCreating(true);
                    }}
                >
                    New group
                </button>`
            }
        >
            ${
                creating &&
                html`<div class="tg-card">
                    <${GroupForm}
                        mode="create"
                        busy=${busy}
                        initial=${{ id: "", label: "", description: "", tools: "" }}
                        onSubmit=${createGroup}
                        onCancel=${() => setCreating(false)}
                    />
                </div>`
            }
            ${yours.length === 0 && !creating && html`<p class="muted small">None yet.</p>`}
            <div class="tg-list">
                ${yours.map(
                    (group) => html`<${GroupCard}
                        key=${group.id}
                        group=${group}
                        editing=${editingId === group.id}
                        busy=${busy}
                        onEdit=${() => {
                            setCreating(false);
                            setEditingId(group.id);
                        }}
                        onCancelEdit=${() => setEditingId(null)}
                        onSave=${saveGroup}
                        onDelete=${() => removeGroup(group.id)}
                    />`,
                )}
            </div>
        <//>
        <${GroupSection}
            title="Extensions"
            count=${plugins.length + contributed.length}
            info="Each extension that adds tools has its own group, kept up to date as the extension changes. A bot picks it in Edit bot → Tools, pinned or following its changes."
        >
            <div class="tg-list tg-plugins">
                ${plugins.map((row) => html`<${PluginCard} key=${row.id} row=${row} />`)}
                ${contributed.map(
                    (group) => html`<${GroupCard}
                        key=${group.id}
                        group=${group}
                        editing=${editingId === group.id}
                        busy=${busy}
                        onEdit=${() => {
                            setCreating(false);
                            setEditingId(group.id);
                        }}
                        onCancelEdit=${() => setEditingId(null)}
                        onSave=${saveGroup}
                        onDelete=${() => removeGroup(group.id)}
                    />`,
                )}
            </div>
            ${
                inactiveExtensions.length > 0 &&
                html`<p class="muted small tg-meta">
                    Off: ${inactiveExtensions.map(({ file }) => file).join(", ")}
                </p>`
            }
        <//>
    </div>`;
}
