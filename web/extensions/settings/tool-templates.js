// Settings → Tool templates (owner only): the templates in `~/.agents/nadi/tool-templates.yaml` and a sectioned
// editor. Save writes the template; the same confirmation applies it once to the bots the owner checks.
import { useEffect, useState } from "preact/hooks";
import { ChipPick, ChipSet, InfoTip, SubSheet, SwitchLine } from "../../shell/controls.js";
import { api, attempt, notify, store } from "../../sessions/stream/store.js";
import { html, Icon } from "../../shell/ui.js";
import {
    BOT_CAPABILITIES,
    DiffLine,
    groupMcpTools,
    RecipeSpecDrawer,
    RecipeSpecLines,
    summarizeRecipe,
} from "../../bots/settings/bot.js";

import { covered, mcpDiff, toggleMcpTools } from "../../bots/settings/recommend-fill.js";

const DEFAULT_TOOLS_INFO =
    "Uses the standard working tools, including future ones. Tools that require an opt-in stay off.";
const ALL_TOOLS_INFO =
    "Includes installed local tools, even most opt-ins. Image generation must be picked separately. Capabilities and MCP are separate.";

const toggle = (list, keys, on) =>
    on ? [...new Set([...list, ...keys])] : list.filter((item) => !keys.includes(item));

/** A grant that reaches tools added later: a bare server or a glob. */
const grows = (grant) => !grant.includes(":") || grant.includes("*");

function growsOnItsOwn(recipe) {
    const entries = recipe.mcp.filter(grows);

    if (recipe.allTools) {
        entries.unshift("Everything installed");
    } else if (recipe.tools === null) {
        entries.unshift("default working tools");
    }

    return entries;
}

const capabilityLabel = (key) => BOT_CAPABILITIES[key]?.label ?? key;

function capabilityChanges(diff) {
    const changes = diff?.system ?? [];

    return {
        turnsOn: changes.filter(({ to }) => to === true).map(({ key }) => capabilityLabel(key)),
        turnsOff: changes.filter(({ to }) => to !== true).map(({ key }) => capabilityLabel(key)),
    };
}

/** One bot's `+ added / − removed` for the picked mode; stored entries show even while MCP is offline. */
function ApplyDelta({ side }) {
    const { diff, stored, skipped } = side;
    const mcp = mcpDiff(stored.mcp);
    const { turnsOn, turnsOff } = capabilityChanges(diff);
    const gains = [
        diff.local.added,
        diff.mcp.added,
        diff.live.added,
        turnsOn,
        mcp.grantsAdded,
        mcp.deniesRemoved,
        stored.excludeTools.removed,
    ];
    const losses = [
        diff.local.removed,
        diff.mcp.removed,
        diff.live.removed,
        turnsOff,
        mcp.grantsRemoved,
        mcp.deniesAdded,
        stored.excludeTools.added,
    ];
    const widens = gains.some((list) => list.length > 0);

    if (!widens && !losses.some((list) => list.length > 0)) {
        return html`<div class="tg-delta">
            <p class="muted small">No change for this bot.</p>
        </div>`;
    }

    return html`<div class="tg-delta">
        ${widens && html`<div class="tg-delta-section warn">Widens access</div>`}
        <${DiffLine} widens label="Adds tools" names=${diff.local.added} />
        <${DiffLine} widens label="Adds MCP tools" names=${diff.mcp.added} />
        <${DiffLine} widens label="Grows on its own" names=${diff.live.added} />
        <${DiffLine} widens label="Turns on" names=${turnsOn} />
        <${DiffLine} widens label="Adds MCP grants" names=${mcp.grantsAdded} />
        <${DiffLine} widens label="Stops excluding MCP tools" names=${mcp.deniesRemoved} />
        <${DiffLine} widens label="Stops excluding" names=${stored.excludeTools.removed} />
        <${DiffLine} label="Removes tools" names=${diff.local.removed} />
        <${DiffLine} label="Removes MCP tools" names=${diff.mcp.removed} />
        <${DiffLine} label="Stops growing" names=${diff.live.removed} />
        <${DiffLine} label="Turns off" names=${turnsOff} />
        <${DiffLine} label="Removes MCP grants" names=${mcp.grantsRemoved} />
        <${DiffLine} label="Excludes MCP tools" names=${mcp.deniesAdded} />
        <${DiffLine} label="Excludes" names=${stored.excludeTools.added} />
        ${
            skipped.mcp.length > 0 &&
            html`<p class="muted small">
                Not in the MCP catalog right now; saved anyway:${" "}
                <span class="mono">${skipped.mcp.join(", ")}</span>
            </p>`
        }
        ${
            skipped.linked.length > 0 &&
            html`<p class="muted small">
                Shared with another agent file, left as is:${" "}
                <span class="mono">${skipped.linked.join(", ")}</span>
            </p>`
        }
    </div>`;
}

