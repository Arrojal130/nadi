// The Files tile: the session's folder as a tree beside a file viewer, and Changes, a review of its uncommitted
// changes. It docks beside the conversation where the Browser and People panels do (one of them at a time), and
// covers the screen on phones. Alt+E, the menu's Files tile, the launcher, or /files show it (and the top bar's folder
// button while it is open, or Alt+E, hides it); the top bar's count of changes opens it on Changes.

import { useEffect, useRef, useState } from "preact/hooks";
import { useBack } from "../shell/back.js";
import { PanelTabs } from "../shell/panel-tabs.js";
import { Splitter } from "../shell/splitter.js";
import { DiffReview, KIND_LETTERS, reloadChanges, useChanges, useWidth } from "./diff.js";
import { loadFiles, suggestFiles } from "./files.js";
import { FileReadError, FileView, fileReadError } from "./actions/file.js";
import { fileAncestors, fileInside, fileName, fileParent, joinFilePath } from "./file-path.js";
import {
    actionsFor,
    canSteer,
    navigate,
    notify,
    panelsBeside,
    readBrowserPreference,
    setFilesOpen,
    store,
    viewSynced,
} from "../sessions/stream/store.js";
import { html, Icon, Loader, Marked, shortPath, usePresence } from "../shell/ui.js";

export { setFilesOpen };

const TAB_KEY = "nadi.filesTab";
const WIDTH_KEY = "nadi.filesWidth";
/** Tree and viewer side by side from this width of the tile; one at a time below it. */
const SIDE_BY_SIDE = 600;

/** The tile is for people who can steer: the viewer reads files as Pi would. */
export const filesAvailable = () => canSteer() && store.state.conversationId !== null;

/** A literal, absolute directory opened in the regular viewer, not a new root for the chat's file tree. */
export function openWorkspaceFiles(id, path) {
    if (store.state.me?.role !== "owner") {
        return;
    }

    navigate(id);
    setFilesOpen(true, "files", { path, workspace: true });
}

/** Show or hide the tile; with `tab`, show that tab, or hide the tile if it already shows it. */
export function toggleFiles(tab) {
    const { filesOpen, filesTab } = store.state;

    if (filesOpen && (tab === undefined || tab === filesTab)) {
        setFilesOpen(false);
    } else {
        setFilesOpen(true, tab);
    }
}

function setTab(tab) {
    sessionStorage.setItem(TAB_KEY, tab);
    store.set({ filesTab: tab, filesTarget: null });
}

// ─── The tree ──────────────────────────────────────────────────────────────────────

/** Folders' entries, per conversation and folder, kept while the tile is open again and again. */
const folders = new Map();
/** How many folders are kept: the oldest go first. */
const FOLDERS_KEPT = 300;
/** Folders the tree shows open, per conversation: kept for the tab, so a reload keeps the tree as it was. */
const expandedKey = (id) => `nadi.filesTree.${id}`;

/** The file open in the tile, per conversation: kept for the tab too, so a reload after a live edit shows it again. */
const openKey = (id) => `nadi.filesOpenFile.${id}`;

function readOpen(id) {
    try {
        return JSON.parse(readBrowserPreference(sessionStorage, openKey(id)));
    } catch {
        return null;
    }
}

function readExpanded(id) {
    try {
        return new Set(JSON.parse(readBrowserPreference(sessionStorage, expandedKey(id))) ?? []);
    } catch {
        return new Set();
    }
}

/** Folders the tree never shows: git's own. */
const HIDDEN = new Set([".git"]);

/** A folder's entries, `{ entries, truncated }` or `{ entries, error }`: the kept ones at once, then read again. */
function useFolder({ id, version, revealParent }, path) {
    const key = `${id}\u0000${path}`;
    // Do not highlight a cached row before its parent confirms it is still there.
    const cached = path === revealParent ? null : folders.get(key);
    const [state, setState] = useState(() => cached ?? null);

    useEffect(() => {
        let live = true;

        if (cached) {
            setState(cached);
        }

        actionsFor(id)
            .view(path)
            .then(
                (folder) => {
                    const entries =
                        folder.kind === "folder"
                            ? folder.entries.filter((entry) => !HIDDEN.has(entry.name))
                            : [];
                    const next = { entries, truncated: folder.truncated === true };

                    // A later read may have answered first: only the latest is kept.
                    if (live) {
                        folders.delete(key);

                        if (folders.size >= FOLDERS_KEPT) {
                            folders.delete(folders.keys().next().value);
                        }

                        folders.set(key, next);
                        setState(next);
                    }
                },
                (failure) => live && setState({ entries: [], error: failure.message }),
            );

        return () => {
            live = false;
        };
    }, [key, version]);

    return state;
}

