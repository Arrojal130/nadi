// The Tools tab is an editor for the sheet's existing local and MCP drafts. Reading it never edits either.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ChipPick, InfoTip, SwitchLine } from "../../shell/controls.js";
import { api } from "../../sessions/stream/store.js";
import { html, Icon, Switch } from "../../shell/ui.js";
import {
    connectedMcpServers,
    covered,
    disconnectMcpServer,
    mcpDiff,
    mcpGrants,
    standingMcpGrant,
    toggleMcpTools,
} from "./recommend-fill.js";

const OTHER = { id: "other:local", label: "Other" };
const LOCK = "M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3";

/** Tool names owned by per-bot extensions (rendered in Edit bot → Extensions, not Tools). */
export function extensionToolNames(catalogue) {
    const names = new Set();

    for (const ext of catalogue?.botExtensions ?? []) {
        for (const tool of ext.tools ?? []) {
            names.add(tool.name);
        }
    }

    return names;
}

function localFamilies(catalogue) {
    const families = new Map();
    const groups = (catalogue?.groups ?? []).filter(({ builtIn }) => builtIn);

    for (const { id, label, tools } of groups) {
        const family = { id: `local:${id}`, label: label ?? id };

        for (const { name } of tools ?? []) {
            if (!families.has(name)) {
                families.set(name, family);
            }
        }
    }

    return families;
}

function mcpRowsByServer(catalogue, grants) {
    const byServer = new Map();

    for (const row of catalogue?.recommended ?? []) {
        if (row.kind !== "mcp") {
            continue;
        }

        for (const { server, name, exposure, access } of row.members ?? []) {
            const key = `${server}:${name}`;
            const inherited = standingMcpGrant(grants, key);
            const item = {
                key,
                server,
                name,
                family: {
                    id: row.id,
                    label: row.label,
                    ...(row.viaHub ? { viaHub: row.viaHub } : {}),
                },
                exposure,
                access: access ?? "write",
                inherited,
                on: covered(grants, key),
                excluded: grants.includes(`!${key}`),
                mcp: true,
            };
            const list = byServer.get(server);

            if (list) {
                list.push(item);
            } else {
                byServer.set(server, [item]);
            }
        }
    }

    return byServer;
}

function toggleMany(list, values, on) {
    const set = new Set(values);

    return on ? [...new Set([...list, ...values])] : list.filter((item) => !set.has(item));
}

function toggle(list, value, on) {
    return toggleMany(list, [value], on);
}

export function toggleLocal(local, model, row, on) {
    const { name, defaultOn } = row;

    if (local.usesDefaults && defaultOn) {
        return { excludeTools: toggle(local.excludeTools, name, !on) };
    }

    if (local.usesDefaults) {
        const defaults = model.allTools.filter((tool) => tool.defaultOn).map((tool) => tool.name);

        return {
            usesDefaults: false,
            explicitTools: toggle(defaults, name, true),
            toolGroups: [],
            excludeTools: toggle(local.excludeTools, name, false),
        };
    }

    const grouped = model.derived.has(name);

    return {
        explicitTools: on && grouped ? local.explicitTools : toggle(local.explicitTools, name, on),
        excludeTools: toggle(local.excludeTools, name, !on && grouped),
    };
}

/** Toggle all unlocked available local tools in one family atomically with toggleLocal semantics. */
export function toggleLocalBatch(local, model, familyRows, on) {
    const unlocked = familyRows.filter((row) => row.available !== false);

    if (unlocked.length === 0) {
        return {};
    }

    const names = unlocked.map(({ name }) => name);

    if (local.usesDefaults) {
        if (!on) {
            return {
                excludeTools: toggleMany(
                    local.excludeTools,
                    unlocked.filter((row) => row.defaultOn).map((row) => row.name),
                    true,
                ),
            };
        }

        if (unlocked.every((row) => row.defaultOn)) {
            return { excludeTools: toggleMany(local.excludeTools, names, false) };
        }

        const defaults = model.allTools.filter((tool) => tool.defaultOn).map((tool) => tool.name);

        return {
            usesDefaults: false,
            explicitTools: toggleMany(defaults, names, true),
            toolGroups: [],
            excludeTools: toggleMany(local.excludeTools, names, false),
        };
    }

    let explicitTools = local.explicitTools;
    let excludeTools = local.excludeTools;

    for (const { name } of unlocked) {
        const grouped = model.derived.has(name);

        if (!(on && grouped)) {
            explicitTools = toggle(explicitTools, name, on);
        }

        excludeTools = toggle(excludeTools, name, !on && grouped);
    }

    return { explicitTools, excludeTools };
}