const MODES = [
    { id: "delta", label: "Changes only" },
    { id: "replace", label: "Replace tools" },
];

function ApplyBotCard({ candidate, mode, checked, onCheck, onMode }) {
    const conflicts = mode === "delta" ? (candidate.delta?.conflicts ?? []) : [];
    const side = mode === "delta" ? candidate.delta : candidate.replace;

    return html`<div class="tg-affected-bot" data-apply-bot=${candidate.conversationId}>
        <div class="tg-card-head">
            <label class="bot-check">
                <input
                    type="checkbox"
                    checked=${checked}
                    disabled=${conflicts.length > 0}
                    onChange=${(event) => onCheck(event.currentTarget.checked)}
                />
                <span class="tg-title">${candidate.name}</span>
            </label>
            <div class="tg-heading">
                ${candidate.main && html`<span class="chip toggle on">Om</span>`}
                ${candidate.tagged && html`<span class="chip">Uses this template</span>`}
                ${conflicts.length > 0 && html`<span class="chip warn">Needs Replace</span>`}
            </div>
        </div>
        ${
            conflicts.length > 0
                ? html`<div class="tg-delta">
                      <p class="muted small" role="note">${conflicts.join(" ")}</p>
                      <button type="button" class="button small" onClick=${() => onMode("replace")}>
                          Replace tools for this bot
                      </button>
                  </div>`
                : html`<${ApplyDelta} side=${side} />`
        }
        ${
            candidate.delta &&
            mode !== candidate.globalMode &&
            html`<button
                type="button"
                class="text-action"
                onClick=${() => onMode(null)}
            >
                Use ${MODES.find(({ id }) => id === candidate.globalMode).label} like the others
            </button>`
        }
    </div>`;
}

/** Legacy live followers would change silently on Save: each detaches first, keeping its current access. */
function LegacyFollowers({ followers, onDetached }) {
    const [busy, setBusy] = useState(null);

    const detach = (id) => {
        setBusy(id);
        attempt(async () => {
            const url = `bots/${id}/tools`;
            const { revision } = await api(`${url}/template-preview`, { action: "detach" });

            await api(`${url}/template`, { action: "detach", revision });
            await onDetached();
        }).finally(() => setBusy(null));
    };

    return html`<div class="tg-affected-section" data-part="legacy-followers">
        <p class="error-box small" role="note">
            ${followers.length === 1 ? "A bot still follows" : "These bots still follow"} this
            template live from an older Nadi. Detach first: each keeps the access it has now, and
            then Save asks which bots to update.
        </p>
        <div class="sheet-list">
            ${followers.map(
                ({ conversationId, name }) => html`<div
                    key=${conversationId}
                    class="tg-card-head"
                    data-legacy-follower=${conversationId}
                >
                    <span class="tg-title">${name}</span>
                    <button
                        type="button"
                        class="button small"
                        disabled=${busy !== null}
                        onClick=${() => detach(conversationId)}
                    >
                        Detach (keep current access)
                    </button>
                </div>`,
            )}
        </div>
    </div>`;
}

function inventoryGrowth(change) {
    const added = [];
    const removed = [];

    if (change && change.from !== change.to) {
        const changed = change.to ? added : removed;

        changed.push("Everything installed");
    }

    return { added, removed };
}

function RecipeChanges({ preview, apply, onDetached }) {
    const { changes } = preview;
    const flags = (to) =>
        changes.system
            .filter(({ key, to: value }) => value === to && Object.hasOwn(BOT_CAPABILITIES, key))
            .map(({ key }) => capabilityLabel(key));
    const defaults = changes.defaultTools;
    const mcp = mcpDiff(changes.mcp);
    const inventory = inventoryGrowth(changes.allTools);
    const widensAny = [
        inventory.added,
        changes.toolGroups.added,
        changes.tools.added,
        mcp.grantsAdded,
        mcp.deniesRemoved,
        flags(true),
    ].some((list) => list.length > 0);

    return html`<div class="tg-preview-panel" data-part="template-impact-preview">
        <div class="tg-delta bot-template-diff" data-part="recipe-changes">
            ${defaults.to && !defaults.from && html`<p class="muted small">Uses default working tools.</p>`}
            ${widensAny && html`<div class="tg-delta-section warn">Widens recipe</div>`}
            <${DiffLine} widens label="Grows on its own" names=${inventory.added} />
            <${DiffLine} label="Stops growing" names=${inventory.removed} />
            <${DiffLine} widens label="Adds groups" names=${changes.toolGroups.added} />
            <${DiffLine} widens label="Adds tools" names=${changes.tools.added} />
            <${DiffLine} widens label="Adds MCP grants" names=${mcp.grantsAdded} />
            <${DiffLine} widens label="Stops excluding MCP tools" names=${mcp.deniesRemoved} />
            <${DiffLine} widens label="Turns on" names=${flags(true)} />
            <${DiffLine} label="Removes groups" names=${changes.toolGroups.removed} />
            <${DiffLine} label="Removes tools" names=${changes.tools.removed} />
            <${DiffLine} label="Removes MCP grants" names=${mcp.grantsRemoved} />
            <${DiffLine} label="Excludes MCP tools" names=${mcp.deniesAdded} />
            <${DiffLine} label="Excludes" names=${changes.excludeTools.added} />
            <${DiffLine} widens label="Stops excluding" names=${changes.excludeTools.removed} />
            <${DiffLine} label="Turns off" names=${flags(false)} />
        </div>
        ${
            preview.followers.length > 0
                ? html`<${LegacyFollowers}
                      followers=${preview.followers}
                      onDetached=${onDetached}
                  />`
                : html`<${ApplyBots} candidates=${preview.candidates} apply=${apply} />`
        }
    </div>`;
}