function focusRevealedRow(row) {
    if (row && !row.closest("[inert]")) {
        row.scrollIntoView({ block: "nearest" });
        row.focus({ preventScroll: true });
    }
}

/** One folder's entries in the tree, and the open folders under it. */
function TreeFolder({ path, depth, ctx }) {
    const folder = useFolder(ctx, path);

    if (folder === null) {
        return html`<div class="ft-row muted" style=${`--depth:${depth}`}>…</div>`;
    }

    if (folder.error) {
        return html`<div class="ft-row muted small" style=${`--depth:${depth}`}>${folder.error}</div>`;
    }

    return html`${folder.entries.map((entry) => {
        const full = joinFilePath(path, entry.name);
        const open = entry.dir && ctx.expanded.has(full);
        const selected = ctx.selected === full;
        const change = ctx.changed.get(full);
        const inside = entry.dir && ctx.changedDirs.has(full);

        return html`<div key=${entry.name} role="none">
            <button
                type="button"
                role="treeitem"
                aria-expanded=${entry.dir ? String(open) : undefined}
                aria-selected=${String(selected)}
                ref=${ctx.revealPath === full ? focusRevealedRow : undefined}
                class=${`ft-row ${entry.dir ? "dir" : "file"} ${selected ? "on" : ""} ${entry.name.startsWith(".") ? "dot" : ""} ${change ? `changed ${change}` : ""}`}
                style=${`--depth:${depth}`}
                data-path=${full}
                title=${entry.name}
                onClick=${() => (entry.dir ? ctx.toggle(full) : ctx.pick(full))}
            >
                ${
                    entry.dir
                        ? html`<${Icon} name="chevron" size=${11} class=${`chev ${open ? "open" : ""}`} />`
                        : html`<span class="ft-spacer"></span>`
                }
                <span class="ft-name">${entry.name}</span>
                ${inside && !open && html`<span class="ft-dot" title="Has changes"></span>`}
                ${change && html`<span class=${`ft-kind ${change}`}>${KIND_LETTERS[change]}</span>`}
            </button>
            ${open && html`<${TreeFolder} path=${full} depth=${depth + 1} ctx=${ctx} />`}
        </div>`;
    })}
    ${
        folder.truncated &&
        html`<div class="ft-row muted small" style=${`--depth:${depth}`}>
            Only the first ${folder.entries.length} are listed.
        </div>`
    }`;
}

/** Files across the whole folder that match what was typed, as the @ menu matches them. */
function Matches({ query, id, root, onPick }) {
    const found = suggestFiles(query, id, root);

    if (found.loading && found.items.length === 0) {
        return html`<p class="muted small ft-note">Listing the folder…</p>`;
    }

    if (found.items.length === 0) {
        return html`<p class="muted small ft-note">No file matches “${query}”.</p>`;
    }

    return html`<div class="ft-matches" role="listbox">
        ${found.items.map(
            (entry) => html`<button
                type="button"
                class="ft-row match"
                role="option"
                data-path=${joinFilePath(root, ...entry.path.replace(/\/$/, "").split("/"))}
                onClick=${(event) => onPick(event.currentTarget.dataset.path, entry.dir)}
            >
                <${Icon} name=${entry.dir ? "folder" : "file"} size=${14} />
                <span class="ft-name"><${Marked} text=${entry.name} hits=${entry.nameHits} /></span>
                <span class="ft-parent"><${Marked} text=${entry.parent} hits=${entry.parentHits} /></span>
            </button>`,
        )}
    </div>`;
}

// ─── The tile ──────────────────────────────────────────────────────────────────────

/** Drag the panel's left edge to resize it on wide screens, or step it with the arrow keys; a double click goes back to the usual width. */
function ResizeEdge() {
    return html`<${Splitter}
        edge="left"
        label="Resize the files tile"
        variable="--files-w"
        className="files-resize"
        min=${320}
        max=${() => innerWidth - 420}
        commit=${(width) => localStorage.setItem(WIDTH_KEY, String(width))}
        reset=${() => {
            localStorage.setItem(WIDTH_KEY, "0");
            document.documentElement.style.removeProperty("--files-w");
        }}
    />`;
}

