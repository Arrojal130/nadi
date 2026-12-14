// Bot placement, host workspace controls, and Manage tab (routines, reload, move, retire, delete).
import { useState } from "preact/hooks";
import { openWorkspaceFiles } from "../../files/files-panel.js";
import {
    api,
    attempt,
    closeSheet,
    navigate,
    notify,
    openNewRoutine,
    store,
} from "../../sessions/stream/store.js";
import { InfoTip, SubSheet } from "../../shell/controls.js";
import { html } from "../../shell/ui.js";
import { removeRetiredBot } from "../bot-profile.js";
import { BotMove } from "./bot-move.js";
import { mcpGrants } from "./recommend-fill.js";

function WorkspacePathInput({ folder, setFolder }) {
    return html`<input
        aria-label="Workspace path"
        autocapitalize="off"
        spellcheck="false"
        value=${folder}
        maxlength="4096"
        placeholder="e.g. ~/code/my-app"
        onInput=${(event) => setFolder(event.currentTarget.value)}
    />`;
}

function BotWorkspaceField({ editing, folder, setFolder, root }) {
    const { conversationId, profileDraft, sessions, view } = store.state;
    const fresh = sessions.find(
        (session) => session.id === conversationId && session.profileId === editing.bot.id,
    );
    const chat = fresh ?? editing;
    const cwd = view.conversation?.id === chat.id ? (view.agent?.cwd ?? chat.cwd) : chat.cwd;
    const chatLabel = conversationId === chat.id ? "This chat" : "The original chat";
    const diffCwd = !profileDraft && cwd && cwd !== root;

    return html`<div class="field">
        <div class="label label-info">
            Host workspace · Folder only
            <${InfoTip} label="Host workspace">
                Where new sessions of this bot start. Changing it moves no files and leaves open
                chats where they are.${diffCwd ? ` ${chatLabel} works in ${cwd}.` : ""}
            <//>
        </div>
        <${WorkspacePathInput} folder=${folder} setFolder=${setFolder} />
        <button
            class="button"
            type="button"
            disabled=${!root || folder.trim() !== root}
            onClick=${() => openWorkspaceFiles(chat.id, root)}
        >
            Open workspace in Files
        </button>
    </div>`;
}

export function useWorkspaceEdit(editing) {
    const [draft, setDraft] = useState(null);
    const [savedOverride, setSavedOverride] = useState(null);

    if (editing?.bot.kind !== "host" || store.state.me?.role !== "owner") {
        return {
            request: {},
            valid: true,
            edited: false,
            field: null,
            reset: () => {},
            markSaved: () => {},
        };
    }

    const savedRoot = savedOverride ?? editing.bot.workspacePath;
    const root = savedRoot ?? editing.cwd;
    const folder = draft ?? root;
    const edited = draft !== null && draft !== savedRoot;
    const request = edited ? { workspacePath: draft } : {};

    return {
        request,
        valid: folder.trim() !== "",
        edited,
        reset: () => {
            setDraft(null);
            setSavedOverride(null);
        },
        markSaved: () => {
            if (draft !== null) {
                setSavedOverride(draft);
                setDraft(null);
            }
        },
        field: html`<${BotWorkspaceField}
            editing=${editing}
            folder=${folder}
            setFolder=${setDraft}
            root=${root}
        />`,
    };
}

export function NewBotPlacement({ kind, setKind, folder, setFolder }) {
    return html`
        <div class="field">
            <div class="label">Works on</div>
            <div class="segmented" role="radiogroup" aria-label="Works on">
                <button
                    class=${kind === "computer" ? "on" : ""}
                    role="radio"
                    aria-checked=${String(kind === "computer")}
                    onClick=${() => setKind("computer")}
                >
                    The shared computer
                </button>
                <button
                    class=${kind === "host" ? "on" : ""}
                    role="radio"
                    aria-checked=${String(kind === "host")}
                    onClick=${() => setKind("host")}
                >
                    This machine
                </button>
            </div>
        </div>
        ${
            kind === "host" &&
            html`<div class="field">
                <div class="label">Folder</div>
                <input
                    aria-label="Folder"
                    value=${folder}
                    placeholder="e.g. ~/code/my-app"
                    onInput=${(event) => setFolder(event.currentTarget.value)}
                />
            </div>`
        }
    `;
}

