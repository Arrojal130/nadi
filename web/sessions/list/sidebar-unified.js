// Unified Bots & Groups sidebar building blocks (`s2-hero-om`):
// collapsible horizontal Pinned strip, inline All/Bots/Groups filters, mixed collapsible folders + separators,
// and compact Group rows with Pin & Folder controls.
import { useEffect, useRef, useState } from "preact/hooks";
import { Face, faceOf } from "../../faces/face.js";
import { PopoverMenu } from "../../shell/controls.js";
import { html, Icon } from "../../shell/ui.js";
import { SIDEBAR_FILTERS } from "./sidebar-layout.js";

const FILTER_LABELS = {
    all: "All",
    bots: "Bots",
    groups: "Groups",
};

/** Compact overlapping member faces for a group row, pinned tile, or collapsed rail. */
export function SidebarGroupFaces({
    members,
    botMap,
    getBot = (id) => botMap.get(id),
    size = 22,
    limit = 3,
    className = "sb-group-faces",
}) {
    const shown = (members ?? []).map(getBot).filter(Boolean).slice(0, limit);

    if (shown.length === 0) {
        return html`<span class="sb-group-faces sb-group-faces-fallback" aria-hidden="true">
            <${Icon} name="chats" size=${Math.max(14, size - 4)} />
        </span>`;
    }

    return html`<span class=${className} aria-hidden="true">
        ${shown.map(
            (bot) =>
                html`<${Face} key=${bot.id} ...${faceOf(bot)} size=${size} label=${bot.name} />`,
        )}
    </span>`;
}

/** Collapsible horizontal Pinned strip directly below Hero Om — unaffected by All/Bots/Groups filter. */
export function PinnedStrip({ items, collapsed, onToggleCollapse, onOpen, onUnpin }) {
    if (items.length === 0) {
        return null;
    }

    return html`<section class=${`sb-pinned ${collapsed ? "collapsed" : ""}`} aria-label="Pinned">
        <button
            type="button"
            class="sb-pinned-head"
            aria-expanded=${!collapsed}
            onClick=${onToggleCollapse}
        >
            <span class="sb-pinned-title">Pinned (${items.length})</span>
            <${Icon} name="down" size=${12} />
        </button>
        ${
            !collapsed &&
            html`<div class="sb-pinned-strip" data-part="sidebar-pinned">
                ${items.map(
                    (item) => html`<div class="sb-pin-item" key=${item.key}>
                        <button
                            type="button"
                            class=${`sb-pin-tile ${item.active ? "active" : ""}`}
                            aria-current=${item.active ? "page" : undefined}
                            title=${item.name}
                            onClick=${() => onOpen(item)}
                        >
                            <span class="sb-pin-avatar">
                                ${
                                    item.kind === "bot"
                                        ? html`<${Face}
                                              ...${faceOf(item.bot)}
                                              state=${item.state}
                                              size=${42}
                                              label=${item.name}
                                          />`
                                        : html`<${SidebarGroupFaces}
                                              members=${item.members}
                                              botMap=${item.botMap}
                                              size=${24}
                                              limit=${2}
                                          />`
                                }
                            </span>
                            <span class="sb-pin-name">${item.name}</span>
                            ${
                                item.waiting &&
                                html`<span
                                    class="sb-pin-dot"
                                    role="img"
                                    aria-label="Waiting for you"
                                    title="Waiting for you"
                                ></span>`
                            }
                        </button>
                        <button
                            type="button"
                            class="sb-pin-unpin"
                            aria-label=${`Unpin ${item.name}`}
                            title=${`Unpin ${item.name}`}
                            onClick=${(event) => {
                                event.stopPropagation();
                                onUnpin(item.key);
                            }}
                        >
                            <${Icon} name="close" size=${10} />
                        </button>
                    </div>`,
                )}
            </div>`
        }
    </section>`;
}

