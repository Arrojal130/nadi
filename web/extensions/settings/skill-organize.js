// Settings → Skills → Organize (v3, Choice C): pick a root, inspect/edit the nested category tree on Launch,
// triage doubtful and flagged up-move picks beside the live depth 1–3 resulting tree, review the collapsed-diff
// inline changeset ledger, and commit once with git (with Undo).
// Routes live on `/api/x/nadi-skill-organize/…`; Apply sends only the exact previewed draft + fingerprint, late
// previews are dropped, double-taps lock, and roots outside git never show Apply.
import { useEffect, useRef, useState } from "preact/hooks";
import { InfoTip, SubSheet, SwitchLine } from "../../shell/controls.js";
import { api, closeSettings } from "../../sessions/stream/store.js";
import { copyText, html, Icon } from "../../shell/ui.js";

const ROUTE = "x/nadi-skill-organize";
const ROUTERS = "routers";
const SURE = 0.6;
const INLINE_MOVES_LIMIT = 8;
const SEGMENT_RE = /^[a-z0-9][a-z0-9-]*$/;
const DEFAULT_LIMITS = { depth: 3, segment: 40, saved: 40 };

const baseName = (id) => id.slice(id.lastIndexOf("/") + 1);
const folderOf = (id) => (id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : "");
const destination = (id, choice) => (choice?.to ? `${choice.to}/${baseName(id)}` : id);
const moving = (id, choice) => destination(id, choice) !== id;
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

function isStrictCategoryId(id, limits = DEFAULT_LIMITS) {
    if (typeof id !== "string" || id === "" || id === "other") {
        return false;
    }

    const parts = id.split("/");

    if (parts.length > limits.depth || parts[0] === ROUTERS) {
        return false;
    }

    return parts.every((part) => part.length <= limits.segment && SEGMENT_RE.test(part));
}

function nonTargetReason(cat, limits = DEFAULT_LIMITS) {
    const parts = cat.id.split("/");

    if (parts.some((part) => part === "" || part.startsWith("."))) {
        return "dot name";
    }

    if (parts.length > limits.depth) {
        return `>${limits.depth} levels`;
    }

    if (cat.id === "other" || parts[0] === ROUTERS) {
        return "reserved";
    }

    if (!cat.existing && !isStrictCategoryId(cat.id, limits)) {
        return "invalid name";
    }

    return null;
}

const isMoveTarget = (cat, limits = DEFAULT_LIMITS) => nonTargetReason(cat, limits) === null;

function isUpMove(skillId, targetPath) {
    const folder = folderOf(skillId);

    return folder !== "" && targetPath !== "" && folder.startsWith(`${targetPath}/`);
}

function rootSourceLabel(root) {
    if (root.source === "bot" && root.bot) {
        return `bot: ${root.bot}`;
    }

    if (root.source === "repo" && root.bot) {
        return `repo · ${root.bot}`;
    }

    return root.source ?? "";
}

function previewOnlyText(root) {
    if (!root?.reason) {
        return "Preview only: not a git repository.";
    }

    return /^preview only/i.test(root.reason) ? root.reason : `Preview only: ${root.reason}`;
}

/** Rows the owner decides on first: unsure, `other`, flagged up-moves, pending, or router candidates. */
const needsLook = (row) =>
    row.pending !== undefined ||
    row.flag !== undefined ||
    row.up === true ||
    row.routerSuggested === true;

/** Initial draft: sure non-kept, non-up rows go to their valid target; everything else stays put. */
function draftFrom(rows, targetIds) {
    const draft = {};

    for (const row of rows) {
        const moveDefault =
            !needsLook(row) &&
            row.kept !== true &&
            row.category &&
            row.category !== "other" &&
            (!targetIds || targetIds.has(row.category));

        draft[row.skill] = moveDefault ? { to: row.category } : {};
    }

    return draft;
}

/** Route payload: only skills that move or get the router mark, in a stable key order. */
function draftBody(draft) {
    const skills = {};

    for (const id of Object.keys(draft).sort()) {
        const { to, router } = draft[id];

        if (to !== undefined || router === true) {
            skills[id] = { ...(to === undefined ? {} : { to }), ...(router ? { router } : {}) };
        }
    }

    return { skills };
}

function sameDraft(left, right) {
    return JSON.stringify(draftBody(left)) === JSON.stringify(draftBody(right));
}

/** Build the saved-only list for PUT /categories: never includes untouched existing folders. */
function savedPayloadFor(list, wasSaved) {
    return list
        .filter((cat) => (wasSaved ? cat.saved === true : cat.saved === true || !cat.existing))
        .map(({ id, description }) => ({ id, description }));
}

/** Build a nested tree of categories (existing folders and saved paths) for Launch and RowPicker. */
function buildCategoryTree(categories, limits = DEFAULT_LIMITS) {
    const byPath = new Map();
    const roots = [];

    const ensureNode = (path) => {
        if (byPath.has(path)) {
            return byPath.get(path);
        }

        const parts = path.split("/");
        const node = {
            path,
            name: parts[parts.length - 1],
            depth: parts.length,
            category: null,
            children: [],
        };

        byPath.set(path, node);

        if (parts.length === 1) {
            roots.push(node);
        } else {
            ensureNode(parts.slice(0, -1).join("/")).children.push(node);
        }

        return node;
    };

    for (const cat of categories) {
        ensureNode(cat.id).category = cat;
    }

    const finalize = (nodes) => {
        nodes.sort((a, b) => {
            const aEx = a.category?.existing ? 1 : 0;
            const bEx = b.category?.existing ? 1 : 0;

            if (aEx !== bEx) {
                return bEx - aEx;
            }

            return a.name.localeCompare(b.name);
        });

        for (const node of nodes) {
            node.nonTarget = node.category ? nonTargetReason(node.category, limits) : null;
            node.canAddChild =
                node.depth < limits.depth &&
                node.path.split("/").every((part) => !part.startsWith(".")) &&
                node.path.split("/")[0] !== ROUTERS;
            finalize(node.children);
        }
    };

    finalize(roots);

    return roots;
}

/** Build the live resulting depth 1–3 skill folder tree from visible rows and current draft. */
function buildSkillTree(rows, draft) {
    const byPath = new Map();
    const topFolders = [];
    const rootSkills = [];

    const ensureFolder = (path) => {
        if (byPath.has(path)) {
            return byPath.get(path);
        }

        const parts = path.split("/");
        const node = {
            path,
            name: parts[parts.length - 1],
            depth: parts.length,
            directRows: [],
            children: [],
            allRows: [],
            movingCount: 0,
        };

        byPath.set(path, node);

        if (parts.length === 1) {
            topFolders.push(node);
        } else {
            ensureFolder(parts.slice(0, -1).join("/")).children.push(node);
        }

        return node;
    };

    for (const row of rows) {
        const dest = draft[row.skill]?.to ?? folderOf(row.skill);

        if (dest === "") {
            rootSkills.push(row);
        } else {
            ensureFolder(dest).directRows.push(row);
        }
    }

    const finalize = (node) => {
        node.children.sort((a, b) => a.name.localeCompare(b.name));
        node.directRows.sort((a, b) => baseName(a.skill).localeCompare(baseName(b.skill)));

        const all = [...node.directRows];

        for (const child of node.children) {
            finalize(child);
            all.push(...child.allRows);
        }

        node.allRows = all;
        node.movingCount = all.filter((row) => moving(row.skill, draft[row.skill])).length;
    };

    topFolders.sort((a, b) => {
        if (a.path === ROUTERS) {
            return -1;
        }

        if (b.path === ROUTERS) {
            return 1;
        }

        return a.name.localeCompare(b.name);
    });

    for (const folder of topFolders) {
        finalize(folder);
    }

    if (rootSkills.length > 0) {
        rootSkills.sort((a, b) => baseName(a.skill).localeCompare(baseName(b.skill)));
        topFolders.push({
            path: "(root)",
            name: "(root)",
            depth: 1,
            directRows: rootSkills,
            children: [],
            allRows: rootSkills,
            movingCount: rootSkills.filter((row) => moving(row.skill, draft[row.skill])).length,
        });
    }

    return topFolders;
}