/** Toggle one family without changing its standing grants. */
export function toggleMcpBatch(grants, familyRows, on) {
    return toggleMcpTools(
        grants,
        familyRows.map(({ key }) => key),
        on,
    );
}

/** Set an MCP subgroup to read-only: enable all read tools and disable all write tools. */
export function setMcpReadOnly(grants, familyRows) {
    const readKeys = familyRows.filter((row) => row.access === "read").map(({ key }) => key);
    const writeKeys = familyRows.filter((row) => row.access !== "read").map(({ key }) => key);
    const withReads = readKeys.length > 0 ? toggleMcpTools(grants, readKeys, true) : grants;

    return writeKeys.length > 0 ? toggleMcpTools(withReads, writeKeys, false) : withReads;
}

function useBlockers(botId, draft) {
    const [diagnosis, setDiagnosis] = useState({});

    useEffect(() => {
        let current = true;

        api(`bots/${botId}/tools/diagnose?picker=1`).then(
            ({ blockers }) => {
                if (current) {
                    setDiagnosis({ botId, blockers });
                }
            },
            () => {
                if (current) {
                    setDiagnosis({ botId, failed: true });
                }
            },
        );

        return () => {
            current = false;
        };
    }, [botId, draft]);

    return diagnosis.botId === botId ? diagnosis : {};
}

/** One-shot: copies a template's exact names into the draft. Nothing follows the template afterwards. */
function TemplateApplyPicker({ entries, applied, disabled, onApply }) {
    const label = entries.find(({ id }) => id === applied)?.label;

    return html`<select
        aria-label="Apply template"
        value=""
        disabled=${disabled || entries.length === 0}
        onChange=${(event) => {
            const id = event.currentTarget.value;

            event.currentTarget.value = "";

            if (id) {
                onApply(id);
            }
        }}
    >
        <option value="">${label ? `Applied ${label} · apply another…` : "Apply template…"}</option>
        ${entries.map(
            ({ id, label: name }) => html`<option key=${id} value=${id}>${name ?? id}</option>`,
        )}
    </select>`;
}

function localGrant(local, model, name, available) {
    if (model.excludedSet.has(name)) {
        return -1;
    }

    return Number(
        model.effectiveOn(name, available) ||
            (!local.usesDefaults && !available && local.explicitTools.includes(name)),
    );
}

// Count local grant changes (including dormant picks/exclusions) and native MCP entries,
// even if a server, glob, or exact grant has no visible members today.
export function toolExceptions({
    local,
    model,
    baseline,
    baselineModel,
    grants,
    baselineGrants,
    localUnknown,
}) {
    const result = { added: 0, removed: 0 };
    const tools = new Map(
        [...model.allTools, ...baselineModel.allTools].map((row) => [row.name, row.available]),
    );

    if (!localUnknown) {
        for (const [name, available] of tools) {
            const before = localGrant(baseline, baselineModel, name, available);
            const after = localGrant(local, model, name, available);

            if (after > before) {
                result.added++;
            } else if (after < before) {
                result.removed++;
            }
        }
    }

    const mcp = mcpDiff({
        added: grants.filter((grant) => !baselineGrants.includes(grant)),
        removed: baselineGrants.filter((grant) => !grants.includes(grant)),
    });

    return {
        local: result,
        mcp: {
            added: mcp.grantsAdded.length + mcp.deniesRemoved.length,
            removed: mcp.grantsRemoved.length + mcp.deniesAdded.length,
        },
    };
}