const savedWidth = Number(readBrowserPreference(localStorage, WIDTH_KEY));

if (savedWidth > 0) {
    document.documentElement.style.setProperty("--files-w", `${savedWidth}px`);
}

/** The tree keeps expansion independently of the viewer, including after a revealed file is opened and closed. */
function useTreeFolders({ id, root, revealPath }, ref) {
    const [expanded, setExpanded] = useState(() => readExpanded(id));

    /** Change which folders are open, and keep that for the tab. */
    const update = (change) =>
        setExpanded((before) => {
            const next = change(before);

            sessionStorage.setItem(expandedKey(id), JSON.stringify([...next]));

            return next;
        });

    /** Scroll the tree to a path's row, once its folder has loaded, while the tile is open. */
    const scrollToRow = (path, tries = 12) => {
        if (!ref.current) {
            return;
        }

        const row = ref.current.querySelector(`.ft-row[data-path="${CSS.escape(path)}"]`);

        if (row) {
            row.scrollIntoView({ block: "nearest" });
        } else if (tries > 0) {
            setTimeout(() => scrollToRow(path, tries - 1), 100);
        }
    };

    /** Open the folders down to a path, and with `self` the path itself, so the tree shows it. */
    const reveal = (path, self = false) => {
        const ancestors = fileAncestors(path, root, self);

        if (ancestors.length > 0) {
            update((before) => new Set([...before, ...ancestors]));
        }

        scrollToRow(path);
    };

    useEffect(() => {
        if (revealPath) {
            reveal(revealPath);
        }
    }, [revealPath, root]);

    const toggle = (path) =>
        update((before) => {
            const next = new Set(before);

            if (next.has(path)) {
                next.delete(path);
            } else {
                next.add(path);
            }

            return next;
        });

    return { expanded, reveal, foldAll: () => update(() => new Set()), toggle };
}

/**
 * The Files tab: the tree, a filter over every file in the folder, and the open file. `covering`: the tile covers the
 * screen and is not on its way out, so back closes a file that hides the tree.
 */