/** Plain-language status cue for a row in Needs a look (no raw floats or jargon). */
function triageStatus(row, choice, acknowledged) {
    if (moving(row.skill, choice)) {
        if (row.up === true && choice.to === row.category) {
            return `↑ ${choice.to}`;
        }

        return choice.to === ROUTERS ? `→ ${ROUTERS}/` : `→ ${choice.to}`;
    }

    if (choice.router) {
        return "router";
    }

    if (acknowledged) {
        return "Kept";
    }

    if (row.pending !== undefined) {
        return `Needs retry (${row.pending})`;
    }

    if (row.up === true) {
        return "Move up";
    }

    if (row.flag === "other") {
        return "No clear fit";
    }

    if (row.p < SURE || row.flag !== undefined) {
        const alt = row.runnerUp && row.runnerUp !== "other" ? row.runnerUp : null;

        return alt ? `Close call · ${row.category} or ${alt}` : "Close call";
    }

    return row.routerSuggested ? "Router candidate" : "Unresolved";
}

/** Group head (design.md): a fold button with its name and counts, optional text or icon action. */
function GroupHead({
    name,
    mono = false,
    counts,
    open,
    onToggle,
    action,
    onAction,
    addLabel,
    onAdd,
    addDisabled = false,
}) {
    return html`<div class="chip-set-cat-head so-group-head">
        <button type="button" class="chip-set-cat-toggle" aria-expanded=${open} onClick=${onToggle}>
            <${Icon} name="chevron" size=${14} />
            <span class=${mono ? "chip-set-cat-name mono" : "chip-set-cat-name"}>${name}</span>
            <span class="chip-set-count">${counts}</span>
        </button>
        ${
            action &&
            html`<button type="button" class="text-action" onClick=${onAction}>${action}</button>`
        }
        ${
            onAdd &&
            html`<button
                type="button"
                class="icon-button so-add-child"
                aria-label=${addLabel}
                title=${addLabel}
                disabled=${addDisabled}
                onClick=${onAdd}
            >
                <${Icon} name="plus" size=${14} />
            </button>`
        }
    </div>`;
}

/** Recursive 1-line category tree on Launch (depth 1–3; non-target existing folders muted). */
function CategoryTreeNodes({ nodes, expanded, onToggle, onEdit, onAddChild, canAddMore }) {
    return nodes.map((node) => {
        const hasChildren = node.children.length > 0;
        const isOpen = expanded[node.path] === true;
        const nonTarget = node.nonTarget;

        return html`<div key=${node.path} class="so-cat-node">
            <div class="so-cat-row">
                ${
                    hasChildren
                        ? html`<button
                              type="button"
                              class="icon-button so-cat-toggle"
                              aria-expanded=${isOpen ? "true" : "false"}
                              aria-label=${`Toggle ${node.path}`}
                              onClick=${() => onToggle(node.path)}
                          >
                              <${Icon} name="chevron" size=${13} />
                          </button>`
                        : html`<span class="so-cat-spacer" aria-hidden="true"></span>`
                }
                ${
                    node.category && !nonTarget
                        ? html`<button
                              type="button"
                              class="so-cat-name mono"
                              title=${node.category.description}
                              onClick=${() => onEdit(node.category)}
                          >
                              ${node.name}/
                          </button>`
                        : html`<span
                              class=${`so-cat-name mono ${nonTarget ? "so-cat-disabled" : "so-cat-virtual"}`}
                          >
                              ${node.name}/
                          </span>`
                }
                ${nonTarget && html`<span class="muted small so-cat-note">not a target</span>`}
                ${
                    node.canAddChild &&
                    !nonTarget &&
                    html`<button
                        type="button"
                        class="icon-button so-add-child"
                        aria-label=${`New subcategory under ${node.path}`}
                        title=${`Add under ${node.path}/`}
                        disabled=${!canAddMore}
                        onClick=${() => onAddChild(node.path)}
                    >
                        <${Icon} name="plus" size=${14} />
                    </button>`
                }
            </div>
            ${
                hasChildren &&
                isOpen &&
                html`<div class="so-tree-branch">
                    <${CategoryTreeNodes}
                        nodes=${node.children}
                        expanded=${expanded}
                        onToggle=${onToggle}
                        onEdit=${onEdit}
                        onAddChild=${onAddChild}
                        canAddMore=${canAddMore}
                    />
                </div>`
            }
        </div>`;
    });
}

/** One item in Needs a look: real .button.small choices, up-moves flagged and never replaced by runnerUp. */
function TriageRow({ row, choice, acknowledged, targetIds, onOpen, onPick, onRouter }) {
    const isMoving = moving(row.skill, choice);
    const unresolved = !isMoving && !choice.router && !acknowledged;
    const isUp = row.up === true;
    const currentFolder = folderOf(row.skill);
    const upTarget = isUp && row.category && targetIds.has(row.category) ? row.category : null;
    const choices = [];

    if (!isUp) {
        const validChoice = (id) =>
            Boolean(id) &&
            id !== "other" &&
            id !== currentFolder &&
            !isUpMove(row.skill, id) &&
            targetIds.has(id);

        if (validChoice(row.category)) {
            choices.push(row.category);
        }

        if (validChoice(row.runnerUp) && !choices.includes(row.runnerUp)) {
            choices.push(row.runnerUp);
        }
    }

    const keptSelected = !isMoving && acknowledged;
    const status = triageStatus(row, choice, acknowledged);
    const upNote = isUp
        ? choice.to === upTarget
            ? `Moves up out of ${currentFolder}/ into ${upTarget}/`
            : "Parent folder — stays put unless picked"
        : "";

    return html`<div
        class=${`so-row ${unresolved ? "so-row-attn" : ""} ${isUp ? "so-row-up" : ""}`}
        data-skill=${row.skill}
    >
        <div class="so-row-head">
            <div class="so-row-line">
                <span class="mono so-name">${row.skill}</span>
                <span class=${`so-dest small ${isMoving ? "mono" : "muted"}`}>${status}</span>
            </div>
            ${row.description && html`<p class="so-desc muted small">${row.description}</p>`}
            ${upNote && html`<p class="so-desc muted small">${upNote}</p>`}
        </div>
        <div class="so-triage-actions">
            ${
                upTarget &&
                html`<button
                    type="button"
                    class=${`button small so-choice-btn so-up-btn ${choice.to === upTarget ? "active" : ""}`}
                    aria-pressed=${choice.to === upTarget ? "true" : "false"}
                    aria-label=${`Move ${row.skill} up to ${upTarget}`}
                    onClick=${() => onPick(upTarget)}
                >
                    <${Icon} name=${choice.to === upTarget ? "check" : "up"} size=${13} />
                    <span>Up → ${upTarget}</span>
                </button>`
            }
            ${choices.map((target) => {
                const active = choice.to === target;

                return html`<button
                    key=${target}
                    type="button"
                    class=${`button small so-choice-btn ${active ? "active" : ""}`}
                    aria-pressed=${active ? "true" : "false"}
                    aria-label=${`Move ${row.skill} to ${target}`}
                    onClick=${() => onPick(target)}
                >
                    ${active && html`<${Icon} name="check" size=${13} />`}
                    <span class="mono">→ ${target}</span>
                </button>`;
            })}
            ${
                row.routerSuggested &&
                html`<button
                    type="button"
                    class=${`button small so-choice-btn ${choice.router ? "active" : ""}`}
                    aria-pressed=${choice.router ? "true" : "false"}
                    aria-label=${`Mark ${row.skill} as router`}
                    onClick=${() => onRouter(!choice.router)}
                >
                    ${choice.router && html`<${Icon} name="check" size=${13} />`}
                    <span>Router</span>
                </button>`
            }
            <button
                type="button"
                class=${`button small so-choice-btn ${keptSelected ? "active" : ""}`}
                aria-pressed=${keptSelected ? "true" : "false"}
                aria-label=${`Keep ${row.skill}`}
                onClick=${() => onPick(undefined)}
            >
                ${keptSelected && html`<${Icon} name="check" size=${13} />`}
                <span>Keep</span>
            </button>
            <button
                type="button"
                class="button small so-more-btn"
                aria-label=${`More options for ${row.skill}`}
                title="Pick another folder"
                onClick=${onOpen}
            >
                <${Icon} name="more" size=${14} />
            </button>
        </div>
    </div>`;
}