/** Inline All / Bots / Groups segmented filter + quick +Folder control. */
export function SidebarControls({
    filter,
    onFilter,
    hasWaitingGroup,
    owner,
    creatingFolder,
    onStartFolder,
    onCreateFolder,
    onCancelFolder,
}) {
    const [folderName, setFolderName] = useState("");
    const inputRef = useRef(null);

    useEffect(() => {
        if (creatingFolder) {
            setFolderName("");
            requestAnimationFrame(() => inputRef.current?.focus());
        }
    }, [creatingFolder]);

    const submitFolder = (event) => {
        event.preventDefault();
        const trimmed = folderName.trim();

        if (!trimmed) {
            return;
        }

        onCreateFolder(trimmed);
        setFolderName("");
    };

    return html`<div class="sb-controls-wrap">
        <div class="sb-controls">
            ${
                owner &&
                html`<div
                    class="sb-filters"
                    role="group"
                    aria-label="Filter bots and groups"
                    data-part="sidebar-filters"
                >
                    ${SIDEBAR_FILTERS.map(
                        (value) => html`<button
                            key=${value}
                            type="button"
                            class=${`sb-filter-btn ${filter === value ? "on" : ""}`}
                            data-filter=${value}
                            aria-pressed=${filter === value}
                            onClick=${() => onFilter(value)}
                        >
                            <span>${FILTER_LABELS[value]}</span>
                            ${
                                value === "groups" &&
                                hasWaitingGroup &&
                                filter !== "groups" &&
                                html`<span
                                    class="sb-filter-dot"
                                    aria-hidden="true"
                                    title="A group is waiting for you"
                                ></span>`
                            }
                        </button>`,
                    )}
                </div>`
            }
            <div class="sb-quick-actions">
                <button
                    type="button"
                    class="sb-micro"
                    aria-label="New folder"
                    title="New folder"
                    onClick=${onStartFolder}
                >
                    <${Icon} name="plus" size=${11} />
                    <span>Folder</span>
                </button>
            </div>
        </div>
        ${
            creatingFolder &&
            html`<form class="sb-folder-form" onSubmit=${submitFolder}>
                <input
                    ref=${inputRef}
                    type="text"
                    class="sb-folder-input"
                    aria-label="Folder name"
                    placeholder="Folder name…"
                    maxlength="40"
                    value=${folderName}
                    onInput=${(event) => setFolderName(event.currentTarget.value)}
                    onKeyDown=${(event) => {
                        if (event.key === "Escape") {
                            event.preventDefault();
                            onCancelFolder();
                        }
                    }}
                />
                <button
                    type="submit"
                    class="icon-button sb-folder-submit"
                    aria-label="Create folder"
                    title="Add"
                    disabled=${folderName.trim() === ""}
                >
                    <${Icon} name="check" size=${14} />
                </button>
                <button
                    type="button"
                    class="icon-button sb-folder-cancel"
                    aria-label="Cancel"
                    title="Cancel"
                    onClick=${onCancelFolder}
                >
                    <${Icon} name="close" size=${14} />
                </button>
            </form>`
        }
    </div>`;
}

export function PinToggleButton({ pinned, name, onToggle }) {
    const label = pinned ? `Unpin ${name}` : `Pin ${name}`;

    return html`<button
        type="button"
        class=${`icon-button sb-pin-toggle ${pinned ? "pinned" : ""}`}
        aria-label=${label}
        aria-pressed=${pinned}
        title=${label}
        onClick=${(event) => {
            event.stopPropagation();
            onToggle();
        }}
    >
        <${Icon} name="pin" size=${13} />
    </button>`;
}