function BotRetirement({ id, bot, retired }) {
    const [confirming, setConfirming] = useState(false);
    const [confirmingDelete, setConfirmingDelete] = useState(false);
    const [saving, setSaving] = useState(false);
    const canDelete = retired && (bot.file === undefined || bot.fileClaimReleased === true);
    const fileManaged = retired && bot.file !== undefined && bot.fileClaimReleased !== true;

    const change = () => {
        const sheet = store.state.sheet;

        setSaving(true);
        attempt(async () => {
            await api(`bot-retirement/${id}`, { retired: !retired });

            if (store.state.sheet === sheet) {
                closeSheet();
            }
        }).finally(() => setSaving(false));
    };

    const removeBot = () => {
        const sheet = store.state.sheet;

        setSaving(true);
        attempt(async () => {
            await removeRetiredBot(id, bot.name);

            if (store.state.sheet === sheet) {
                closeSheet();
            }
        }).finally(() => setSaving(false));
    };

    if (confirming && !retired) {
        return html`<fieldset disabled=${saving}>
            <legend>Retire ${bot.name}?</legend>
            <p>
                New chats, incoming bot mail, group rounds, and new delegations with this bot stop.
                Existing chats and routines stay.
            </p>
            <div class="sheet-actions">
                <button class="button" type="button" onClick=${() => setConfirming(false)}>
                    Keep bot
                </button>
                <button class="button danger" type="button" onClick=${change}>
                    Confirm retirement
                </button>
            </div>
        </fieldset>`;
    }

    if (confirmingDelete && canDelete) {
        return html`<fieldset disabled=${saving}>
            <legend>Delete ${bot.name}?</legend>
            <p>
                Permanent removal with no undo: deletes this retired bot from Nadi along with its
                policies and group memberships. Workspaces and agent files on disk are not touched.
                Stored history stays on disk until a database purge — back up Nadi’s data folder
                while stopped if you may need it later.
            </p>
            <div class="sheet-actions">
                <button class="button" type="button" onClick=${() => setConfirmingDelete(false)}>
                    Cancel
                </button>
                <button class="button danger" type="button" onClick=${removeBot}>
                    ${saving ? "Deleting…" : `Delete ${bot.name}`}
                </button>
            </div>
        </fieldset>`;
    }

    return html`<div class="sheet-danger">
        <button
            class=${retired ? "button" : "button danger"}
            type="button"
            disabled=${saving}
            onClick=${retired ? change : () => setConfirming(true)}
        >
            ${retired ? `Restore ${bot.name}` : `Retire ${bot.name}`}
        </button>
        ${
            canDelete &&
            html`<button
                class="button danger"
                type="button"
                disabled=${saving}
                onClick=${() => setConfirmingDelete(true)}
            >
                Delete ${bot.name}
            </button>`
        }
        ${
            fileManaged &&
            html`<p class="muted small">
                Managed by an agent file — remove or rebind the file before deleting.
            </p>`
        }
    </div>`;
}

function kitSlug(name) {
    return (
        String(name ?? "")
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 40) || "custom-kit"
    );
}