/** One item inside a destination folder of the resulting tree: quiet when unchanged, crisp when moving. */
function TreeSkillRow({ row, choice, onOpen }) {
    const isMoving = moving(row.skill, choice);
    const origin = folderOf(row.skill);
    const cue = [
        isMoving ? (origin ? `← ${origin}/` : "← root") : "",
        choice.router ? "router" : "",
    ]
        .filter(Boolean)
        .join(" · ");

    return html`<button
        type="button"
        class=${`so-tree-row ${isMoving ? "moving" : "unchanged"}`}
        data-tree-skill=${row.skill}
        onClick=${onOpen}
    >
        <span class="mono so-tree-name">${baseName(row.skill)}</span>
        ${cue && html`<span class="so-tree-cue muted small mono">${cue}</span>`}
    </button>`;
}

/** Recursive nested destination folder in the Resulting tree pane. */
function SkillTreeFolder({
    node,
    draft,
    limits,
    canAddMore,
    isOpen,
    onToggle,
    onOpenPicker,
    onAddChild,
}) {
    const open = isOpen(node.path);
    const counts =
        node.movingCount > 0
            ? `${node.allRows.length} · ${node.movingCount} moving`
            : `${node.allRows.length}`;
    const canAdd =
        node.path !== "(root)" &&
        node.path !== ROUTERS &&
        node.depth < limits.depth &&
        node.path.split("/").every((part) => !part.startsWith("."));

    return html`<div class="so-tree-group" data-tree-folder=${node.path}>
        <${GroupHead}
            name=${node.path === "(root)" ? "(root)" : `${node.name}/`}
            mono=${true}
            counts=${counts}
            open=${open}
            onToggle=${() => onToggle(node.path)}
            addLabel=${canAdd ? `New subcategory under ${node.path}` : undefined}
            onAdd=${canAdd ? () => onAddChild(node.path) : undefined}
            addDisabled=${!canAddMore}
        />
        ${
            open &&
            html`<div class="so-tree-branch">
                ${node.children.map(
                    (child) => html`<${SkillTreeFolder}
                        key=${child.path}
                        node=${child}
                        draft=${draft}
                        limits=${limits}
                        canAddMore=${canAddMore}
                        isOpen=${isOpen}
                        onToggle=${onToggle}
                        onOpenPicker=${onOpenPicker}
                        onAddChild=${onAddChild}
                    />`,
                )}
                ${node.directRows.map(
                    (row) => html`<${TreeSkillRow}
                        key=${row.skill}
                        row=${row}
                        choice=${draft[row.skill] ?? {}}
                        onOpen=${() => onOpenPicker([row.skill])}
                    />`,
                )}
                ${
                    node.allRows.length > 1 &&
                    html`<button
                        type="button"
                        class="button small so-move-all"
                        onClick=${() => onOpenPicker(node.allRows.map((row) => row.skill))}
                    >
                        Move all…
                    </button>`
                }
            </div>`
        }
    </div>`;
}