function FilesTab({ source, changes, covering }) {
    const { id, root, head } = source;
    const [query, setQuery] = useState("");
    const [version, setVersion] = useState(0);
    const ref = useRef(null);
    const width = useWidth(ref);
    const side = width >= SIDE_BY_SIDE;
    const { expanded, reveal, foldAll, toggle } = useTreeFolders(source, ref);
    const { selected, selectedRow, pick, opened } = useFileSelection(source, reveal);

    /** Close the file, as back does: where it covers the tree, back to the tab it came from. */
    const closeFile = () => {
        const from = selected?.from;

        pick(null);

        // After the rest of this back: when it closes the tile too (back to the list), the tile's tab stays as it is.
        if (!side && from && from !== "files") {
            queueMicrotask(() => store.state.filesOpen && setTab(from));
        }
    };

    useEffect(() => {
        if (query !== "") {
            loadFiles({}, id, root);
        }
    }, [query === "", id, root]);

    /** Arrows move through the tree as in an editor's: up and down, right opens a folder, left closes it or goes up. */
    const onTreeKey = (event) => {
        const rows = [...event.currentTarget.querySelectorAll(".ft-row[data-path]")];
        const at = rows.indexOf(document.activeElement);

        if (
            !["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
        ) {
            return;
        }

        event.preventDefault();

        if (event.key === "Home" || event.key === "End" || at < 0) {
            rows[event.key === "End" ? rows.length - 1 : 0]?.focus();

            return;
        }

        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            rows[
                Math.max(0, Math.min(rows.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))
            ]?.focus();
        } else {
            moveFolderFocus(rows, at, event.key === "ArrowRight", expanded, toggle);
        }
    };

    const changed = new Map();
    const changedDirs = new Set();

    if (changes?.repo) {
        for (const file of changes.files) {
            const full = `${changes.repo.root}/${file.path}`;

            changed.set(full, file.kind);

            for (let at = full.lastIndexOf("/"); at > 0; at = full.lastIndexOf("/", at - 1)) {
                changedDirs.add(full.slice(0, at));
            }
        }
    }

    const ctx = {
        id,
        expanded,
        selected: selectedRow,
        revealPath: source.revealPath,
        revealParent: source.revealParent,
        changed,
        changedDirs,
        version: `${version}:${head}`,
        toggle,
        pick,
    };

    // Where the file covers the tree, back goes back to the tree; the file slides away over it (kept a moment after).
    useBack(covering && Boolean(selected) && width > 0 && !side, closeFile);
    const [kept] = usePresence(selected, 240);
    const shown = selected ?? (side ? null : kept);
    const covered = !side && Boolean(selected);
    const name = shown && fileName(shown.resolved ?? shown.path);
    const coveredNow = useRef(covered);

    coveredNow.current = covered;
    // Focus follows the file: into its header when it covers the tree (whose row it was on goes inert), and back to
    // its row when it goes, unless something else took focus meanwhile.
    useEffect(() => {
        if (!covered) {
            return undefined;
        }

        const box = ref.current;
        const path = selected.resolved ?? selected.path;

        if (document.activeElement === document.body || box?.contains(document.activeElement)) {
            box?.querySelector(".ft-view:not(.leaving) .ft-view-head button")?.focus({
                preventScroll: true,
            });
        }

        return () => {
            const left = document.activeElement;

            if (
                !coveredNow.current &&
                box?.isConnected &&
                (left === document.body || box.querySelector(".ft-view")?.contains(left))
            ) {
                box.querySelector(`.ft-row[data-path="${CSS.escape(path)}"]`)?.focus({
                    preventScroll: true,
                });
            }
        };
    }, [covered, selected?.path]);

    return html`<div class=${`ft ${side ? "side" : ""}`} ref=${ref}>
        <div
            class="ft-pane"
            inert=${covered}
            aria-hidden=${covered ? "true" : undefined}
        >
            <div class="ft-tools">
                <input
                    type="search"
                    class="ft-filter"
                    placeholder="Go to file"
                    disabled=${source.parentRoot}
                    value=${query}
                    onInput=${(event) => setQuery(event.currentTarget.value)}
                    onKeyDown=${(event) => {
                        if (event.key === "Escape" && query !== "") {
                            event.stopPropagation();
                            setQuery("");
                        } else if (event.key === "ArrowDown") {
                            event.preventDefault();
                            ref.current?.querySelector(".ft-tree .ft-row[data-path]")?.focus();
                        }
                    }}
                    autocapitalize="off"
                    autocomplete="off"
                    spellcheck="false"
                />
                <button
                    class="icon-button"
                    type="button"
                    title="Fold every folder"
                    aria-label="Fold every folder"
                    onClick=${foldAll}
                >
                    <${Icon} name="down" size=${15} />
                </button>
                <button
                    class="icon-button"
                    type="button"
                    title="Look again"
                    aria-label="Refresh"
                    onClick=${() => {
                        folders.clear();
                        setVersion(version + 1);
                        source.refreshChanges?.();
                    }}
                >
                    <${Icon} name="reload" size=${15} />
                </button>
            </div>
            <div class="ft-tree" role="tree" aria-label="Files" onKeyDown=${onTreeKey}>
                ${
                    query === ""
                        ? html`<${TreeFolder} path=${root} depth=${0} ctx=${ctx} />`
                        : html`<${Matches}
                              query=${query}
                              id=${id}
                              root=${root}
                              onPick=${(path, dir) => {
                                  setQuery("");

                                  if (dir) {
                                      reveal(path, true);
                                  } else {
                                      pick(path);
                                  }
                              }}
                          />`
                }
            </div>
        </div>
        ${
            shown
                ? html`<div
                      class=${`ft-view ${selected ? "" : "leaving"}`}
                      inert=${!selected}
                      tabindex="-1"
                      onKeyDown=${(event) => {
                          // Esc goes back to the tree, as back does, where the file covers it.
                          if (covered && event.key === "Escape" && !event.defaultPrevented) {
                              event.preventDefault();
                              closeFile();
                          }
                      }}
                  >
                      <div class="ft-view-head">
                          ${
                              !side &&
                              html`<button
                                  class="icon-button"
                                  type="button"
                                  aria-label=${shown.from === "changes" ? "Back to Changes" : "Back to the files"}
                                  onClick=${closeFile}
                              >
                                  <${Icon} name="back" size=${22} />
                              </button>`
                          }
                          <strong class="ft-view-name" title=${shown.resolved ?? shown.path}>${name}</strong>
                          ${
                              side &&
                              html`<button
                                  class="icon-button"
                                  type="button"
                                  aria-label="Close the file"
                                  title="Close the file"
                                  onClick=${closeFile}
                              >
                                  <${Icon} name="close" size=${16} />
                              </button>`
                          }
                      </div>
                      <${FileView}
                          key=${`${shown.path}:${shown.line ?? ""}:${head}`}
                          path=${shown.path}
                          line=${shown.line}
                          refresh=${shown.n}
                          sourceSessionId=${id}
                          onFile=${(file) => opened(shown, file)}
                          onOpen=${({ path }) => pick(path, undefined, undefined, shown.workspace)}
                      />
                  </div>`
                : side &&
                  html`<div class="ft-view ft-empty">
                      <${Icon} name="file" size=${26} />
                      <p class="muted small">Pick a file to read it here.</p>
                  </div>`
        }
    </div>`;
}