function CloneBotSheet({ id, bot, onClose }) {
    const [name, setName] = useState(`${bot.name} copy`);
    const [role, setRole] = useState(bot.role ?? "");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");

    const submit = () => {
        const trimmed = name.trim();

        if (!trimmed) {
            setError("Give the cloned bot a name.");

            return;
        }

        setBusy(true);
        setError("");
        api(`bots/${id}/clone`, { name: trimmed, role: role.trim() })
            .then((created) => {
                notify("info", `Cloned ${bot.name} as ${created.bot?.name ?? trimmed}.`);
                onClose();
                closeSheet();

                if (created.id !== undefined) {
                    navigate(created.id);
                }
            })
            .catch((failure) => setError(failure.message ?? "Could not clone bot."))
            .finally(() => setBusy(false));
    };

    return html`<${SubSheet}
        title=${`Clone ${bot.name}`}
        onClose=${onClose}
        footer=${html`<div class="sheet-actions">
            <button type="button" class="button" disabled=${busy} onClick=${onClose}>Cancel</button>
            <button type="button" class="button primary" disabled=${busy} onClick=${submit}>
                ${busy ? "Cloning…" : "Create clone"}
            </button>
        </div>`}
    >
        <fieldset class="field-group" disabled=${busy}>
            <p class="muted small">
                Copies tools, MCP grants, skills, system capabilities, instructions and placement
                into a new bot.
            </p>
            <label class="field">
                <span class="label">Name</span>
                <input
                    aria-label="Clone name"
                    maxlength="60"
                    value=${name}
                    onInput=${(event) => setName(event.currentTarget.value)}
                />
            </label>
            <label class="field">
                <span class="label">Role</span>
                <input
                    aria-label="Clone role"
                    maxlength="200"
                    value=${role}
                    onInput=${(event) => setRole(event.currentTarget.value)}
                />
            </label>
            ${error && html`<p class="error small" role="alert">${error}</p>`}
        </fieldset>
    <//>`;
}

/** The kit's Session history choices: touched in this sheet, else saved. */
function historyRecipe(touched, saved) {
    return {
        sessionHistory: Boolean(touched.sessionHistory ?? saved.sessionHistory),
        sessionHistoryPi: Boolean(touched.sessionHistoryPi ?? saved.sessionHistoryPi),
    };
}

function buildKitRecipe(core, label, description) {
    const view = core.toolsView;
    const local = core.local;
    const savedSystem = view?.profileDefaults?.system ?? view?.system ?? {};
    const system = {
        intercomDirect: Boolean(core.systemTouched.intercomDirect ?? savedSystem.intercomDirect),
        mail: Boolean(core.systemTouched.mail ?? savedSystem.mail),
        chatSearch: Boolean(savedSystem.chatSearch), // Keep the legacy recipe field, not a control.
        botSettings: Boolean(core.systemTouched.botSettings ?? savedSystem.botSettings),
        sessionTools: Boolean(core.systemTouched.sessionTools ?? savedSystem.sessionTools),
        desktop: Boolean(core.systemTouched.desktop ?? savedSystem.desktop),
        ...historyRecipe(core.systemTouched, savedSystem),
    };
    const savedMcp = view?.profileDefaults?.mcpGrants ?? view?.mcp?.grants ?? [];
    const mcp = mcpGrants(core.mcpState.text, core.mcpState.seedGrants ?? savedMcp);
    const recipe = {
        label,
        description,
        toolGroups: local?.usesDefaults ? [] : [...(local?.toolGroups ?? [])],
        tools: local?.usesDefaults ? null : [...(local?.explicitTools ?? [])],
        excludeTools: [...(local?.excludeTools ?? [])],
        mcp,
        system,
    };
    const skillsDraft = core.skillsState?.draft;

    if (skillsDraft?.mode === "allow") {
        recipe.skills = [...skillsDraft.allowList];
    } else if (skillsDraft?.mode === "deny" && skillsDraft.denyList.length > 0) {
        recipe.excludeSkills = [...skillsDraft.denyList];
    }

    return recipe;
}