/** Unsaved tool changes against the bot's saved settings, and the one-shot template copy. */
function PresetBar({ preset }) {
    const { local, mcp } = preset.exceptions;
    const added = local.added + mcp.added;
    const removed = local.removed + mcp.removed;

    return html`<div class="bot-tools-preset">
        <div class="field">
            <span class="label">Template</span>
            <${TemplateApplyPicker} ...${preset} />
        </div>
        <div class="bot-tools-exceptions">
            <output class="muted small" data-part="exceptions" aria-live="polite">
                Unsaved <span class="mono">+${added} −${removed}</span>
            </output>
            <button
                type="button"
                class="button small"
                disabled=${!preset.canUndo}
                onClick=${preset.onUndo}
            >
                Undo
            </button>
        </div>
    </div>`;
}

function ToolGrantRow({ row, blocker, onChange, pinsDefaults, pending, editGrant }) {
    const unavailable = row.available === false;
    const reason = blocker ?? (unavailable ? "Not available for this bot." : undefined);

    const locked = Boolean(pending);

    return html`<div class="bot-tool-grant" data-tool-grant=${row.key} tabindex="-1">
        <${SwitchLine}
            label=${row.name}
            on=${row.on}
            disabled=${locked}
            onChange=${onChange}
        />
        ${
            row.mcp &&
            html`<div class="muted small">
                ${row.family.label}${row.family.viaHub ? ` · via ${row.family.viaHub}` : ""} ·
                ${row.access === "read" ? "read" : "write"} · ${row.exposure}
            </div>`
        }
        ${
            reason &&
            html`<div class="bot-tool-lock muted small" data-part="tool-blocker">
            <${Icon} path=${LOCK} size=${13} />${reason}
        </div>`
        }
        ${
            row.inherited &&
            html`<div class="bot-tool-lock muted small">
            <div>
                <button type="button" class="text-action" onClick=${() => editGrant(row.inherited)}>
                    Edit grant <code>${row.inherited}</code>
                </button>
                ${row.excluded && html`<span class="muted small"> · Excluded</span>`}
            </div>
        </div>`
        }
        ${pinsDefaults && !locked && !unavailable && html`<div class="muted small">Off by default. Turning on pins the current tool list.</div>`}
    </div>`;
}

function groupRowsByFamily(rows, families) {
    const byFamily = new Map();

    for (const row of rows) {
        const list = byFamily.get(row.family.id);

        if (list) {
            list.push(row);
        } else {
            byFamily.set(row.family.id, [row]);
        }
    }

    const ordered = [];

    for (const item of families) {
        const grouped = byFamily.get(item.id);

        if (grouped) {
            ordered.push({ ...item, rows: grouped });
            byFamily.delete(item.id);
        }
    }

    for (const [id, grouped] of byFamily) {
        ordered.push({ ...grouped[0].family, id, rows: grouped });
    }

    return ordered;
}

function ToolFamilyHead({
    group,
    pending,
    groupsUnknown,
    collapsed,
    onToggleFold,
    onToggle,
    onReadOnly,
}) {
    const isMcp = group.rows.some((row) => row.mcp);
    const toggleable = group.rows.filter((row) => row.available !== false);
    const onCount = group.rows.filter((row) => row.on).length;
    const allOn =
        toggleable.length > 0
            ? toggleable.every((row) => row.on)
            : group.rows.every((row) => row.on);
    const disabled = pending || (!isMcp && groupsUnknown) || toggleable.length === 0;
    const readRows = isMcp ? group.rows.filter((row) => row.access === "read") : [];
    const writeRows = isMcp ? group.rows.filter((row) => row.access !== "read") : [];
    const isMixedMcp = isMcp && readRows.length > 0 && writeRows.length > 0;
    const isReadOnlyOn =
        isMixedMcp && readRows.every((row) => row.on) && writeRows.every((row) => !row.on);

    return html`<div class="bot-tool-family-head" data-tool-family=${group.id}>
        <button
            type="button"
            class="bot-tool-family-toggle"
            aria-expanded=${String(!collapsed)}
            aria-label=${`${collapsed ? "Expand" : "Collapse"} ${group.label}`}
            onClick=${onToggleFold}
        >
            <${Icon} name=${collapsed ? "chevron" : "down"} size=${13} />
            <span class="bot-tool-family-label">${group.label}</span>
            <span class="bot-tool-family-count">${onCount}/${group.rows.length}</span>
        </button>
        <div class="row-actions">
            ${
                isMixedMcp &&
                html`<button
                    type="button"
                    class=${`chip${isReadOnlyOn ? " on" : ""}`}
                    data-part="mcp-read-only"
                    aria-pressed=${String(isReadOnlyOn)}
                    disabled=${disabled}
                    onClick=${() => onReadOnly(group.rows)}
                >
                    Read only
                </button>`
            }
            <${Switch}
                on=${allOn}
                disabled=${disabled}
                label=${`Toggle all tools in ${group.label}`}
                onChange=${() => onToggle(group.rows, !allOn)}
            />
        </div>
    </div>`;
}