/** Right expands or enters a folder; left folds it or focuses its parent. */
function moveFolderFocus(rows, at, enter, expanded, toggle) {
    const row = rows[at];
    const path = row.dataset.path;
    const dir = row.classList.contains("dir");
    const open = expanded.has(path);

    if (enter) {
        if (dir && open) {
            rows[at + 1]?.focus();
        } else if (dir) {
            toggle(path);
        }
    } else if (dir && open) {
        toggle(path);
    } else {
        const parent = fileParent(path);

        rows.find((each) => each.dataset.path === parent)?.focus();
    }
}

/** A view resolves relative and home paths on the source; only its returned path is revealed in the tree. */
function useFileSelection({ id, root, foreign, target, revealPath }, reveal) {
    const [selected, setSelected] = useState(() => (foreign || target ? null : readOpen(id)));
    const picks = useRef(0);
    const onHost = target?.workspace && viewSynced(id) ? store.state.view.agent?.onHost : undefined;

    const pick = (path, line, from, workspace) => {
        const temporary = path === null ? selected?.workspace : workspace;

        if (!foreign && !temporary) {
            sessionStorage.setItem(openKey(id), JSON.stringify(path === null ? null : { path }));
        }

        setSelected(path === null ? null : { path, line, from, workspace, n: ++picks.current });
    };

    useEffect(() => {
        if (!target || target.reveal || target !== store.state.filesTarget || root === "") {
            return;
        }

        if (target.workspace && onHost === undefined) {
            return;
        }

        // For a foreign request this also pins the tree after Back from the file.
        if (!foreign) {
            store.set({ filesTarget: null });
        }

        if (target.workspace && !onHost) {
            notify(
                "error",
                "Open this workspace from a chat on this machine, not on the shared computer.",
            );
        } else {
            pick(target.path, target.line, target.from, target.workspace);
        }
    }, [target, root, onHost]);

    const opened = (request, file) => {
        if (!file) {
            return;
        }

        setSelected((before) => {
            if (before?.path !== request.path || before.n !== request.n) {
                return before;
            }

            return { ...before, resolved: file.path, folder: file.kind === "folder" };
        });
    };

    useEffect(() => {
        if (selected?.resolved) {
            reveal(selected.resolved, selected.folder);
        }
    }, [selected?.resolved, selected?.n]);

    const selectedRow = selected?.resolved ?? selected?.path ?? revealPath;

    return { selected, selectedRow, pick, opened };
}

/** Even the temporary parent of an outside-cwd file is opened through the source session's existing guard. */
async function readFilesRoot(id, revealPath, signal) {
    const { view } = actionsFor(id);
    const cwd = await view(".", { signal }).catch((failure) => {
        if (!revealPath || signal.aborted) {
            throw failure;
        }

        // The source cwd could have gone away independently of the already-read absolute file.
        return null;
    });

    const revealParent = revealPath && fileParent(revealPath);

    if (cwd && (!revealPath || fileInside(revealPath, cwd.path))) {
        return { root: cwd.path, revealParent };
    }

    const parent = await view(revealParent, { signal });

    if (parent.kind !== "folder") {
        return { error: "This folder is unavailable." };
    }

    return { root: parent.path, revealParent: parent.path, parentRoot: true };
}