/** Per-bot toggles (all off by default) and how a checked bot takes the edit. */
function ApplyBots({ candidates, apply }) {
    const { mode, setMode, modeFor, checked, setChecked, setBotMode } = apply;
    const deltaAvailable = candidates.every((candidate) => candidate.delta !== undefined);

    return html`<div class="tg-affected-section" data-part="apply-bots">
        <div class="tg-card-head">
            <span class="label label-info">
                Also update bots
                <${InfoTip} label="Also update bots">
                    Changes only adds and removes exactly what this edit changes, keeping each
                    bot's own extras. Replace tools sets the bot's tools, MCP grants and
                    capabilities to the template; skills, delegation, instructions and placement
                    never change.
                <//>
            </span>
            <span class="chip-set-count">${checked.size}/${candidates.length}</span>
        </div>
        <div class="segmented" role="group" aria-label="How checked bots change">
            ${MODES.map(
                ({ id, label }) => html`<button
                    key=${id}
                    type="button"
                    class=${mode === id ? "on" : ""}
                    aria-pressed=${String(mode === id)}
                    disabled=${id === "delta" && !deltaAvailable}
                    onClick=${() => setMode(id)}
                >
                    ${label}
                </button>`,
            )}
        </div>
        ${
            candidates.length === 0
                ? html`<p class="muted small">No bots to update.</p>`
                : html`<div class="tg-affected-list">
                      ${candidates.map(
                          (candidate) => html`<${ApplyBotCard}
                              key=${candidate.conversationId}
                              candidate=${{ ...candidate, globalMode: mode }}
                              mode=${modeFor(candidate)}
                              checked=${checked.has(candidate.conversationId)}
                              onCheck=${(on) => setChecked(candidate.conversationId, on)}
                              onMode=${(next) => setBotMode(candidate.conversationId, next)}
                          />`,
                      )}
                  </div>`
        }
    </div>`;
}

/** Collapsible section inside TemplateEditor so 200+ chips stay tucked away until needed. */
function TemplateSection({ title, summary, open, onToggle, children }) {
    return html`<div class="tg-editor-section">
        <button
            type="button"
            class="chip-set-cat-toggle tg-editor-section-head"
            aria-expanded=${open ? "true" : "false"}
            onClick=${onToggle}
        >
            <${Icon} name="chevron" size=${14} />
            <span class="chip-set-cat-name">${title}</span>
            <span class="tg-section-summary mono muted small">${summary}</span>
        </button>
        ${open && html`<div class="tg-editor-section-body">${children}</div>`}
    </div>`;
}

/** Shows only picked chips by default; tapping Adjust expands the full searchable ChipSet. */
function PickedChipDrawer({ title, info, items, onChange }) {
    const [open, setOpen] = useState(false);
    const picked = items.filter(({ on }) => on);

    if (open) {
        return html`<div class="tg-chip-drawer-open">
            <div class="tg-chip-drawer-bar">
                <button
                    type="button"
                    class="button small"
                    aria-expanded="true"
                    onClick=${() => setOpen(false)}
                >
                    Done (${picked.length}/${items.length})
                </button>
            </div>
            <${ChipSet} title=${title} info=${info} items=${items} onChange=${onChange} />
        </div>`;
    }

    return html`<div class="tg-chip-drawer">
        <div class="tg-chip-drawer-head">
            <span class="chip-set-title">${title}</span>
            ${info && html`<${InfoTip} label=${title}>${info}<//>`}
            <span class="chip-set-count">${picked.length}/${items.length}</span>
            <button
                type="button"
                class="button small tg-drawer-adjust"
                aria-expanded="false"
                aria-label=${`Edit ${title}`}
                onClick=${() => setOpen(true)}
            >
                ${picked.length > 0 ? "Adjust" : "Pick"}
            </button>
        </div>
        ${
            picked.length === 0
                ? html`<p class="muted small tg-drawer-empty">None selected.</p>`
                : html`<div class="chips">
                      ${picked.map(
                          (item) => html`<${ChipPick}
                              key=${item.key}
                              dataKey=${item.key}
                              label=${item.label ?? item.key}
                              on=${true}
                              onToggle=${() => onChange([item.key], false)}
                          >
                              ${item.note && html`<span class="chip-note">${item.note}</span>`}
                          <//>`,
                      )}
                  </div>`
        }
    </div>`;
}