function SaveAsKitSheet({ bot, core, onClose }) {
    const [kitId, setKitId] = useState(() => kitSlug(bot.name));
    const [label, setLabel] = useState(bot.name);
    const [description, setDescription] = useState(
        bot.role?.trim() || `Saved kit from ${bot.name}.`,
    );
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");

    const submit = async () => {
        const id = kitId.trim().toLowerCase();

        if (!/^[a-z][a-z0-9-]{0,47}$/.test(id)) {
            setError("Kit ID must use lowercase letters, digits and hyphens (e.g. research-kit).");

            return;
        }

        setBusy(true);
        setError("");

        try {
            let listing = await api("tool-templates");

            if (listing.file?.state === "missing") {
                await api("tool-templates/seed", {});
                listing = await api("tool-templates");
            }

            if (listing.file?.state !== "ok" || !listing.revision) {
                throw new Error(listing.file?.reason ?? "Could not read tool-templates.yaml.");
            }

            const recipe = buildKitRecipe(core, label.trim() || id, description.trim());

            await api(
                `tool-templates/${encodeURIComponent(id)}`,
                { revision: listing.revision, recipe, bots: [] },
                { method: "PUT" },
            );
            notify("info", `Saved kit “${recipe.label}” (${id}).`);
            await core.reloadAll(false);
            onClose();
        } catch (failure) {
            setError(failure.message ?? "Could not save kit.");
        } finally {
            setBusy(false);
        }
    };

    return html`<${SubSheet}
        title="Save as Kit"
        onClose=${onClose}
        footer=${html`<div class="sheet-actions">
            <button type="button" class="button" disabled=${busy} onClick=${onClose}>Cancel</button>
            <button type="button" class="button primary" disabled=${busy} onClick=${submit}>
                ${busy ? "Saving…" : "Save Kit"}
            </button>
        </div>`}
    >
        <fieldset class="field-group" disabled=${busy}>
            <p class="muted small">
                Saves this bot’s current tools, MCP grants, capabilities and skill selection as a
                reusable Kit in tool-templates.yaml.
            </p>
            <label class="field">
                <span class="label">Kit ID</span>
                <input
                    aria-label="Kit ID"
                    maxlength="48"
                    value=${kitId}
                    onInput=${(event) => setKitId(event.currentTarget.value)}
                />
            </label>
            <label class="field">
                <span class="label">Label</span>
                <input
                    aria-label="Kit label"
                    maxlength="80"
                    value=${label}
                    onInput=${(event) => setLabel(event.currentTarget.value)}
                />
            </label>
            <label class="field">
                <span class="label">Description</span>
                <input
                    aria-label="Kit description"
                    maxlength="400"
                    value=${description}
                    onInput=${(event) => setDescription(event.currentTarget.value)}
                />
            </label>
            ${error && html`<p class="error small" role="alert">${error}</p>`}
        </fieldset>
    <//>`;
}