/** Row picker SubSheet: search/type-to-create, suggested targets, nested folders, Keep, and Router switch. */
function RowPicker({
    ids,
    rows,
    categories,
    limits,
    canAddMore,
    draft,
    onPick,
    onCreateAndPick,
    onNewCategory,
    onRouter,
    onClose,
}) {
    const [query, setQuery] = useState("");
    const [creating, setCreating] = useState(false);
    const [createError, setCreateError] = useState("");
    const searchRef = useRef(null);
    const single = ids.length === 1 ? rows.find((row) => row.skill === ids[0]) : undefined;
    const choice = single ? (draft[single.skill] ?? {}) : {};
    const trimmed = query.trim();
    const words = trimmed.toLowerCase();
    const targetCats = categories.filter((cat) => isMoveTarget(cat, limits));
    const nonTargetCats = categories.filter((cat) => !isMoveTarget(cat, limits));
    const catById = new Map(targetCats.map((cat) => [cat.id, cat]));

    const suggested = [];

    if (single) {
        if (single.up === true) {
            const upCat = catById.get(single.category);

            if (upCat) {
                suggested.push({ cat: upCat, tag: "Move up" });
            }
        } else {
            const topCat = catById.get(single.category);
            const altCat = catById.get(single.runnerUp);

            if (topCat && topCat.id !== folderOf(single.skill)) {
                suggested.push({ cat: topCat, tag: "Suggested" });
            }

            if (altCat && altCat !== topCat && altCat.id !== folderOf(single.skill)) {
                suggested.push({ cat: altCat, tag: "Runner-up" });
            }
        }
    }

    const filteredSuggested = suggested.filter(
        ({ cat }) => words === "" || cat.id.toLowerCase().includes(words),
    );
    const filteredTargets = targetCats.filter(
        (cat) => words === "" || cat.id.toLowerCase().includes(words),
    );
    const filteredNonTargets = nonTargetCats.filter(
        (cat) => words === "" || cat.id.toLowerCase().includes(words),
    );
    const canInlineCreate =
        trimmed !== "" &&
        canAddMore &&
        isStrictCategoryId(trimmed, limits) &&
        !categories.some((cat) => cat.id === trimmed);

    const handleInlineCreate = async () => {
        if (creating) {
            return;
        }

        setCreating(true);
        setCreateError("");

        try {
            await onCreateAndPick(trimmed);
        } catch (caught) {
            setCreateError(caught.message ?? "Could not create category.");
        } finally {
            setCreating(false);
        }
    };

    return html`<${SubSheet}
        title=${single ? single.skill : `Move ${plural(ids.length, "skill")}`}
        focusRef=${searchRef}
        onClose=${onClose}
    >
        <label class="search">
            <${Icon} name="search" size=${15} />
            <input
                ref=${searchRef}
                type="search"
                aria-label="Filter categories"
                placeholder="Filter or type new path…"
                value=${query}
                onInput=${(event) => {
                    setQuery(event.currentTarget.value);
                    setCreateError("");
                }}
            />
        </label>
        ${createError && html`<p class="error small" role="alert">${createError}</p>`}
        ${
            filteredSuggested.length > 0 &&
            html`<div class="so-picker-section">
                <div class="label">Suggested</div>
                <div class="sheet-list" role="list">
                    ${filteredSuggested.map(
                        ({ cat, tag }) => html`<button
                            key=${cat.id}
                            type="button"
                            class=${`list-item ${choice.to === cat.id ? "active" : ""}`}
                            onClick=${() => onPick(cat.id)}
                        >
                            <span class="so-pick-text">
                                <span class="mono">${cat.id}</span>
                                <span class="muted small">${tag} · ${cat.description}</span>
                            </span>
                            ${choice.to === cat.id && html`<${Icon} name="check" size=${14} />`}
                        </button>`,
                    )}
                </div>
            </div>`
        }
        <div class="so-picker-section">
            <div class="so-picker-head">
                <span class="label">Folders</span>
                <button
                    type="button"
                    class="button small"
                    disabled=${!canAddMore}
                    onClick=${onNewCategory}
                >
                    + New
                </button>
            </div>
            <div class="sheet-list" role="list">
                ${filteredTargets.map((cat) => {
                    const depth = cat.id.split("/").length;

                    return html`<button
                        key=${cat.id}
                        type="button"
                        class=${`list-item so-pick-depth-${Math.min(depth, 3)} ${choice.to === cat.id ? "active" : ""}`}
                        onClick=${() => onPick(cat.id)}
                    >
                        <span class="so-pick-text">
                            <span class="mono">${cat.id}</span>
                            <span class="muted small">${cat.description}</span>
                        </span>
                        ${choice.to === cat.id && html`<${Icon} name="check" size=${14} />`}
                    </button>`;
                })}
                ${
                    canInlineCreate &&
                    html`<button
                        type="button"
                        class="list-item so-create-item"
                        disabled=${creating}
                        onClick=${handleInlineCreate}
                    >
                        <${Icon} name="plus" size=${14} />
                        <span class="mono">
                            ${creating ? `Creating "${trimmed}"…` : `Create "${trimmed}"…`}
                        </span>
                    </button>`
                }
                <button type="button" class="list-item" onClick=${() => onPick(undefined)}>
                    <span>Keep where it is</span>
                </button>
            </div>
        </div>
        ${
            filteredNonTargets.length > 0 &&
            html`<div class="so-picker-section">
                <div class="label">Can't target</div>
                <div class="sheet-list" role="list">
                    ${filteredNonTargets.map(
                        (cat) => html`<button
                            key=${cat.id}
                            type="button"
                            class="list-item"
                            disabled=${true}
                        >
                            <span class="so-pick-text">
                                <span class="mono">${cat.id}/</span>
                                <span class="muted small">${nonTargetReason(cat, limits)}</span>
                            </span>
                        </button>`,
                    )}
                </div>
            </div>`
        }
        ${
            single &&
            html`<${SwitchLine}
                    label="Router (adds metadata.role)"
                    on=${choice.router === true}
                    onChange=${(on) => onRouter(single.skill, on)}
                />
                <button
                    type="button"
                    class="button wide"
                    disabled=${choice.router !== true}
                    onClick=${() => onPick(ROUTERS)}
                >
                    Move folder to routers/
                </button>`
        }
    <//>`;
}

/** Add or edit one category (1–3 strict segments), Merge into another, or Delete saved override. */
function CategorySheet({
    mode,
    category,
    prefix = "",
    categories,
    limits,
    canDelete,
    onSave,
    onMerge,
    onDelete,
    onClose,
}) {
    const isNew = mode === "new";
    const [id, setId] = useState(isNew ? (prefix ? `${prefix}/` : "") : (category?.id ?? ""));
    const [description, setDescription] = useState(isNew ? "" : (category?.description ?? ""));
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const idInputRef = useRef(null);
    const cleanId = id.trim().replace(/^\/+|\/+$/g, "");
    const existingEditable = !isNew && category?.existing === true;
    const validId = isStrictCategoryId(cleanId, limits);
    const duplicate =
        cleanId !== "" &&
        categories.some((each) => each.id === cleanId && (isNew || each.id !== category?.id));
    const others = categories.filter(
        (each) => each.id !== category?.id && isMoveTarget(each, limits),
    );
    const canSubmit = !saving && validId && !duplicate && (isNew || description.trim() !== "");

    const submit = async () => {
        if (!canSubmit) {
            return;
        }

        setSaving(true);
        setError("");

        try {
            const finalDesc = description.trim() || `Skills for ${cleanId}.`;

            await onSave({ id: cleanId, description: finalDesc });
        } catch (caught) {
            setError(caught.message ?? "Could not save category.");
        } finally {
            setSaving(false);
        }
    };

    const runAction = async (fn) => {
        setSaving(true);
        setError("");

        try {
            await fn();
        } catch (caught) {
            setError(caught.message ?? "Could not update categories.");
        } finally {
            setSaving(false);
        }
    };

    return html`<${SubSheet}
        title=${isNew ? (prefix ? `New under ${prefix}/` : "New category") : category.id}
        focusRef=${idInputRef}
        onClose=${onClose}
        footer=${html`<div class="bot-sheet-footer">
            <div class="sheet-actions">
                ${
                    !isNew &&
                    canDelete &&
                    html`<button
                        type="button"
                        class="button danger"
                        disabled=${saving}
                        onClick=${() => void runAction(onDelete)}
                    >
                        ${existingEditable ? "Reset description" : "Delete"}
                    </button>`
                }
                <button
                    type="button"
                    class="button primary"
                    disabled=${!canSubmit}
                    onClick=${() => void submit()}
                >
                    ${saving ? "Saving…" : isNew ? "Add" : "Save"}
                </button>
            </div>
        </div>`}
    >
        <label class="field">
            <span class="label">Folder path</span>
            <input
                ref=${idInputRef}
                class="mono"
                value=${id}
                readonly=${existingEditable}
                placeholder="e.g. tools/git"
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
                onInput=${(event) => {
                    setId(event.currentTarget.value);
                    setError("");
                }}
            />
            <span class="muted small">
                ${
                    duplicate
                        ? "That category already exists."
                        : `1 to ${limits.depth} segments joined by /, lowercase letters, digits and -, max ${limits.segment} each.`
                }
            </span>
        </label>
        <label class="field">
            <span class="label">What belongs here</span>
            <input
                value=${description}
                placeholder=${cleanId ? `Skills for ${cleanId}.` : "One-line guide for the classifier"}
                onInput=${(event) => {
                    setDescription(event.currentTarget.value);
                    setError("");
                }}
            />
        </label>
        ${
            !isNew &&
            !existingEditable &&
            canDelete &&
            others.length > 0 &&
            html`<label class="field">
                <span class="label">Merge into…</span>
                <select
                    disabled=${saving}
                    onChange=${(event) =>
                        event.target.value && void runAction(() => onMerge(event.target.value))}
                >
                    <option value="">Pick a category</option>
                    ${others.map((each) => html`<option value=${each.id}>${each.id}</option>`)}
                </select>
            </label>`
        }
        ${error && html`<p class="error small" role="alert">${error}</p>`}
    <//>`;
}