function ToolGrantRows({
    rows,
    families,
    diagnosis,
    onChange,
    onToggleFamily,
    onReadOnlyFamily,
    usesDefaults,
    pending,
    groupsUnknown,
    searching,
    editGrant,
    defaultFolded = true,
}) {
    const [toggled, setToggled] = useState({});

    if (rows.length === 0) {
        return null;
    }

    const groups = groupRowsByFamily(rows, families);

    return html`<div class="sheet-list" aria-label="Tool grants">
        ${groups.flatMap((group) => {
            const isOpen =
                searching ||
                (Object.hasOwn(toggled, group.id) ? toggled[group.id] : !defaultFolded);
            const isFolded = !isOpen;

            return [
                html`<${ToolFamilyHead}
                    key=${`head:${group.id}`}
                    group=${group}
                    pending=${pending}
                    groupsUnknown=${groupsUnknown}
                    collapsed=${isFolded}
                    onToggleFold=${() => setToggled((prev) => ({ ...prev, [group.id]: isFolded }))}
                    onToggle=${onToggleFamily}
                    onReadOnly=${onReadOnlyFamily}
                />`,
                ...(isFolded
                    ? []
                    : group.rows.map(
                          (row) => html`<${ToolGrantRow}
                              key=${row.key}
                              row=${row}
                              blocker=${Object.hasOwn(diagnosis, row.key) ? diagnosis[row.key] : undefined}
                              pending=${pending || (!row.mcp && groupsUnknown)}
                              editGrant=${editGrant}
                              pinsDefaults=${usesDefaults && !row.mcp && !row.defaultOn}
                              onChange=${(on) => onChange(row, on)}
                          />`,
                      )),
            ];
        })}
    </div>`;
}