function DeleteTemplateSubSheet({ entry, revision, onDeleted, onReload, onClose }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const followers = (entry.bots ?? []).filter((bot) => bot.mode === "follow");

    const confirmDelete = () => {
        setBusy(true);
        setError("");
        attempt(async () => {
            try {
                const next = await api(
                    `tool-templates/${encodeURIComponent(entry.id)}`,
                    { revision },
                    { method: "DELETE" },
                );

                notify("info", `Template “${entry.label ?? entry.id}” deleted.`);
                onDeleted(next);
            } catch (failure) {
                if (failure?.status !== 409) {
                    throw failure;
                }

                setError(failure.message);
                await onReload();
            }
        }).finally(() => setBusy(false));
    };

    const footer = html`<div class="sheet-actions">
        <button type="button" class="button small" disabled=${busy} onClick=${onClose}>
            Cancel
        </button>
        <button
            type="button"
            class="button small danger"
            disabled=${busy || followers.length > 0}
            onClick=${confirmDelete}
        >
            ${busy ? "Deleting…" : "Confirm delete"}
        </button>
    </div>`;

    return html`<${SubSheet}
        title=${`Delete ${entry.label ?? entry.id}`}
        footer=${footer}
        onClose=${onClose}
    >
        ${error && html`<p class="error small" role="alert">${error}</p>`}
        ${
            followers.length > 0
                ? html`<div class="tg-delete-blocked" data-part="delete-blocked-followers">
                      <p class="error-box small" role="alert">
                          ${followers.length} ${followers.length === 1 ? "bot still follows" : "bots still follow"}
                          ${" "}this template live (including archived bots). Detach each one
                          first; it keeps its current access.
                      </p>
                      <ul class="sheet-list tg-follower-list">
                          ${followers.map(
                              (bot) => html`<li key=${bot.conversationId} class="list-item">
                                  <span>${bot.name}</span>
                                  <span class="mono muted small">following</span>
                              </li>`,
                          )}
                      </ul>
                  </div>`
                : html`<p class="muted small">
                      Deleting <span class="mono">${entry.id}</span> removes it from
                      <span class="mono">tool-templates.yaml</span>. Compare-only bots keep their
                      own settings.
                  </p>`
        }
    <//>`;
}

function localEditorSummary(draft) {
    const excluded = draft.excludeTools.length;

    if (draft.allTools) {
        return `everything installed · ${excluded} excl`;
    }

    if (draft.tools === null) {
        return excluded > 0 ? `default tools − ${excluded} excl` : "default tools (grows)";
    }

    return `${draft.toolGroups.length}g · ${draft.tools.length}t · ${excluded} excl`;
}

function TemplateLocalEditor({ draft, catalogue, open, onToggle, change }) {
    const installed = new Map(
        (catalogue.installedLocal ?? []).map(({ name, optIn }) => [name, optIn]),
    );
    const outsideBuiltIns = new Set((catalogue.explicitOnly ?? []).map(({ name }) => name));
    const names = [
        ...new Set([...installed.keys(), ...(draft.tools ?? []), ...draft.excludeTools]),
    ].sort();

    const noteFor = (name) => {
        if (installed.get(name)) {
            return "opt-in";
        }

        return outsideBuiltIns.has(name) ? "not in built-in groups" : undefined;
    };

    const chips = (picked) =>
        names.map((name) => ({
            key: name,
            on: picked.includes(name),
            note: noteFor(name),
        }));
    const defaults = draft.tools === null;

    return html`<${TemplateSection}
        title="Local tools"
        summary=${localEditorSummary(draft)}
        open=${open}
        onToggle=${onToggle}
    >
        <${SwitchLine}
            label="Everything installed"
            info=${ALL_TOOLS_INFO}
            on=${Boolean(draft.allTools)}
            onChange=${(on) => change({ allTools: on })}
        />
        ${
            !draft.allTools &&
            html`<${SwitchLine}
            label="Default working tools"
            info=${DEFAULT_TOOLS_INFO}
            on=${defaults}
            onChange=${(on) => change(on ? { tools: null, toolGroups: [] } : { tools: [] })}
        />`
        }
        ${
            !draft.allTools &&
            !defaults &&
            html`<${ChipSet}
            title="Tool groups"
            items=${(catalogue.groups ?? []).map(({ id, label }) => ({
                key: id,
                label: label ?? id,
                on: draft.toolGroups.includes(id),
            }))}
            onChange=${(keys, on) => change({ toolGroups: toggle(draft.toolGroups, keys, on) })}
        />
        <${PickedChipDrawer}
            title="Tools"
            items=${chips(draft.tools)}
            onChange=${(keys, on) => change({ tools: toggle(draft.tools, keys, on) })}
        />`
        }
        <${PickedChipDrawer}
            title="Exclude"
            info="Removed from the local tool selection above."
            items=${chips(draft.excludeTools)}
            onChange=${(keys, on) => change({ excludeTools: toggle(draft.excludeTools, keys, on) })}
        />
    <//>`;
}