/** Edit bot → Manage: grouped setting rows for runtime, automation, reuse and lifecycle. */
export function BotManageTab({ editing, id, core, activeChatId, reloadingChat, onReloadChat }) {
    const { bot } = editing;
    const retired = editing.botRetired === true;
    const [cloneOpen, setCloneOpen] = useState(false);
    const [kitOpen, setKitOpen] = useState(false);
    const placementLabel =
        bot.kind === "host"
            ? `This machine${bot.workspacePath ? ` · ${bot.workspacePath}` : ""}`
            : "Shared computer";
    const hasMove = !retired && !bot.main;
    const hasReload = Boolean(bot.file && activeChatId !== undefined);
    const hasRuntime = hasMove || hasReload;
    const hasReuse = !retired || Boolean(core?.toolsView && core?.local);

    return html`<div class="bot-manage-groups" data-part="bot-manage">
        ${
            hasRuntime &&
            html`<div class="bot-manage-group">
                <div class="bot-section-kicker">Runtime & Sync</div>
                <div class="sheet-list">
                    ${
                        hasMove &&
                        html`<div class="bot-manage-row">
                            <div class="bot-manage-row-main">
                                <span class="bot-manage-row-title">Placement</span>
                                <span class="muted small mono">${placementLabel}</span>
                            </div>
                            <div class="bot-manage-row-actions">
                                <${BotMove} id=${id} kind=${bot.kind} />
                            </div>
                        </div>`
                    }
                    ${
                        hasReload &&
                        html`<div class="bot-manage-row">
                            <div class="bot-manage-row-main">
                                <span class="bot-manage-row-title label-info">
                                    <span>Sync agent file to this chat</span>
                                    <${InfoTip} label="Apply file to this chat">
                                        Chat #${activeChatId} takes the file’s tools, groups,
                                        skills, model and instructions now. Other chats keep theirs.
                                    <//>
                                </span>
                                <span class="muted small"
                                    >Applies file tools, skills & model to chat #${activeChatId}</span
                                >
                            </div>
                            <div class="bot-manage-row-actions">
                                <button
                                    class="button small"
                                    type="button"
                                    disabled=${reloadingChat}
                                    onClick=${() => onReloadChat(activeChatId)}
                                >
                                    ${reloadingChat ? "Applying…" : "Apply file to this chat"}
                                </button>
                            </div>
                        </div>`
                    }
                </div>
            </div>`
        }
        <div class="bot-manage-group">
            <div class="bot-section-kicker">Automation</div>
            <div class="sheet-list">
                <div class="bot-manage-row">
                    <div class="bot-manage-row-main">
                        <span class="bot-manage-row-title">Routines</span>
                        <span class="muted small">Scheduled runs, gates & triggers</span>
                    </div>
                    <div class="bot-manage-row-actions">
                        <button
                            class="button small"
                            type="button"
                            onClick=${() => navigate(id, { sheet: { type: "schedules" } })}
                        >
                            Routines
                        </button>
                        ${
                            !bot.main &&
                            !retired &&
                            html`<button
                                class="button small"
                                type="button"
                                onClick=${() => {
                                    closeSheet();
                                    openNewRoutine({ botId: bot.id });
                                }}
                            >
                                New routine
                            </button>`
                        }
                    </div>
                </div>
            </div>
        </div>
        ${
            hasReuse &&
            html`<div class="bot-manage-group">
                <div class="bot-section-kicker">Reuse</div>
                <div class="sheet-list">
                    ${
                        !retired &&
                        html`<div class="bot-manage-row">
                            <div class="bot-manage-row-main">
                                <span class="bot-manage-row-title">Clone bot</span>
                                <span class="muted small"
                                    >Duplicate tools, MCP grants, skills & instructions</span
                                >
                            </div>
                            <div class="bot-manage-row-actions">
                                <button
                                    class="button small"
                                    type="button"
                                    data-part="bot-clone-btn"
                                    onClick=${() => setCloneOpen(true)}
                                >
                                    Clone bot
                                </button>
                            </div>
                        </div>`
                    }
                    ${
                        core?.toolsView &&
                        core?.local &&
                        html`<div class="bot-manage-row">
                            <div class="bot-manage-row-main">
                                <span class="bot-manage-row-title">Save as Kit</span>
                                <span class="muted small"
                                    >Export current setup to tool-templates.yaml</span
                                >
                            </div>
                            <div class="bot-manage-row-actions">
                                <button
                                    class="button small"
                                    type="button"
                                    data-part="bot-save-kit-btn"
                                    onClick=${() => setKitOpen(true)}
                                >
                                    Save as Kit
                                </button>
                            </div>
                        </div>`
                    }
                </div>
            </div>`
        }
        ${
            !bot.main &&
            html`<div class="bot-manage-group">
                <div class="bot-section-kicker">Danger zone</div>
                <${BotRetirement} id=${id} bot=${bot} retired=${retired} />
            </div>`
        }
        ${
            cloneOpen &&
            html`<${CloneBotSheet} id=${id} bot=${bot} onClose=${() => setCloneOpen(false)} />`
        }
        ${
            kitOpen &&
            html`<${SaveAsKitSheet} bot=${bot} core=${core} onClose=${() => setKitOpen(false)} />`
        }
    </div>`;
}