/** System capability categories rendered above Local tools in the same collapsible row grammar. */
function SystemCapabilityRows({ core, capabilities, needle, onToggleSystem, pending }) {
    const [open, setOpen] = useState({});
    const saved = core.toolsView?.profileDefaults?.system ?? core.toolsView?.system ?? {};
    const effective = { ...saved, ...core.systemTouched };
    const permTools = new Map();

    for (const row of core.catalogue?.recommended ?? []) {
        if (row.kind === "permission") {
            for (const member of row.members ?? []) {
                if (member.key) {
                    permTools.set(member.key, member.tools ?? []);
                }
            }
        }
    }

    const entries = Object.entries(capabilities ?? {})
        .map(([key, meta]) => {
            const tools = permTools.get(key) ?? [];

            return { key, ...meta, tools, on: Boolean(effective[key]) };
        })
        .filter(({ key, label, tools }) => {
            if (!needle) {
                return true;
            }

            return (
                label.toLowerCase().includes(needle) ||
                key.toLowerCase().includes(needle) ||
                tools.some((name) => name.toLowerCase().includes(needle))
            );
        });

    if (entries.length === 0) {
        return null;
    }

    return html`<div class="bot-tools-section" data-part="bot-capabilities">
        <div class="bot-section-kicker-row">
            <span class="bot-section-kicker label-info">
                <span>System capabilities</span>
                <${InfoTip} label="System capabilities">
                    System-level tool categories granted explicitly by the owner (never auto-equipped).
                    Session tools acts as owner on host sessions.${
                        core.toolsView?.fileCapabilities?.length > 0
                            ? ` Named in the file: ${core.toolsView.fileCapabilities.join(", ")}.`
                            : ""
                    }
                <//>
            </span>
        </div>
        <div class="sheet-list" aria-label="System capabilities">
            ${entries.flatMap(({ key, label, info, tools, on }) => {
                const isOpen = needle !== "" || Boolean(open[key]);
                const disabled = pending || (key === "desktop" && !core.toolsView?.computer);
                const count = tools.length > 0 ? `${on ? tools.length : 0}/${tools.length}` : "";

                return [
                    html`<div
                        key=${`sys:${key}`}
                        class="bot-tool-family-head"
                        data-system-capability=${key}
                    >
                        <button
                            type="button"
                            class="bot-tool-family-toggle"
                            aria-expanded=${String(isOpen)}
                            title=${info}
                            onClick=${() => setOpen((prev) => ({ ...prev, [key]: !isOpen }))}
                        >
                            <${Icon} name=${isOpen ? "down" : "chevron"} size=${13} />
                            <span class="bot-tool-family-label">${label}</span>
                            <span class="bot-sys-badge">
                                <${Icon} name="shield" size=${11} />system
                            </span>
                            ${count && html`<span class="bot-tool-family-count">${count}</span>`}
                        </button>
                        <${Switch}
                            on=${on}
                            disabled=${disabled}
                            label=${label}
                            onChange=${() => onToggleSystem(key, !on)}
                        />
                    </div>`,
                    ...(isOpen && tools.length > 0
                        ? tools.map(
                              (toolName) => html`<div
                                  key=${`sys:${key}:${toolName}`}
                                  class="bot-tool-grant bot-sys-member"
                              >
                                  <span class="mono small">${toolName}</span>
                                  <span class="muted small">${on ? "on" : "off"}</span>
                              </div>`,
                          )
                        : []),
                ];
            })}
        </div>
    </div>`;
}

function matches(row, needle) {
    if (!needle) {
        return true;
    }

    return [row.name, row.family.label, row.key].some((value) =>
        value.toLowerCase().includes(needle),
    );
}

function localGrantRow(tool, local, model, family) {
    const on = localGrant(local, model, tool.name, tool.available) === 1;

    return { ...tool, key: tool.name, family: family ?? OTHER, on };
}

function reveal(node) {
    node?.focus({ preventScroll: true });
    node?.scrollIntoView({ block: "center" });
}

function selectGrantLine(editor, grant) {
    let offset = 0;

    for (const line of editor.value.split("\n")) {
        if (mcpGrants(line, [grant]).includes(grant)) {
            editor.setSelectionRange(offset, offset + line.length);

            return;
        }

        offset += line.length + 1;
    }
}