/** Compact popover menu for assigning a bot or group to a folder (or back to unfoldered). */
export function FolderAssignButton({
    itemName,
    folders,
    currentFolderId,
    open,
    onToggleOpen,
    onClose,
    onAssign,
    onStartNewFolder,
}) {
    const label = `Move ${itemName} to folder`;

    return html`<${PopoverMenu}
        open=${open}
        onClose=${onClose}
        label=${label}
        className="sb-folder-menu"
        trigger=${html`<button
            type="button"
            class=${`icon-button sb-folder-btn ${currentFolderId ? "assigned" : ""} ${open ? "on" : ""}`}
            aria-label=${label}
            aria-haspopup="menu"
            aria-expanded=${open}
            title=${currentFolderId ? "Change folder" : "Move to folder"}
            onClick=${(event) => {
                event.stopPropagation();
                onToggleOpen();
            }}
        >
            <${Icon} name="folder" size=${13} />
        </button>`}
    >
        <button
            type="button"
            class=${`sb-menu-item ${currentFolderId === null ? "checked" : ""}`}
            role="menuitemradio"
            aria-checked=${currentFolderId === null}
            onClick=${() => {
                onAssign(null);
                onClose();
            }}
        >
            <span class="sb-menu-check">
                ${currentFolderId === null && html`<${Icon} name="check" size=${12} />`}
            </span>
            <span>No folder</span>
        </button>
        ${folders.map(
            (folder) => html`<button
                key=${folder.id}
                type="button"
                class=${`sb-menu-item ${currentFolderId === folder.id ? "checked" : ""}`}
                role="menuitemradio"
                aria-checked=${currentFolderId === folder.id}
                onClick=${() => {
                    onAssign(folder.id);
                    onClose();
                }}
            >
                <span class="sb-menu-check">
                    ${currentFolderId === folder.id && html`<${Icon} name="check" size=${12} />`}
                </span>
                <span class="sb-menu-label">${folder.name}</span>
            </button>`,
        )}
        <div class="sb-menu-sep" role="separator"></div>
        <button
            type="button"
            class="sb-menu-item"
            role="menuitem"
            onClick=${() => {
                onClose();
                onStartNewFolder();
            }}
        >
            <${Icon} name="plus" size=${12} />
            <span>New folder…</span>
        </button>
    <//>`;
}