/** One destination folder block inside Preview's single-column .tg-delta ledger (prefix-free moves). */
function PreviewMoveFolder({ folder, moves }) {
    const [expanded, setExpanded] = useState(false);
    const long = moves.length > INLINE_MOVES_LIMIT;
    const shown = expanded || !long ? moves : moves.slice(0, INLINE_MOVES_LIMIT);

    return html`<div class="tg-delta-row so-preview-folder">
        <div class="tg-delta-head">
            <span class="tg-delta-label mono">${folder}/</span>
            <span class="chip-set-count">${moves.length}</span>
            ${
                long &&
                html`<button
                    type="button"
                    class="tg-delta-toggle"
                    aria-expanded=${expanded ? "true" : "false"}
                    onClick=${() => setExpanded((current) => !current)}
                >
                    <span>${expanded ? "Less" : `+${moves.length - shown.length} more`}</span>
                    <${Icon} name="chevron" size=${13} />
                </button>`
            }
        </div>
        <div class="so-diff-moves">
            ${shown.map(({ from, to }) => {
                const origin = folderOf(from);

                return html`<div class="so-diff-move-row" key=${`${from}->${to}`}>
                    <span class="mono small so-diff-move">${baseName(to)}/</span>
                    <span class="mono small muted so-diff-origin">
                        ${origin ? `← ${origin}/` : "← root"}
                    </span>
                </div>`;
            })}
        </div>
    </div>`;
}

/** Collapsed-by-default file diff row inside Preview; tap expands @@ hunk inline. */
function PreviewEditRow({ edit }) {
    const [open, setOpen] = useState(false);

    return html`<div class="so-diff-item">
        <button
            type="button"
            class="chip-set-cat-toggle so-diff-toggle"
            aria-expanded=${open ? "true" : "false"}
            onClick=${() => setOpen((current) => !current)}
        >
            <${Icon} name="chevron" size=${13} />
            <span class="mono small">M ${edit.final}</span>
        </button>
        ${open && html`<pre class="mono small muted so-diff-hunk">${edit.diff}</pre>`}
    </div>`;
}

function PreviewStep({ preview, rootLabel, stale }) {
    const { data, body } = preview;
    const byFolder = new Map();

    for (const move of data.moves) {
        const folder = folderOf(move.to) || "(root)";

        byFolder.set(folder, [...(byFolder.get(folder) ?? []), move]);
    }

    const routers = Object.keys(body.skills).filter((id) => body.skills[id].router);
    const warnings = [...data.skips, ...data.warnings];
    const parts = [
        data.moves.length > 0 ? plural(data.moves.length, "move") : "",
        routers.length > 0 ? plural(routers.length, "router") : "",
        data.edits.length > 0 ? plural(data.edits.length, "edit") : "",
        warnings.length > 0 ? plural(warnings.length, "warning") : "",
    ].filter(Boolean);
    const summary = parts.length > 0 ? parts.join(" · ") : "No changes";
    const empty =
        data.moves.length === 0 &&
        routers.length === 0 &&
        data.edits.length === 0 &&
        warnings.length === 0;

    return html`<div class="so-preview-wrap">
        <div class="so-head-line">
            <p class="so-summary">${summary}</p>
            ${rootLabel && html`<span class="muted small mono">${rootLabel}</span>`}
        </div>
        ${stale && html`<p class="muted small" role="status">Draft changed, preview again.</p>`}
        ${
            data.blocked.length > 0 &&
            html`<div class="error-box small" role="alert">
                ${data.kind === "git" ? "Apply would refuse: " : ""}${data.blocked.join(" ")}
            </div>`
        }
        ${
            empty
                ? html`<p class="muted small">Nothing moves or changes in this root.</p>`
                : html`<div class="tg-delta">
                      ${[...byFolder].map(
                          ([folder, moves]) =>
                              html`<${PreviewMoveFolder}
                                  key=${folder}
                                  folder=${folder}
                                  moves=${moves}
                              />`,
                      )}
                      ${
                          routers.length > 0 &&
                          html`<div class="tg-delta-row">
                              <div class="tg-delta-head">
                                  <span class="tg-delta-label">Router metadata</span>
                                  <span class="chip-set-count">${routers.length}</span>
                              </div>
                              <p class="mono small tg-delta-names">${routers.join(", ")}</p>
                          </div>`
                      }
                      ${
                          data.edits.length > 0 &&
                          html`<div class="tg-delta-row">
                              <div class="tg-delta-head">
                                  <span class="tg-delta-label">Updated links & metadata</span>
                                  <span class="chip-set-count">${data.edits.length}</span>
                              </div>
                              <div class="so-diff-list">
                                  ${data.edits.map(
                                      (edit) =>
                                          html`<${PreviewEditRow} key=${edit.final} edit=${edit} />`,
                                  )}
                              </div>
                          </div>`
                      }
                      ${
                          warnings.length > 0 &&
                          html`<div class="tg-delta-row widens">
                              <div class="tg-delta-head">
                                  <span class="tg-delta-label">Warnings</span>
                                  <span class="chip-set-count">${warnings.length}</span>
                              </div>
                              <div class="so-warn-list">
                                  ${warnings.map((line) => html`<p class="small">${line}</p>`)}
                              </div>
                          </div>`
                      }
                  </div>`
        }
    </div>`;
}

function DoneStep({ result, undone, undoError }) {
    const { record, vanished = [] } = result;
    const shown = undone?.record ?? record;
    const moved = record.moves?.length ?? 0;
    const sha = html`<span class="mono">${shown.sha?.slice(0, 7)}</span>`;
    const what = undone ? "." : ` · ${plural(moved, "skill")} moved.`;
    const byFolder = new Map();

    if (!undone && record.moves?.length > 0) {
        for (const move of record.moves) {
            const folder = folderOf(move.to) || "(root)";

            byFolder.set(folder, (byFolder.get(folder) ?? 0) + 1);
        }
    }

    return html`<div class="so-done-wrap">
        ${
            shown.status === "done" &&
            html`<div class="so-done-head">
                <span class="so-done-check"><${Icon} name="check" size=${16} stroke=${2.4} /></span>
                <div>
                    <p class="so-summary">
                        ${undone ? "Undone: committed" : "Committed"} ${sha}${what}
                    </p>
                    <p class="muted small so-done-sub">Start new sessions.</p>
                </div>
            </div>`
        }
        ${
            byFolder.size > 0 &&
            html`<div class="sheet-list so-done-receipt">
                ${[...byFolder].map(
                    ([folder, count]) => html`<div class="so-done-row" key=${folder}>
                        <span class="mono small">${folder}/</span>
                        <span class="mono small muted">${count}</span>
                    </div>`,
                )}
            </div>`
        }
        ${
            shown.status !== "done" &&
            html`<div class="error-box small" role="alert">
                The ${shown.kind} did not finish cleanly (${shown.status}).
                ${shown.recovery && html`<pre class="mono">${shown.recovery}</pre>`}
            </div>`
        }
        ${
            vanished.length > 0 &&
            !undone &&
            html`<div class="error-box small" role="alert">
                Not in Nadi's skill list after the move:
                <span class="mono">${vanished.join(", ")}</span>
            </div>`
        }
        ${
            undoError &&
            html`<div class="error-box small" role="alert">
                ${undoError}
                <p class="so-revert">
                    <span class="mono">git revert ${record.sha}</span>
                    <button
                        type="button"
                        class="button small"
                        onClick=${() => copyText(`git revert ${record.sha}`)}
                    >
                        Copy
                    </button>
                </p>
            </div>`
        }
    </div>`;
}