export function BotGrantScreen({
    botId,
    core,
    preset,
    model,
    editorRef,
    capabilities = null,
    onToggleSystem,
    renderAdvanced,
    onUpdateLocal,
    onUpdateMcp,
    busy,
}) {
    const [search, setSearch] = useState("");
    const [advancedOpen, setAdvancedOpen] = useState(false);
    const [jump, setJump] = useState(null);
    const [manualServers, setManualServers] = useState(() => new Set());
    const [connectMenuOpen, setConnectMenuOpen] = useState(false);
    const { toolsView: draft, local, catalogue, mcpState } = core;
    const diagnosis = useBlockers(botId, draft);
    const savedMcp = draft.profileDefaults?.mcpGrants ?? draft.mcp.grants;
    const grants = useMemo(
        () => mcpGrants(mcpState.text, mcpState.seedGrants ?? savedMcp),
        [mcpState.text, mcpState.seedGrants, savedMcp],
    );
    const { localRows, localFamiliesList, mcpByServer, allMcpServers } = useMemo(() => {
        const extNames = extensionToolNames(catalogue);
        const familyByTool = localFamilies(catalogue);
        const locals = model.allTools
            .filter((tool) => !extNames.has(tool.name))
            .map((tool) => localGrantRow(tool, local, model, familyByTool.get(tool.name)));
        const byServer = mcpRowsByServer(catalogue, grants);

        return {
            localRows: locals,
            localFamiliesList: [
                ...new Map(locals.map(({ family }) => [family.id, family])).values(),
            ],
            mcpByServer: byServer,
            allMcpServers: [...byServer.keys()].sort((a, b) => a.localeCompare(b, "en")),
        };
    }, [catalogue, model, local, grants]);

    const connectedSet = useMemo(() => {
        const fromGrants = connectedMcpServers(grants);
        const result = new Set([...fromGrants, ...manualServers]);

        return result;
    }, [grants, manualServers]);

    const connectedServers = allMcpServers.filter((name) => connectedSet.has(name));
    const disconnectedServers = allMcpServers.filter((name) => !connectedSet.has(name));
    const needle = search.trim().toLowerCase();
    const shownLocal = localRows.filter((row) => matches(row, needle));

    const onChange = (row, on) => {
        if (row.mcp) {
            onUpdateMcp(toggleMcpBatch(grants, [row], on).join("\n"));
        } else {
            onUpdateLocal(toggleLocal(local, model, row, on));
        }
    };

    const onToggleFamily = (familyRows, on) => {
        if (familyRows.some((row) => row.mcp)) {
            onUpdateMcp(toggleMcpBatch(grants, familyRows, on).join("\n"));
        } else {
            onUpdateLocal(toggleLocalBatch(local, model, familyRows, on));
        }
    };

    const onReadOnlyFamily = (familyRows) => {
        onUpdateMcp(setMcpReadOnly(grants, familyRows).join("\n"));
    };

    const connectServer = (serverName) => {
        setManualServers((prev) => new Set([...prev, serverName]));
    };

    const disconnectServer = (serverName) => {
        setManualServers((prev) => {
            const next = new Set(prev);

            next.delete(serverName);

            return next;
        });
        const next = disconnectMcpServer(
            mcpState.text,
            serverName,
            mcpState.seedGrants ?? savedMcp,
        );

        if (next.edited) {
            onUpdateMcp(next.text);
        }
    };

    const openEditor = (target) => {
        setAdvancedOpen(true);
        setJump(target);
    };

    const openTool = (tool, kind) => {
        const allVisibleRows = [
            ...localRows,
            ...connectedServers.flatMap((srv) => mcpByServer.get(srv) ?? []),
        ];

        if (!allVisibleRows.some(({ key }) => key === tool)) {
            if (kind !== "bot_mcp") {
                const caps = editorRef.current
                    ?.closest("fieldset")
                    ?.querySelector('[data-part="bot-capabilities"]');

                if (caps) {
                    reveal(caps);

                    return;
                }
            }

            openEditor({
                part: kind === "bot_mcp" ? "mcp-grant-editor" : "bot-capabilities",
                tool,
            });

            return;
        }

        setSearch(tool);
        setAdvancedOpen(false);
        setJump(null);
        requestAnimationFrame(() => {
            const row = editorRef.current
                ?.closest("fieldset")
                ?.querySelector(`[data-tool-grant="${CSS.escape(tool)}"]`);

            reveal(row?.querySelector('[role="switch"]:enabled') ?? row);
        });
    };

    // A legacy live follower's tools change only through its Detach card.
    const pending = preset.following;
    const anyMcpShown = connectedServers.some((srv) =>
        (mcpByServer.get(srv) ?? []).some((row) => matches(row, needle)),
    );

    return html`<fieldset class="bot-tab-body" disabled=${busy}>
        <label class="search">
            <${Icon} name="search" size=${14} />
            <input
                type="search"
                aria-label="Search tools"
                placeholder="Search system, local & connected MCP tools"
                ref=${editorRef}
                value=${search}
                onInput=${(event) => setSearch(event.currentTarget.value)}
            />
        </label>
        <${PresetBar} preset=${preset} />
        ${preset.notice}
        ${
            catalogue === null &&
            html`<p class="muted small" role="status">
                Tool groups unavailable.${preset.localUnknown ? " Local changes aren't counted yet." : ""}
                <button
                    type="button"
                    class="text-action"
                    data-part="retry-tool-groups"
                    onClick=${core.retryCatalogue}
                >
                    Retry tool groups
                </button>
            </p>`
        }
        ${
            diagnosis.failed &&
            html`<p class="muted small" role="status">Could not check tool availability.</p>`
        }
        <${SystemCapabilityRows}
            core=${core}
            capabilities=${capabilities}
            needle=${needle}
            onToggleSystem=${onToggleSystem}
            pending=${pending}
        />
        ${
            shownLocal.length > 0 &&
            html`<div class="bot-tools-section">
                <div class="bot-section-kicker-row">
                    <span class="bot-section-kicker">Local tools</span>
                </div>
                <${ToolGrantRows}
                    rows=${shownLocal}
                    families=${localFamiliesList}
                    diagnosis=${diagnosis.blockers ?? {}}
                    usesDefaults=${local.usesDefaults}
                    onChange=${onChange}
                    onToggleFamily=${onToggleFamily}
                    onReadOnlyFamily=${onReadOnlyFamily}
                    searching=${needle.length > 0}
                    pending=${pending}
                    groupsUnknown=${catalogue === null && local.toolGroups.length > 0}
                    editGrant=${(grant) => openEditor({ part: "mcp-grant-editor", grant })}
                />
            </div>`
        }
        ${
            allMcpServers.length > 0 &&
            html`<div class="bot-mcp-connect-card" data-part="connected-mcp-servers">
                <div class="bot-section-kicker-row">
                    <span class="bot-section-kicker">Connected MCP servers</span>
                    ${
                        disconnectedServers.length > 0 &&
                        html`<button
                            type="button"
                            class="text-action"
                            onClick=${() => setConnectMenuOpen((open) => !open)}
                        >
                            ${connectMenuOpen ? "Done" : `+ Connect (${disconnectedServers.length})`}
                        </button>`
                    }
                </div>
                <div class="chips">
                    ${
                        connectedServers.length === 0
                            ? html`<span class="muted small">No MCP servers connected to this bot.</span>`
                            : connectedServers.map(
                                  (srv) => html`<${ChipPick}
                                      key=${srv}
                                      dataKey=${`mcp-srv:${srv}`}
                                      label=${srv}
                                      on=${true}
                                      disabled=${pending}
                                      onToggle=${() => disconnectServer(srv)}
                                  />`,
                              )
                    }
                </div>
                ${
                    connectMenuOpen &&
                    disconnectedServers.length > 0 &&
                    html`<div class="chips bot-mcp-connect-pool">
                        ${disconnectedServers.map(
                            (srv) => html`<${ChipPick}
                                key=${srv}
                                dataKey=${`mcp-connect:${srv}`}
                                label=${`+ ${srv}`}
                                on=${false}
                                disabled=${pending}
                                onToggle=${() => connectServer(srv)}
                            />`,
                        )}
                    </div>`
                }
            </div>`
        }
        ${connectedServers.map((srv) => {
            const srvRows = (mcpByServer.get(srv) ?? []).filter((row) => matches(row, needle));

            if (srvRows.length === 0) {
                return null;
            }

            const srvFamilies = [
                ...new Map(srvRows.map(({ family }) => [family.id, family])).values(),
            ];

            return html`<div key=${`mcp:${srv}`} class="bot-tools-section" data-mcp-server=${srv}>
                <div class="bot-section-kicker-row">
                    <span class="bot-section-kicker mono">MCP · ${srv}</span>
                    <button
                        type="button"
                        class="text-action"
                        disabled=${pending}
                        onClick=${() => disconnectServer(srv)}
                    >
                        Disconnect
                    </button>
                </div>
                <${ToolGrantRows}
                    rows=${srvRows}
                    families=${srvFamilies}
                    diagnosis=${diagnosis.blockers ?? {}}
                    usesDefaults=${local.usesDefaults}
                    onChange=${onChange}
                    onToggleFamily=${onToggleFamily}
                    onReadOnlyFamily=${onReadOnlyFamily}
                    searching=${needle.length > 0}
                    pending=${pending}
                    groupsUnknown=${false}
                    editGrant=${(grant) => openEditor({ part: "mcp-grant-editor", grant })}
                />
            </div>`;
        })}
        ${
            needle.length > 0 &&
            shownLocal.length === 0 &&
            !anyMcpShown &&
            html`<p class="muted small" role="status">No matching tools</p>`
        }
        <div class="chip-set-cat-head">
            <button
                class="chip-set-cat-toggle"
                data-part="bot-tools-advanced"
                type="button"
                aria-expanded=${String(advancedOpen)}
                onClick=${() => {
                    setAdvancedOpen(!advancedOpen);
                    setJump(null);
                }}
            >
                <${Icon} name="chevron" size=${14} />Advanced
            </button>
        </div>
        ${advancedOpen && renderAdvanced(openTool, jump, () => setJump(null))}
    </fieldset>`;
}