function useSourceRoot(id, lookup, reveal) {
    const [result, setResult] = useState(null);
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        if (!lookup) {
            return undefined;
        }

        const request = new AbortController();

        const resolved = (details) => {
            if (!request.signal.aborted) {
                setResult({ reveal, attempt, ...details });
            }
        };

        readFilesRoot(id, reveal?.path, request.signal).then(resolved, (failure) =>
            resolved({ error: fileReadError(failure) }),
        );

        return () => request.abort();
    }, [id, lookup, reveal, attempt]);

    const current = lookup && result?.reveal === reveal && result.attempt === attempt ? result : {};

    return { result: current, retry: () => setAttempt((n) => n + 1) };
}

function useFileSource(id) {
    const { conversationId, filesTarget, view } = store.state;
    const foreign = id !== conversationId;
    const reveal = filesTarget?.reveal ? filesTarget : null;
    const revealPath = reveal?.path;
    const lookup = foreign || reveal !== null;
    const { result, retry } = useSourceRoot(id, lookup, reveal);
    const { root: sourceRoot = "", revealParent, parentRoot, error } = result;
    const root = lookup ? sourceRoot : (view.agent?.cwd ?? view.conversation?.cwd ?? "");

    return {
        id,
        foreign,
        target: filesTarget,
        root,
        revealPath,
        revealParent,
        parentRoot,
        error,
        retry,
        // A different branch has other files. The receiver's branch says nothing about a foreign tree.
        head: foreign ? "" : JSON.stringify(view.branch),
        refreshChanges: foreign ? null : () => reloadChanges(id),
    };
}

function SourceFilesTab(props) {
    const { root, error, retry } = props.source;

    if (error) {
        return html`<${FileReadError} error=${error} retry=${retry} />`;
    }

    if (root === "") {
        return html`<div class="ft"><${Loader} label="Opening the folder" /></div>`;
    }

    return html`<${FilesTab} key=${JSON.stringify([root, props.source.revealPath])} ...${props} />`;
}

export function FilesPanel({ leaving = false }) {
    const { filesTarget, conversationId } = store.state;
    const id = filesTarget?.sourceSessionId ?? conversationId;
    const beside = panelsBeside();

    // Keep the panel's Back layer when only its file source changes.
    useBack(!beside && !leaving, () => setFilesOpen(false));

    return html`<${SourceFilesPanel} key=${id} id=${id} leaving=${leaving} beside=${beside} />`;
}

function SourceFilesPanel({ id, leaving, beside }) {
    const { filesTab, server } = store.state;
    const source = useFileSource(id);
    const { root, foreign } = source;
    const { changes } = useChanges(!foreign);
    // Pi's edits git does not list count too: outside a repository, they are all there is.
    const count = changes ? changes.files.length + changes.piOnly.length : 0;

    return html`<section
        class=${`files-tile window ${leaving ? "leaving" : ""}`}
        data-part="files-panel"
        data-state=${leaving ? "closing" : undefined}
        role=${beside ? undefined : "dialog"}
        aria-modal=${beside ? undefined : "true"}
        aria-label="Files"
        tabindex="-1"
        inert=${leaving}
    >
        <${ResizeEdge} />
        <${PanelTabs}
            active=${filesTab}
            beside=${beside}
            count=${count}
            extra=${html`<span class="files-root" title=${root}>
                ${shortPath(root, foreign ? undefined : server?.home)}
            </span>`}
        />
        <div class="files-body" role="tabpanel" aria-label="Files" hidden=${filesTab !== "files"}>
            <${SourceFilesTab}
                source=${source}
                changes=${foreign ? null : changes}
                covering=${!beside && !leaving}
            />
        </div>
        <div
            class="files-body"
            role="tabpanel"
            aria-label="Changes"
            hidden=${filesTab !== "changes"}
        >
            <${DiffReview} active=${filesTab === "changes"} covering=${!beside && !leaving} />
        </div>
    </section>`;
}

/** The top bar's button while the tile is open: hides it. Closed, the tile opens from the menu's tiles and Alt+E. */
export function FilesButton() {
    const { filesOpen } = store.state;

    if (!filesAvailable()) {
        return null;
    }

    // Out of the top bar where its pane is narrow (a phone's): the menu's tiles, Alt+E, and a swipe left open it.
    return html`<button
        class=${`icon-button top-toggle ${filesOpen ? "on" : ""}`}
        aria-label="Files"
        aria-pressed=${filesOpen}
        title="Files and changes (Alt+E)"
        onClick=${() => toggleFiles()}
    >
        <${Icon} name="folder" size=${18} />
    </button>`;
}