/** Each checked bot is its own write: say plainly which ones changed and which did not. */
function reportSaved(name, outcomes) {
    const applied = outcomes.filter(({ status }) => status === "applied");
    const missed = outcomes.filter(({ status }) => status !== "applied");

    const names = applied.map((bot) => bot.name).join(", ");

    notify("info", `Template “${name}” saved${names ? ` and applied to ${names}` : ""}.`);

    if (missed.length > 0) {
        const lines = missed.map((bot) => `${bot.name}: ${bot.status}. ${bot.reason ?? ""}`.trim());

        notify("warning", `Not applied to every bot. ${lines.join(" ")}`);
    }
}

const KIT_SKILL_MODES = [
    { id: "all", label: "Unchanged / all" },
    { id: "allow", label: "Only these" },
    { id: "deny", label: "All except" },
];

function parseSkillInput(raw) {
    return [
        ...new Set(
            String(raw ?? "")
                .split(/[\n,]/)
                .map((s) => s.trim())
                .filter(Boolean),
        ),
    ];
}

function TemplateSkillsSection({ draft, open, onToggle, change }) {
    const mode =
        draft.skills !== undefined ? "allow" : draft.excludeSkills !== undefined ? "deny" : "all";
    const list =
        mode === "allow"
            ? (draft.skills ?? [])
            : mode === "deny"
              ? (draft.excludeSkills ?? [])
              : [];
    const [text, setText] = useState(() => list.join(", "));
    const summary =
        mode === "allow"
            ? `Only ${list.length}`
            : mode === "deny"
              ? `All except ${list.length}`
              : "Unchanged / all";

    const switchMode = (next) => {
        if (next === "all") {
            setText("");
            change({ skills: undefined, excludeSkills: undefined });
        } else if (next === "allow") {
            const parsed = parseSkillInput(text);

            change({ skills: parsed, excludeSkills: undefined });
        } else {
            const parsed = parseSkillInput(text);

            change({ skills: undefined, excludeSkills: parsed });
        }
    };

    const onEditList = (value) => {
        setText(value);
        const parsed = parseSkillInput(value);

        if (mode === "allow") {
            change({ skills: parsed, excludeSkills: undefined });
        } else if (mode === "deny") {
            change({ skills: undefined, excludeSkills: parsed });
        }
    };

    return html`<${TemplateSection}
        title="Skills"
        summary=${summary}
        open=${open}
        onToggle=${onToggle}
    >
        <div class="segmented" role="radiogroup" aria-label="Kit skills mode">
            ${KIT_SKILL_MODES.map(
                (each) => html`<button
                    key=${each.id}
                    type="button"
                    role="radio"
                    class=${mode === each.id ? "on" : ""}
                    aria-checked=${String(mode === each.id)}
                    onClick=${() => switchMode(each.id)}
                >
                    ${each.label}
                </button>`,
            )}
        </div>
        ${
            mode !== "all" &&
            html`<label class="field">
                <span class="label">
                    ${mode === "allow" ? "Allowed skill names" : "Excluded skill names"}
                </span>
                <input
                    aria-label="Kit skill names"
                    placeholder="Comma-separated exact skill names"
                    value=${text}
                    onInput=${(event) => onEditList(event.currentTarget.value)}
                />
            </label>`
        }
    <//>`;
}