/** Collapsible mixed folder section with Rename, Toggle separator, and Delete folder menu. */
export function SidebarFolderSection({
    folder,
    signals = null,
    onOpenSignal,
    menuOpen,
    reorder,
    onToggleMenu,
    onCloseMenu,
    onToggleCollapse,
    onRename,
    onToggleSeparator,
    onDelete,
    children,
}) {
    const [renaming, setRenaming] = useState(false);
    const [draftName, setDraftName] = useState(folder.name);
    const inputRef = useRef(null);

    useEffect(() => {
        if (renaming) {
            setDraftName(folder.name);
            requestAnimationFrame(() => {
                inputRef.current?.focus();
                inputRef.current?.select();
            });
        }
    }, [renaming, folder.name]);

    const submitRename = (event) => {
        event.preventDefault();
        const trimmed = draftName.trim();

        if (!trimmed) {
            return;
        }

        onRename(trimmed);
        setRenaming(false);
    };

    return html`<div class="sb-folder-block" data-folder-id=${folder.id}>
        <section class=${`sb-folder ${folder.collapsed ? "collapsed" : ""}`}>
            <div class=${`sb-folder-head-row ${menuOpen && !reorder ? "menu-open" : ""}`}>
                ${
                    renaming && !reorder
                        ? html`<form class="sb-folder-form inline" onSubmit=${submitRename}>
                              <input
                                  ref=${inputRef}
                                  type="text"
                                  class="sb-folder-input"
                                  aria-label="Rename folder"
                                  maxlength="40"
                                  value=${draftName}
                                  onInput=${(event) => setDraftName(event.currentTarget.value)}
                                  onKeyDown=${(event) => {
                                      if (event.key === "Escape") {
                                          event.preventDefault();
                                          setRenaming(false);
                                      }
                                  }}
                              />
                              <button
                                  type="submit"
                                  class="icon-button sb-folder-submit"
                                  aria-label="Save folder name"
                                  title="Save"
                                  disabled=${draftName.trim() === ""}
                              >
                                  <${Icon} name="check" size=${14} />
                              </button>
                              <button
                                  type="button"
                                  class="icon-button sb-folder-cancel"
                                  aria-label="Cancel"
                                  title="Cancel"
                                  onClick=${() => setRenaming(false)}
                              >
                                  <${Icon} name="close" size=${14} />
                              </button>
                          </form>`
                        : html`<button
                                  type="button"
                                  class="sb-folder-head"
                                  aria-expanded=${!folder.collapsed}
                                  onClick=${onToggleCollapse}
                              >
                                  <${Icon} name="down" size=${11} />
                                  <${Icon} name="folder" size=${12} />
                                  <span class="sb-folder-name">${folder.name}</span>
                                  <span class="sb-folder-count">${folder.items.length}</span>
                              </button>
                              ${
                                  reorder
                                      ? html`<div class="sb-folder-actions bot-actions">
                                            ${reorder}
                                        </div>`
                                      : html`<div class="sb-folder-end">
                                            ${
                                                folder.collapsed &&
                                                signals &&
                                                (signals.waiting.count > 0 ||
                                                    signals.failed.count > 0 ||
                                                    signals.working > 0 ||
                                                    signals.unread > 0) &&
                                                html`<div
                                                    class="sb-folder-signals"
                                                    data-part="folder-signals"
                                                >
                                                    ${
                                                        signals.waiting.count > 0 &&
                                                        html`<button
                                                            type="button"
                                                            class="sb-folder-signal is-waiting"
                                                            data-signal="waiting"
                                                            title="Open session waiting for approval"
                                                            aria-label=${`${signals.waiting.count} waiting for approval in ${folder.name}`}
                                                            onClick=${(event) => {
                                                                event.stopPropagation();
                                                                onOpenSignal?.(signals.waiting);
                                                            }}
                                                        >
                                                            ${
                                                                signals.waiting.count > 1
                                                                    ? `${signals.waiting.count} Approve`
                                                                    : "Approve"
                                                            }
                                                        </button>`
                                                    }
                                                    ${
                                                        signals.failed.count > 0 &&
                                                        html`<button
                                                            type="button"
                                                            class="sb-folder-signal is-failed"
                                                            data-signal="failed"
                                                            title="Open failed session"
                                                            aria-label=${`${signals.failed.count} failed in ${folder.name}`}
                                                            onClick=${(event) => {
                                                                event.stopPropagation();
                                                                onOpenSignal?.(signals.failed);
                                                            }}
                                                        >
                                                            ${
                                                                signals.failed.count > 1
                                                                    ? `${signals.failed.count} Failed`
                                                                    : "Failed"
                                                            }
                                                        </button>`
                                                    }
                                                    ${
                                                        signals.working > 0 &&
                                                        html`<button
                                                            type="button"
                                                            class="sb-folder-signal is-working"
                                                            data-signal="working"
                                                            title=${`${signals.working} working in ${folder.name}`}
                                                            aria-label=${`${signals.working} working in ${folder.name}`}
                                                            onClick=${onToggleCollapse}
                                                        >
                                                            ${signals.working}
                                                        </button>`
                                                    }
                                                    ${
                                                        signals.unread > 0 &&
                                                        html`<button
                                                            type="button"
                                                            class="sb-folder-signal is-unread"
                                                            data-signal="unread"
                                                            title=${`${signals.unread} unread in ${folder.name}`}
                                                            aria-label=${`${signals.unread} unread in ${folder.name}`}
                                                            onClick=${onToggleCollapse}
                                                        >
                                                            ${signals.unread}
                                                        </button>`
                                                    }
                                                </div>`
                                            }
                                            <${PopoverMenu}
                                            open=${menuOpen && !reorder}
                                            onClose=${onCloseMenu}
                                            label=${`${folder.name} options`}
                                            trigger=${html`<button
                                                type="button"
                                                class=${`icon-button sb-folder-more ${menuOpen ? "on" : ""}`}
                                                aria-label=${`${folder.name} options`}
                                                aria-haspopup="menu"
                                                aria-expanded=${menuOpen}
                                                title="Folder options"
                                                onClick=${(event) => {
                                                    event.stopPropagation();
                                                    onToggleMenu();
                                                }}
                                            >
                                                <${Icon} name="more" size=${14} />
                                            </button>`}
                                        >
                                            <button
                                                type="button"
                                                class="sb-menu-item"
                                                role="menuitem"
                                                onClick=${() => {
                                                    onCloseMenu();
                                                    setRenaming(true);
                                                }}
                                            >
                                                <${Icon} name="pencil" size=${12} />
                                                <span>Rename</span>
                                            </button>
                                            <button
                                                type="button"
                                                class="sb-menu-item"
                                                role="menuitem"
                                                onClick=${() => {
                                                    onCloseMenu();
                                                    onToggleSeparator();
                                                }}
                                            >
                                                <${Icon} name="compact" size=${12} />
                                                <span>
                                                    ${
                                                        folder.separatorAfter
                                                            ? "Hide separator"
                                                            : "Add separator below"
                                                    }
                                                </span>
                                            </button>
                                            <div class="sb-menu-sep" role="separator"></div>
                                            <button
                                                type="button"
                                                class="sb-menu-item danger"
                                                role="menuitem"
                                                onClick=${() => {
                                                    onCloseMenu();
                                                    onDelete();
                                                }}
                                            >
                                                <${Icon} name="trash" size=${12} />
                                                <span>Delete folder</span>
                                            </button>
                                        <//></div>`
                              }`
                }
            </div>
            ${
                !folder.collapsed &&
                html`<div class="sb-folder-body">
                    ${
                        folder.items.length > 0
                            ? children
                            : html`<div class="sb-folder-empty">Empty folder</div>`
                    }
                </div>`
            }
        </section>
        ${
            folder.separatorAfter &&
            html`<div class="sb-sep" role="separator" data-part="sidebar-separator"></div>`
        }
    </div>`;
}