export function BotToolAdvanced({
    botId,
    bot,
    core,
    chatId,
    dirty,
    fileKeys,
    model,
    openTool,
    jump,
    onJumpDone,
    views,
    followDiagnosisAction,
}) {
    const { Defaults, Diagnose } = views;
    const [diagnoseOpen, setDiagnoseOpen] = useState(false);
    const diagnoseRef = useRef(null);

    useEffect(() => {
        if (!jump) {
            return;
        }

        const frame = requestAnimationFrame(() => {
            const panel = diagnoseRef.current?.closest("fieldset");
            const pick = jump.tool && panel?.querySelector(`[data-key="${CSS.escape(jump.tool)}"]`);
            const editor = pick || panel?.querySelector(`[data-part="${jump.part}"]`);

            reveal(editor);

            if (jump.grant && editor) {
                selectGrantLine(editor, jump.grant);
            }

            onJumpDone();
        });

        return () => cancelAnimationFrame(frame);
    }, [jump]);

    const diagnoseAction = (action, tool) => {
        setDiagnoseOpen(false);
        followDiagnosisAction(action, botId, () => {
            openTool(tool, action.kind);
        });
    };

    return html`
        <button
            type="button"
            class="button small wide"
            data-part="diagnose-trigger"
            ref=${diagnoseRef}
            onClick=${() => setDiagnoseOpen(true)}
        >
            <${Icon} name="search" size=${14} />Why isn't a tool available?
        </button>
        <${Defaults}
            botId=${botId}
            bot=${bot}
            core=${core}
            fileKeys=${fileKeys}
            model=${model}
            jumpTool=${jump?.tool}
        />
        ${
            diagnoseOpen &&
            html`<${Diagnose}
                botId=${botId}
                chatId=${chatId}
                returnFocusTo=${diagnoseRef}
                onClose=${() => setDiagnoseOpen(false)}
                onAction=${diagnoseAction}
                dirty=${dirty}
            />`
        }
    `;
}