function TemplateEditor({ entry, catalogue, revision, onSaved, onReload, onCancel }) {
    const [draft, setDraft] = useState(() => structuredClone(entry.recipe));
    const [preview, setPreview] = useState(null);
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState("");
    const [conflict, setConflict] = useState(false);
    const [openSections, setOpenSections] = useState({});
    const [deleteOpen, setDeleteOpen] = useState(false);
    const [mode, setMode] = useState("delta");
    const [checked, setCheckedIds] = useState(() => new Set());
    const [botModes, setBotModes] = useState(() => new Map());
    const servers = (catalogue.recommended ?? []).filter(({ kind }) => kind === "mcp");
    const modeFor = (candidate) =>
        candidate.delta === undefined
            ? "replace"
            : (botModes.get(candidate.conversationId) ?? mode);
    const usable = (candidate) =>
        modeFor(candidate) === "replace" || candidate.delta.conflicts.length === 0;
    const picked = (preview?.candidates ?? []).filter(
        (candidate) => checked.has(candidate.conversationId) && usable(candidate),
    );
    const apply = {
        mode,
        setMode,
        modeFor,
        checked: new Set(picked.map(({ conversationId }) => conversationId)),
        setChecked: (id, on) =>
            setCheckedIds((current) => {
                const next = new Set(current);

                if (on) {
                    next.add(id);
                } else {
                    next.delete(id);
                }

                return next;
            }),
        setBotMode: (id, next) =>
            setBotModes((current) => {
                const copy = new Map(current);

                if (next === null) {
                    copy.delete(id);
                } else {
                    copy.set(id, next);
                }

                return copy;
            }),
    };

    const toggleSection = (key) =>
        setOpenSections((current) => ({ ...current, [key]: !current[key] }));

    const change = (patch) => {
        setDraft((current) => ({ ...current, ...patch }));
        setPreview(null);
        setConflict(false);
    };

    const run = (work) => {
        setBusy(true);
        setMessage("");
        attempt(work).finally(() => setBusy(false));
    };

    const previewDraft = () =>
        run(async () => {
            setConflict(false);
            setPreview(await api("tool-templates/preview", { id: entry.id, recipe: draft }));
        });

    const save = () =>
        run(async () => {
            try {
                const body = {
                    revision: preview.revision ?? revision,
                    recipe: preview.recipe,
                    bots: picked.map((candidate) => ({
                        conversationId: candidate.conversationId,
                        revision: candidate.revision,
                        mode: modeFor(candidate),
                    })),
                };
                const next = await api(`tool-templates/${encodeURIComponent(entry.id)}`, body, {
                    method: "PUT",
                });

                reportSaved(draft.label ?? entry.id, next.outcomes ?? []);
                onSaved(next);
            } catch (error) {
                if (error?.status !== 409) {
                    throw error;
                }

                // Keep the draft: reload the file and impact state, then require a fresh preview.
                setPreview(null);
                setConflict(true);
                setMessage(error.message);
                await onReload();
            }
        });

    const errors = preview?.errors ?? [];
    const growing = growsOnItsOwn(draft);
    const capEntries = Object.entries(BOT_CAPABILITIES);
    const activeCaps = capEntries
        .filter(([key]) => Boolean(draft.system[key]))
        .map(([, { label }]) => label);
    const capsSummary =
        activeCaps.length > 0 && activeCaps.length <= 2
            ? `${activeCaps.length}/${capEntries.length} · ${activeCaps.join(", ")}`
            : `${activeCaps.length}/${capEntries.length}`;
    const blocked = (preview?.followers?.length ?? 0) > 0;
    const botCount = `${picked.length} ${picked.length === 1 ? "bot" : "bots"}`;

    // While Preview or Save runs, the draft cannot change: a preview always matches what is saved.
    return html`<div class="tg-editor-wrap" data-template-id=${entry.id}>
        <div class="tg-card-head">
            <div class="tg-heading">
                <span class="tg-title">${draft.label ?? entry.id}</span>
                <code class="tg-id">${entry.id}</code>
                ${growing.length > 0 && html`<span class="chip warn">grows on its own</span>`}
            </div>
        </div>
        <form class="tg-form" onSubmit=${(event) => event.preventDefault()}>
            <fieldset class="tg-form" disabled=${busy}>
                <label class="field">
                    <span class="label">Label</span>
                    <input
                        aria-label="Template label"
                        maxlength="80"
                        value=${draft.label ?? ""}
                        onInput=${(event) =>
                            change({ label: event.currentTarget.value || undefined })}
                    />
                </label>
                <label class="field">
                    <span class="label">Description</span>
                    <input
                        aria-label="Template description"
                        maxlength="400"
                        value=${draft.description}
                        onInput=${(event) => change({ description: event.currentTarget.value })}
                    />
                </label>
                <div class="sheet-list tg-editor-sections">
                    <${TemplateLocalEditor}
                        draft=${draft}
                        catalogue=${catalogue}
                        open=${Boolean(openSections.local)}
                        onToggle=${() => toggleSection("local")}
                        change=${change}
                    />
                    ${servers.map(({ id, label, viaHub, glob, source, members }) => {
                        const server = source?.server ?? id.slice("mcp:".length);
                        const title = viaHub ? `${label ?? id} (via ${viaHub})` : (label ?? server);
                        const standingGrant = glob ?? server;
                        const allOn =
                            draft.mcp.includes(standingGrant) ||
                            (standingGrant !== server && draft.mcp.includes(server));
                        const count = members.filter(({ name }) =>
                            covered(draft.mcp, `${server}:${name}`),
                        ).length;
                        const serverSummary = `${count}/${members.length} on${allOn ? " (grows)" : ""}`;

                        return html`<${TemplateSection}
                            key=${id}
                            title=${title}
                            summary=${serverSummary}
                            open=${Boolean(openSections[id])}
                            onToggle=${() => toggleSection(id)}
                        >
                            ${
                                standingGrant !== undefined &&
                                html`<${SwitchLine}
                                    label=${`All tools from ${label ?? server}`}
                                    info="A standing grant: it grows on its own as tools are added."
                                    on=${allOn}
                                    onChange=${(on) =>
                                        change({ mcp: toggle(draft.mcp, [standingGrant], on) })}
                                />`
                            }
                            <${ChipSet}
                                title=${title}
                                collapsible=${true}
                                items=${groupMcpTools(members).map(({ tool, section }) => ({
                                    key: `${server}:${tool.name}`,
                                    label: tool.name,
                                    section,
                                    on: covered(draft.mcp, `${server}:${tool.name}`),
                                }))}
                                onChange=${(keys, on) =>
                                    change({ mcp: toggleMcpTools(draft.mcp, keys, on) })}
                            />
                        <//>`;
                    })}
                    <${TemplateSection}
                        title="Capabilities"
                        summary=${capsSummary}
                        open=${Boolean(openSections.capabilities)}
                        onToggle=${() => toggleSection("capabilities")}
                    >
                        ${capEntries.map(
                            ([key, { label, info }]) => html`<${SwitchLine}
                                key=${key}
                                label=${label}
                                info=${info}
                                on=${draft.system[key]}
                                onChange=${(on) =>
                                    change({ system: { ...draft.system, [key]: on } })}
                            />`,
                        )}
                    <//>
                    <${TemplateSkillsSection}
                        draft=${draft}
                        open=${Boolean(openSections.skills)}
                        onToggle=${() => toggleSection("skills")}
                        change=${change}
                    />
                </div>
                ${
                    growing.length > 0 &&
                    html`<p class="muted small">
                        <span class="chip warn">grows on its own</span>${" "}
                        <span class="mono">${growing.join(", ")}</span>
                    </p>`
                }
            </fieldset>
            ${
                preview?.changes &&
                html`<${RecipeChanges}
                    preview=${preview}
                    apply=${apply}
                    onDetached=${previewDraft}
                />`
            }
            <div class="sheet-danger">
                <button
                    type="button"
                    class="button small danger"
                    disabled=${busy}
                    onClick=${() => setDeleteOpen(true)}
                >
                    Delete template
                </button>
            </div>
            <div class="tg-editor-footer">
                ${
                    message &&
                    html`<div class="tg-footer-alert">
                        <p class="error small" role="alert">${message}</p>
                        ${
                            conflict &&
                            html`<button
                                type="button"
                                class="text-action"
                                disabled=${busy}
                                onClick=${previewDraft}
                            >
                                Refresh preview
                            </button>`
                        }
                    </div>`
                }
                ${errors.map(
                    ({ field, message: text }) =>
                        html`<p class="error small" role="alert">${field}: ${text}</p>`,
                )}
                ${
                    preview?.changes &&
                    html`<p class="muted small tg-footer-impact-note" role="status">
                        ${
                            blocked
                                ? "Detach the bots still following this template to save it."
                                : picked.length === 0
                                  ? "Only the template changes; no bot is updated."
                                  : `Updates ${botCount} once; others keep their tools.`
                        }
                    </p>`
                }
                <div class="sheet-actions">
                    <button class="button small" type="button" disabled=${busy} onClick=${onCancel}>
                        Cancel
                    </button>
                    <button
                        class="button small"
                        type="button"
                        disabled=${busy}
                        onClick=${previewDraft}
                    >
                        Preview
                    </button>
                    <button
                        class="button small primary"
                        type="button"
                        data-part="save-template"
                        disabled=${busy || !preview?.recipe || errors.length > 0 || blocked}
                        onClick=${save}
                    >
                        ${
                            picked.length === 0
                                ? "Save template only"
                                : `Save & apply to ${botCount}`
                        }
                    </button>
                </div>
            </div>
        </form>
        ${
            deleteOpen &&
            html`<${DeleteTemplateSubSheet}
                entry=${entry}
                revision=${revision}
                onDeleted=${onSaved}
                onReload=${onReload}
                onClose=${() => setDeleteOpen(false)}
            />`
        }
    </div>`;
}

function TemplateRow({ entry, catalogue, onEdit }) {
    const [open, setOpen] = useState(false);
    const summary = summarizeRecipe(entry.recipe, catalogue);
    const followers = (entry.bots ?? []).filter((bot) => bot.mode === "follow");
    const tagged = (entry.bots ?? []).filter((bot) => bot.mode !== "follow");
    const botNotes = [
        followers.length > 0
            ? `Still following live: ${followers.map(({ name }) => name).join(" · ")}`
            : null,
        tagged.length > 0 ? `Used by: ${tagged.map(({ name }) => name).join(" · ")}` : null,
    ].filter(Boolean);

    return html`<div class="tg-spec-row tg-settings-row" data-template-id=${entry.id}>
        <div class="tg-card-head">
            <div class="tg-heading">
                <span class="tg-title">${entry.label}</span>
                <code class="tg-id">${entry.id}</code>
                ${entry.grows.length > 0 && html`<span class="chip warn">grows on its own</span>`}
            </div>
            <button class="button small" type="button" onClick=${onEdit}>Edit</button>
        </div>
        ${entry.description && html`<p class="muted small tg-desc">${entry.description}</p>`}
        <${RecipeSpecLines} summary=${summary} />
        <div class="tg-settings-row-foot">
            <p class="muted small tg-meta">
                ${botNotes.length === 0 ? "No bot linked." : botNotes.join(" · ")}
            </p>
            <button
                type="button"
                class="tg-delta-toggle"
                aria-expanded=${open ? "true" : "false"}
                aria-label=${`${open ? "Hide" : "Show"} ${entry.label} details`}
                onClick=${() => setOpen((current) => !current)}
            >
                <span>${open ? "Hide recipe" : "Recipe"}</span>
                <${Icon} name="chevron" size=${13} />
            </button>
        </div>
        ${open && html`<${RecipeSpecDrawer} summary=${summary} />`}
    </div>`;
}

export function ToolTemplatesPage() {
    const [data, setData] = useState(null);
    const [catalogue, setCatalogue] = useState(null);
    const [editing, setEditing] = useState(() => store.state.settings?.templateId ?? null);
    const [seeding, setSeeding] = useState(false);
    const [seedError, setSeedError] = useState("");

    const load = () =>
        attempt(async () => {
            const [templates, groups] = await Promise.all([
                api("tool-templates"),
                api("tool-groups"),
            ]);

            setData(templates);
            setCatalogue(groups);
        });

    useEffect(() => {
        void load();
    }, []);

    if (data === null || catalogue === null) {
        return html`<p class="muted small" role="status">Loading tool templates…</p>`;
    }

    if (data.file.state === "missing") {
        const createStarter = () => {
            setSeeding(true);
            setSeedError("");
            attempt(async () => {
                try {
                    const next = await api("tool-templates/seed", {});

                    notify("info", "Starter tool templates created.");
                    setData(next);
                } catch (error) {
                    setSeedError(error?.message ?? "Could not create starter templates.");
                }
            }).finally(() => setSeeding(false));
        };

        return html`<div class="tg-page">
            <section class="tg-section" aria-label="Tool templates">
                <p class="muted small">No tool templates file yet.</p>
                ${seedError && html`<p class="error small" role="alert">${seedError}</p>`}
                <div>
                    <button
                        type="button"
                        class="button primary"
                        disabled=${seeding}
                        onClick=${createStarter}
                    >
                        ${seeding ? "Creating…" : "Create starter templates"}
                    </button>
                </div>
            </section>
        </div>`;
    }

    if (data.file.state !== "ok") {
        return html`<p class="muted small">${data.file.reason}</p>`;
    }

    const editingEntry =
        editing !== null ? data.templates.find((entry) => entry.id === editing) : null;

    return html`<div class="tg-page">
        <section class="tg-section" aria-label="Tool templates">
            ${
                !editingEntry &&
                html`<div class="tg-section-title">
                    <span class="label">Templates</span>
                    <span class="chip-set-count">${data.templates.length}</span>
                    <${InfoTip} label="Tool templates">
                        A template is a starting set of tools. Saving one updates only the bots you
                        check in its preview, once; nothing follows it afterwards.
                    <//>
                </div>`
            }
            ${
                !editingEntry &&
                data.legacy &&
                html`<p class="muted small" data-part="legacy-templates-notice" role="note">
                    Loaded from legacy <span class="mono">~/.agents/noid/tool-templates.yaml</span>
                    ${" "}(read-only). Move or copy it to
                    ${" "}<span class="mono">~/.agents/nadi/tool-templates.yaml</span> to edit
                    it.
                </p>`
            }
            ${
                editingEntry
                    ? html`<${TemplateEditor}
                          key=${editingEntry.id}
                          entry=${editingEntry}
                          catalogue=${catalogue}
                          revision=${data.revision}
                          onSaved=${(next) => {
                              setData(next);
                              setEditing(null);
                          }}
                          onReload=${load}
                          onCancel=${() => setEditing(null)}
                      />`
                    : html`<div class="sheet-list tg-spec-list">
                          ${data.templates.map(
                              (entry) => html`<${TemplateRow}
                                  key=${entry.id}
                                  entry=${entry}
                                  catalogue=${catalogue}
                                  onEdit=${() => setEditing(entry.id)}
                              />`,
                          )}
                      </div>`
            }
        </section>
    </div>`;
}