function BesideButton({ action }) {
    return html`<button
        type="button"
        class="icon-button session-open-beside"
        aria-label=${action.label}
        title=${action.label}
        onClick=${action.run}
    >
        <${Icon} name=${action.icon} size=${15} />
    </button>`;
}

export function SidebarGroupRow({
    group,
    pane,
    botMap,
    active,
    unread = false,
    pinned,
    folders,
    currentFolderId,
    menuOpen,
    reorder,
    hideActions = false,
    onToggleMenu,
    onCloseMenu,
    onOpen,
    onTogglePin,
    onAssignFolder,
    onStartNewFolder,
}) {
    const preview = group.last ? `${group.last.name}: ${group.last.text}` : "Nothing said yet";
    const showUnread = unread && !group.waiting;

    return html`<div
        class=${`sb-group-entry ${menuOpen && !reorder ? "menu-open" : ""}`}
        data-group-id=${group.id}
    >
        <button
            type="button"
            class=${`sb-group-row ${active ? "active" : ""} ${showUnread ? "is-unread" : ""}`}
            data-part="sidebar-group-row"
            ...${hideActions ? {} : pane.drag}
            aria-current=${active ? "page" : undefined}
            title=${`${group.name} · ${preview}`}
            onClick=${onOpen}
        >
            <${SidebarGroupFaces} members=${group.members} botMap=${botMap} size=${22} />
            <span class="sb-group-text">
                <span class="sb-group-head">
                    <span class="sb-group-name">${group.name}</span>
                    ${
                        group.waiting
                            ? html`<span class="sb-wait" title="Waiting for you">Waiting</span>`
                            : showUnread &&
                              html`<span
                                  class="unread-dot"
                                  role="img"
                                  aria-label="Unread"
                                  title="Unread"
                              ></span>`
                    }
                </span>
                <span class="sb-group-last">${preview}</span>
            </span>
        </button>
        ${
            reorder
                ? html`<div class="sb-group-actions bot-actions">${reorder}</div>`
                : !hideActions &&
                  html`<div class="sb-group-actions">
                  <${BesideButton} action=${pane.action} />
                  <${PinToggleButton}
                          pinned=${pinned}
                          name=${group.name}
                          onToggle=${onTogglePin}
                      />
                      <${FolderAssignButton}
                          itemName=${group.name}
                          folders=${folders}
                          currentFolderId=${currentFolderId}
                          open=${menuOpen}
                          onToggleOpen=${onToggleMenu}
                          onClose=${onCloseMenu}
                          onAssign=${onAssignFolder}
                          onStartNewFolder=${onStartNewFolder}
                      />
                  </div>`
        }
    </div>`;
}