const CAPABILITY_LINKS = {
    bot_tools: "Edit bot tools",
    extensions: "Open Extensions",
    new_chat: "Open private chat",
};

/** Read-only rows shared between the existing diagnosis and Group details. */
export function RoomCapabilities({ path, onAction, dirty }) {
    const [result, setResult] = useState(null);

    useEffect(() => {
        let current = true;

        api(path).then(
            (data) => current && setResult({ path, ...data }),
            () => current && setResult({ path, error: true }),
        );

        return () => {
            current = false;
        };
    }, [path]);

    if (result?.path !== path) {
        return html`<p class="muted small" role="status">Checking capabilities…</p>`;
    }

    if (result.error) {
        return html`<p class="error small" role="alert">Could not check capabilities.</p>`;
    }

    return html`<div class="sheet-list tg-diag-list" data-part="room-capabilities">
        ${result.initial && html`<p class="muted small">Before the first turn, based on the bot’s current settings.</p>`}
        ${result.capabilities.map(
            ({ label, tool, status, reason, action }) => html`
            <div class="tg-diag-row" key=${tool}>
                <div class="tg-diag-head">
                    <strong>${label}</strong><span class="muted small">${status}</span>
                </div>
                ${reason && html`<p class="muted small tg-diag-reason">${reason}</p>`}
                <button
                    type="button"
                    class="text-action"
                    disabled=${dirty && action !== "bot_tools"}
                    onClick=${() => onAction(action, tool, result.anchor)}
                >
                    ${CAPABILITY_LINKS[action]}
                </button>
            </div>
        `,
        )}
    </div>`;
}