export function SkillOrganizePage() {
    const [roots, setRoots] = useState(null);
    const [rootId, setRootId] = useState(null);
    const [categories, setCategories] = useState([]);
    const [categoriesSaved, setCategoriesSaved] = useState(false);
    const [limits, setLimits] = useState(DEFAULT_LIMITS);
    const [catExpanded, setCatExpanded] = useState({});
    const [editing, setEditing] = useState(null);
    const [step, setStep] = useState("setup");
    const [phonePane, setPhonePane] = useState("needs");
    const [rows, setRows] = useState([]);
    const [initial, setInitial] = useState({});
    const [draft, setDraft] = useState({});
    const [acknowledged, setAcknowledged] = useState({});
    const [query, setQuery] = useState("");
    const [opened, setOpened] = useState({});
    const [picker, setPicker] = useState(null);
    const [preview, setPreview] = useState(null);
    const [result, setResult] = useState(null);
    const [undone, setUndone] = useState(null);
    const [undoError, setUndoError] = useState("");
    const [busy, setBusy] = useState(null);
    const [error, setError] = useState("");
    // Every draft or root change bumps `rev`: a preview is good only for the revision and root it was asked for.
    const rev = useRef(0);
    const [, setRevision] = useState(0);
    const rootRef = useRef(null);
    const asked = useRef(null);
    // Synchronous, so two taps in one tick send one Apply.
    const applying = useRef(false);
    const root = roots?.roots.find((each) => each.id === rootId);

    const bump = () => {
        rev.current += 1;
        setRevision(rev.current);
    };

    const edit = (change) => {
        setDraft((current) => change(current));
        bump();
    };

    const run = async (what, action) => {
        setBusy(what);
        setError("");

        try {
            await action();
        } catch (failure) {
            setError(failure.message ?? String(failure));
        } finally {
            setBusy(null);
        }
    };

    const loadCategories = (id) =>
        run("load", async () => {
            const loaded = await api(`${ROUTE}/categories?root=${encodeURIComponent(id)}`);
            const nextLimits = loaded.limits ?? DEFAULT_LIMITS;
            const list = loaded.categories ?? [];
            const expand = {};

            if (list.length <= 12) {
                for (const cat of list) {
                    const parts = cat.id.split("/");

                    if (parts.length > 1) {
                        expand[parts[0]] = true;

                        if (parts.length > 2) {
                            expand[parts.slice(0, 2).join("/")] = true;
                        }
                    }
                }
            }

            setCategories(list);
            setCategoriesSaved(loaded.saved === true);
            setLimits(nextLimits);
            setCatExpanded(expand);
        });

    const pickRoot = (id) => {
        setRootId(id);
        rootRef.current = id;
        setRows([]);
        setDraft({});
        setAcknowledged({});
        setPreview(null);
        bump();
        void loadCategories(id);
    };

    const loadRoots = (keepRoot) =>
        run("load", async () => {
            const loaded = await api(`${ROUTE}/roots`);

            setRoots(loaded);

            if (loaded.roots.length > 0) {
                const target =
                    keepRoot && loaded.roots.some((each) => each.id === keepRoot)
                        ? keepRoot
                        : loaded.roots[0].id;

                pickRoot(target);
            }
        });

    useEffect(() => {
        void loadRoots();
    }, []);

    const persistCategories = async (nextList) => {
        const payload = savedPayloadFor(nextList, categoriesSaved);

        if (payload.length < 1 || payload.length > limits.saved) {
            throw new Error(`Keep between 1 and ${limits.saved} saved categories.`);
        }

        await api(
            `${ROUTE}/categories`,
            { categories: payload, ...(rootId ? { root: rootId } : {}) },
            { method: "PUT" },
        );
        const savedSet = new Set(payload.map((each) => each.id));

        setCategories(
            nextList.map((each) => ({
                ...each,
                saved: savedSet.has(each.id),
            })),
        );
        setCategoriesSaved(true);
    };

    const classify = (only) =>
        run("classify", async () => {
            const sorted = await api(`${ROUTE}/classify`, {
                root: rootId,
                ...(only ? { only } : {}),
            });
            const next = only
                ? rows.map((row) => sorted.rows.find((each) => each.skill === row.skill) ?? row)
                : sorted.rows;
            const targetIds = new Set(
                categories.filter((cat) => isMoveTarget(cat, limits)).map((cat) => cat.id),
            );
            const fresh = draftFrom(next, targetIds);
            const nextDraft = only ? { ...fresh, ...draft } : fresh;

            setRows(next);
            setInitial(fresh);
            setDraft(nextDraft);

            if (!only) {
                setAcknowledged({});
                const nextOpened = {};
                const tree = buildSkillTree(next, nextDraft);

                const unfold = (nodes) => {
                    for (const node of nodes) {
                        if (node.movingCount > 0) {
                            nextOpened[node.path] = true;
                        }

                        unfold(node.children);
                    }
                };

                if (next.length <= 20) {
                    unfold(tree);
                }

                setOpened(nextOpened);
                setPhonePane(next.some(needsLook) ? "needs" : "tree");
            }

            bump();
            setStep("review");
        });

    const requestPreview = async () => {
        const token = { rev: rev.current, root: rootRef.current };
        const body = draftBody(draft);

        asked.current = token;
        setBusy("preview");
        setError("");

        try {
            const data = await api(`${ROUTE}/preview`, { root: token.root, draft: body });

            // Dropped when the draft or root changed while it was on its way, or a newer preview was asked for.
            if (
                asked.current === token &&
                rev.current === token.rev &&
                rootRef.current === token.root
            ) {
                setPreview({ ...token, body, data });
                setStep("preview");
            }
        } catch (failure) {
            if (asked.current === token) {
                setError(failure.message ?? String(failure));
            }
        } finally {
            if (asked.current === token) {
                setBusy(null);
            }
        }
    };

    const apply = async () => {
        if (applying.current || preview === null || preview.rev !== rev.current) {
            return;
        }

        applying.current = true;
        await run("apply", async () => {
            setResult(
                await api(`${ROUTE}/apply`, {
                    root: preview.root,
                    draft: preview.body,
                    fingerprint: preview.data.fingerprint,
                }),
            );
            setUndone(null);
            setUndoError("");
            setStep("done");
        });
        applying.current = false;
    };

    const undo = async () => {
        setBusy("undo");

        try {
            setUndone(await api(`${ROUTE}/undo`, {}));
            setUndoError("");
        } catch (failure) {
            setUndoError(failure.message ?? String(failure));
        } finally {
            setBusy(null);
        }
    };

    const pick = (ids, to) => {
        edit((current) => {
            const next = { ...current };

            for (const id of ids) {
                next[id] = { ...next[id], to };

                if (to === undefined) {
                    delete next[id].to;
                }
            }

            return next;
        });
        setAcknowledged((current) => {
            const next = { ...current };

            for (const id of ids) {
                next[id] = true;
            }

            return next;
        });
        setPicker(null);
    };

    const markRouter = (id, on) =>
        edit((current) => {
            const choice = { ...current[id], router: on };

            if (!on && choice.to === ROUTERS) {
                delete choice.to;
            }

            return { ...current, [id]: choice };
        });

    if (roots === null) {
        return error
            ? html`<div class="so-scroll">
                  <div class="error-box small" role="alert">${error}</div>
              </div>`
            : html`<div class="so-scroll">
                  <p class="muted small" role="status">Loading skills roots…</p>
              </div>`;
    }

    const words = query.trim().toLowerCase();
    const visible = rows.filter(
        (row) =>
            words === "" ||
            row.skill.toLowerCase().includes(words) ||
            (row.description ?? "").toLowerCase().includes(words),
    );
    const needs = visible.filter(needsLook);
    const allNeeds = rows.filter(needsLook);
    const unresolvedCount = allNeeds.filter(
        (row) =>
            !moving(row.skill, draft[row.skill]) &&
            !draft[row.skill]?.router &&
            acknowledged[row.skill] !== true,
    ).length;
    const pending = rows.filter((row) => row.pending !== undefined).map((row) => row.skill);
    const ids = Object.keys(draft);
    const moves = ids.filter((id) => moving(id, draft[id])).length;
    const marks = ids.filter((id) => draft[id].router).length;
    const dirty = !sameDraft(draft, initial);
    const stale = preview !== null && preview.rev !== rev.current;
    const locked = busy === "classify" || busy === "apply" || busy === "undo";
    const isOpen = (key) => words !== "" || opened[key] === true;
    const toggle = (key) => setOpened((current) => ({ ...current, [key]: !current[key] }));
    const targetIds = new Set(
        categories.filter((cat) => isMoveTarget(cat, limits)).map((cat) => cat.id),
    );
    const savedCount = savedPayloadFor(categories, categoriesSaved).length;
    const canAddMore = savedCount < limits.saved;
    const catTree = buildCategoryTree(categories, limits);
    const skillTree = buildSkillTree(visible, draft);
    const nothingToSort = step === "review" && moves === 0 && allNeeds.length === 0;

    const footers = {
        setup: html`<button
            type="button"
            class="button primary"
            disabled=${busy !== null || !root || root.skills === 0 || targetIds.size === 0}
            onClick=${() => classify()}
        >
            ${
                busy === "classify"
                    ? "Classifying…"
                    : root
                      ? `Classify ${plural(root.skills, "skill")}`
                      : "Classify skills"
            }
        </button>`,
        review: html`<span class="muted small so-counts">
                ${plural(moves, "move")}${unresolvedCount > 0 ? ` · ${unresolvedCount} left` : ""}${
                    marks > 0 ? ` · ${plural(marks, "router")}` : ""
                }
            </span>
            <button type="button" class="button" onClick=${() => setStep("setup")}>Back</button>
            ${
                dirty &&
                html`<button
                    type="button"
                    class="button"
                    onClick=${() => {
                        edit(() => initial);
                        setAcknowledged({});
                    }}
                >
                    Undo edits
                </button>`
            }
            <button
                type="button"
                class="button primary"
                disabled=${busy === "preview"}
                onClick=${requestPreview}
            >
                ${busy === "preview" ? "Previewing…" : "Preview"}
            </button>`,
        preview: html`${
            !stale &&
            preview?.data.kind !== "git" &&
            html`<span class="muted small so-counts">${previewOnlyText(root)}</span>`
        }
            <button type="button" class="button" onClick=${() => setStep("review")}>Back</button>
            ${
                stale &&
                html`<button type="button" class="button primary" onClick=${requestPreview}>
                    Preview again
                </button>`
            }
            ${
                !stale &&
                preview?.data.kind === "git" &&
                html`<button
                    type="button"
                    class="button primary"
                    disabled=${busy !== null || preview.data.blocked.length > 0}
                    onClick=${apply}
                >
                    ${
                        busy === "apply"
                            ? "Applying…"
                            : `Apply ${plural(preview.data.moves.length + preview.data.edits.length, "change")}`
                    }
                </button>`
            }
            ${
                !stale &&
                preview?.data.kind !== "git" &&
                html`<button type="button" class="button primary" onClick=${() => setStep("setup")}>
                    Done
                </button>`
            }`,
        done: html`${
            result?.record.status === "done" &&
            !undone &&
            html`<button
                    type="button"
                    class="button"
                    disabled=${busy !== null}
                    onClick=${undo}
                >
                    ${busy === "undo" ? "Undoing…" : "Undo"}
                </button>`
        }
            <button
                type="button"
                class="button"
                disabled=${busy !== null}
                onClick=${() => {
                    setResult(null);
                    setUndone(null);
                    setUndoError("");
                    setPreview(null);
                    setStep("setup");
                    void loadRoots(rootId);
                }}
            >
                Organize another
            </button>
            <button type="button" class="button primary" onClick=${closeSettings}>Close</button>`,
    };

    return html`<div class="so-page">
        <fieldset class="so-body" disabled=${locked}>
            <div class="so-scroll">
                ${
                    step === "setup" &&
                    html`<div class="so-launch">
                        <label class="field">
                            <span class="label">Skills root</span>
                            <select
                                value=${rootId ?? ""}
                                onChange=${(event) => pickRoot(event.target.value)}
                            >
                                ${roots.roots.map(
                                    (each) => html`<option value=${each.id}>
                                        ${`${each.label} · ${each.skills} (${rootSourceLabel(each)})`}
                                    </option>`,
                                )}
                            </select>
                            ${
                                root?.kind === "preview-only" &&
                                html`<span class="muted small so-inline">
                                    ${previewOnlyText(root)}
                                    <${InfoTip} label="Preview only">
                                        Apply makes one git commit that Undo can reverse, so it
                                        needs a git repository with tracked files. Classify and
                                        Preview still work here.
                                    <//>
                                </span>`
                            }
                        </label>
                        ${
                            roots.lastApply?.status === "unresolved" &&
                            html`<div class="error-box small" role="alert">
                                The last ${roots.lastApply.kind} did not finish cleanly. Apply stays
                                blocked until the repository is put right:
                                <pre class="mono">${roots.lastApply.recovery}</pre>
                            </div>`
                        }
                        ${
                            roots.roots.length === 0 &&
                            html`<p class="muted small">No skills roots found.</p>`
                        }
                        ${
                            root &&
                            root.skills === 0 &&
                            html`<p class="muted small so-inline">
                                Already sorted.
                                <${InfoTip} label="Already sorted">
                                    This root has no movable skills right now.
                                <//>
                            </p>`
                        }
                        ${
                            root &&
                            html`<section class="so-cat-section" aria-label="Categories">
                                <div class="so-cat-head">
                                    <span class="label label-info">
                                        <span>Categories · ${categories.length}</span>
                                        <${InfoTip} label="Categories">
                                            Up to ${limits.depth} folder levels (lowercase letters,
                                            digits and -), at most ${limits.saved} saved. Existing
                                            folders are always included; folders deeper than
                                            ${` ${limits.depth} `}levels or starting with a dot
                                            stay visible but can't be move targets.
                                        <//>
                                    </span>
                                    <button
                                        type="button"
                                        class="button small"
                                        disabled=${!canAddMore}
                                        onClick=${() => setEditing({ mode: "new" })}
                                    >
                                        + New
                                    </button>
                                </div>
                                ${
                                    catTree.length === 0
                                        ? html`<p class="muted small">No categories yet.</p>`
                                        : html`<div class="so-cat-tree">
                                              <${CategoryTreeNodes}
                                                  nodes=${catTree}
                                                  expanded=${catExpanded}
                                                  onToggle=${(path) =>
                                                      setCatExpanded((current) => ({
                                                          ...current,
                                                          [path]: !current[path],
                                                      }))}
                                                  onEdit=${(category) =>
                                                      setEditing({ mode: "edit", category })}
                                                  onAddChild=${(prefix) =>
                                                      setEditing({ mode: "new", prefix })}
                                                  canAddMore=${canAddMore}
                                              />
                                          </div>`
                                }
                            </section>`
                        }
                    </div>`
                }
                ${
                    step === "review" &&
                    html`<div class="so-review-bar">
                            <label class="search">
                                <${Icon} name="search" size=${15} />
                                <input
                                    type="search"
                                    aria-label="Filter skills"
                                    placeholder="Search skills…"
                                    value=${query}
                                    onInput=${(event) => setQuery(event.currentTarget.value)}
                                />
                            </label>
                            ${
                                root &&
                                html`<span class="muted small mono so-root-tag">${root.label}</span>`
                            }
                        </div>
                        ${
                            needs.length > 0 &&
                            html`<div
                                class="segmented so-pane-toggle"
                                role="tablist"
                                aria-label="Review view"
                            >
                                <button
                                    type="button"
                                    role="tab"
                                    class=${phonePane === "needs" ? "on" : ""}
                                    aria-selected=${String(phonePane === "needs")}
                                    onClick=${() => setPhonePane("needs")}
                                >
                                    Needs a look · ${needs.length}
                                </button>
                                <button
                                    type="button"
                                    role="tab"
                                    class=${phonePane === "tree" ? "on" : ""}
                                    aria-selected=${String(phonePane === "tree")}
                                    onClick=${() => setPhonePane("tree")}
                                >
                                    Tree · ${visible.length}
                                </button>
                            </div>`
                        }
                        ${
                            nothingToSort &&
                            html`<p class="muted small so-inline">
                                Already sorted.
                                <${InfoTip} label="Already sorted">
                                    Every skill is already in its category. Tap any skill in the
                                    tree below to move it by hand.
                                <//>
                            </p>`
                        }
                        <div
                            class=${`so-review-grid ${needs.length > 0 ? "so-split" : "so-tree-wide"}`}
                            data-pane=${needs.length > 0 ? phonePane : "tree"}
                        >
                            ${
                                needs.length > 0 &&
                                html`<section class="so-triage-pane" aria-label="Needs a look">
                                    <div class="so-pane-head">
                                        <span class="so-section-head">
                                            Needs a look · ${needs.length}
                                        </span>
                                        <button
                                            type="button"
                                            class="text-action"
                                            onClick=${() =>
                                                pick(
                                                    needs.map((row) => row.skill),
                                                    undefined,
                                                )}
                                        >
                                            Keep all
                                        </button>
                                    </div>
                                    <div class="so-list">
                                        ${needs.map(
                                            (row) => html`<${TriageRow}
                                                key=${row.skill}
                                                row=${row}
                                                choice=${draft[row.skill] ?? {}}
                                                acknowledged=${acknowledged[row.skill] === true}
                                                targetIds=${targetIds}
                                                onOpen=${() => setPicker([row.skill])}
                                                onPick=${(to) => pick([row.skill], to)}
                                                onRouter=${(on) => markRouter(row.skill, on)}
                                            />`,
                                        )}
                                    </div>
                                    ${
                                        pending.length > 0 &&
                                        html`<div>
                                            <button
                                                type="button"
                                                class="button small"
                                                onClick=${() => classify(pending)}
                                            >
                                                Retry pending
                                            </button>
                                        </div>`
                                    }
                                </section>`
                            }
                            <section class="so-tree-pane" aria-label="Resulting folder tree">
                                <p class="so-section-head">Resulting tree</p>
                                <div class=${needs.length === 0 ? "so-tree-grid" : "so-tree-col"}>
                                    ${skillTree.map(
                                        (node) => html`<${SkillTreeFolder}
                                            key=${node.path}
                                            node=${node}
                                            draft=${draft}
                                            limits=${limits}
                                            canAddMore=${canAddMore}
                                            isOpen=${isOpen}
                                            onToggle=${toggle}
                                            onOpenPicker=${setPicker}
                                            onAddChild=${(prefix) =>
                                                setEditing({ mode: "new", prefix })}
                                        />`,
                                    )}
                                </div>
                            </section>
                        </div>`
                }
                ${
                    step === "preview" &&
                    preview &&
                    html`<${PreviewStep}
                        preview=${preview}
                        rootLabel=${root?.label}
                        stale=${stale}
                    />`
                }
                ${
                    step === "done" &&
                    result &&
                    html`<${DoneStep} result=${result} undone=${undone} undoError=${undoError} />`
                }
                ${error && html`<div class="error-box small" role="alert">${error}</div>`}
            </div>
            <div class="so-footer">
                <div class="sheet-actions">${footers[step]}</div>
            </div>
        </fieldset>
        ${
            picker &&
            html`<${RowPicker}
                ids=${picker}
                rows=${rows}
                categories=${categories}
                limits=${limits}
                canAddMore=${canAddMore}
                draft=${draft}
                onPick=${(to) => pick(picker, to)}
                onCreateAndPick=${async (newId) => {
                    const nextList = [
                        ...categories,
                        {
                            id: newId,
                            description: `Skills for ${newId}.`,
                            existing: false,
                            saved: true,
                        },
                    ];

                    await persistCategories(nextList);
                    pick(picker, newId);
                }}
                onNewCategory=${() => setEditing({ mode: "new" })}
                onRouter=${markRouter}
                onClose=${() => setPicker(null)}
            />`
        }
        ${
            editing &&
            html`<${CategorySheet}
                mode=${editing.mode}
                category=${editing.category ?? null}
                prefix=${editing.prefix ?? ""}
                categories=${categories}
                limits=${limits}
                canDelete=${
                    editing.mode === "edit" &&
                    savedCount > 1 &&
                    (!editing.category?.existing || editing.category?.saved === true)
                }
                onClose=${() => setEditing(null)}
                onSave=${async (saved) => {
                    const nextList =
                        editing.mode === "new"
                            ? [...categories, { ...saved, existing: false, saved: true }]
                            : categories.map((each) =>
                                  each.id === editing.category.id
                                      ? { ...each, ...saved, saved: true }
                                      : each,
                              );

                    await persistCategories(nextList);

                    if (editing.mode === "new" && editing.prefix) {
                        setCatExpanded((current) => ({ ...current, [editing.prefix]: true }));
                    }

                    setEditing(null);
                }}
                onMerge=${async (into) => {
                    const nextList = categories.filter((each) => each.id !== editing.category.id);

                    await persistCategories(nextList);
                    edit((current) =>
                        Object.fromEntries(
                            Object.entries(current).map(([id, choice]) => [
                                id,
                                choice.to === editing.category.id
                                    ? { ...choice, to: into }
                                    : choice,
                            ]),
                        ),
                    );
                    setEditing(null);
                }}
                onDelete=${async () => {
                    const nextList = editing.category.existing
                        ? categories.map((each) =>
                              each.id === editing.category.id
                                  ? {
                                        ...each,
                                        saved: false,
                                        description: `Skills now in the ${each.id} folder.`,
                                    }
                                  : each,
                          )
                        : categories.filter((each) => each.id !== editing.category.id);

                    await persistCategories(nextList);
                    setEditing(null);
                }}
            />`
        }
    </div>`;
}
