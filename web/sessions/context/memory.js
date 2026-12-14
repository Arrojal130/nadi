// Memory: the lessons Pi keeps across sessions, and any active memory engine extension panel.
import { useEffect, useState } from "preact/hooks";
import { tabPanelId, Tabs } from "../../shell/controls.js";
import {
    ExtensionMemoryPanel,
    extensionMemoryPanels,
    hasMemoryPanels,
} from "../../extensions/extension-ui.js";
import { mainBot } from "../../extensions/nadi.js";
import {
    api,
    attempt,
    closeSettings,
    closeSheet,
    navigate,
    notify,
    openSettings,
    store,
} from "../stream/store.js";
import { composing, html, Sheet, timeAgo } from "../../shell/ui.js";

/** Whether Nadi's built-in native Memory extension (`pocket-memory`) is enabled. */
export const nativeMemoryEnabled = () =>
    store.state.server?.extensions?.includes("pocket-memory") === true;

/**
 * Native Nadi memory availability (for `/remember`, message "Remember…", and native lesson cards).
 * Kept native-only so those actions never target missing routes when native Memory is turned off.
 */
export const memoryAvailable = (id) =>
    (id ?? store.state.conversationId) !== null && nativeMemoryEnabled();

/** Whether the conversation ⋯ → Memory entry should show (active engine, or owner empty state). */
export const anyMemoryAvailable = (id) =>
    (id ?? store.state.conversationId) !== null &&
    (store.state.me?.role === "owner" || nativeMemoryEnabled() || hasMemoryPanels());

/** Whether Settings → Memory should show (active engine, or owner empty state). */
export const settingsMemoryAvailable = () =>
    store.state.me?.role === "owner" || nativeMemoryEnabled() || hasMemoryPanels();

const path = (id, rest = "", pendingOnly = false) =>
    `c/${id}/memory${rest}${pendingOnly ? "?pending=all" : ""}`;

/** The lessons last fetched, keyed by person, conversation, and view: the menu can show its hint while asking again. */
let last = null;
/**
 * The fetch under way for each conversation, `{ rev, promise }`: the sheet, the menu, and each memory call ask once
 * together, the main bot's calls and the open session's too.
 */
const asking = new Map();

function fetchLessons(id, rev, key, pendingOnly) {
    const fetching = asking.get(key);

    if (fetching?.rev === rev) {
        return fetching.promise;
    }

    const asked = { rev, promise: api(path(id, "", pendingOnly)) };

    asking.set(key, asked);
    // A fetch that failed is not kept: the next one asks again.
    asked.promise.catch(() => {
        if (asking.get(key) === asked) {
            asking.delete(key);
        }
    });

    return asked.promise;
}

/**
 * The lessons that apply in conversation `id` (the one open when absent), fetched when it shows and again whenever
 * they change on the server.
 */
export function useMemory(conversationId, pendingOnly = false) {
    const id = conversationId ?? store.state.conversationId;
    const { me } = store.state;
    const key = `${me?.id}:${me?.role}:${id}:${pendingOnly ? "pending" : "applying"}`;
    // Followed here, not read from the render: a call's card in the conversation is not drawn again on every change.
    const revision = (state) => `${state.memoryRev ?? 0}:${state.streamId ?? ""}`;
    const [rev, setRev] = useState(() => revision(store.state));

    useEffect(() => store.subscribe((state) => setRev(revision(state))), []);
    const on = memoryAvailable(id) && (!pendingOnly || me?.role === "owner");
    const [data, setData] = useState(last?.key === key ? last : null);
    // Asked again a few times when a fetch fails (a dropped connection, a restart), rather than loading for ever.
    const [retry, setRetry] = useState(0);

    useEffect(() => {
        let live = true;
        let timer;

        if (!on) {
            return undefined;
        }

        fetchLessons(id, rev, key, pendingOnly).then(
            (fetched) => {
                if (live) {
                    // An older running server ignores the new query: never label its scoped view as an all-project queue.
                    last = {
                        key,
                        data:
                            pendingOnly && fetched.pendingAll !== true
                                ? { restartRequired: true }
                                : fetched,
                    };
                    setData(last);
                }
            },
            () => {
                if (live && retry < 3) {
                    timer = setTimeout(() => setRetry(retry + 1), 2000 * (retry + 1));
                }
            },
        );

        return () => {
            live = false;
            clearTimeout(timer);
        };
    }, [key, rev, on, retry]);

    return !on ? null : data?.key === key ? data.data : last?.key === key ? last.data : null;
}

/** Fetch again after a write here, without waiting for the server's word. */
function refresh() {
    store.set((state) => ({ memoryRev: (state.memoryRev ?? 0) + 1 }));
}

/** Value shown on the conversation ⋯ → Memory menu row for native or extension engines. */
export function memoryMenuValue(data) {
    if (!memoryAvailable()) {
        return extensionMemoryPanels()[0]?.label ?? "Off";
    }

    if (!data) {
        return "";
    }

    const waiting = data.owner
        ? data.lessons.filter((lesson) => lesson.pending || lesson.proposal).length
        : 0;

    if (waiting > 0) {
        return `${waiting} to approve`;
    }

    const live = data.lessons.filter((lesson) => !lesson.pending).length;

    return live > 0 ? String(live) : "";
}

/** Save a lesson by hand: for this project, or everywhere. */
export async function remember(text, scope = "project", conversationId) {
    const id = conversationId ?? store.state.conversationId;
    const lesson = await api(path(id), { text, scope });

    refresh();

    return lesson;
}

/** What the owner saw waiting, sent with Approve: the server approves only if it still waits. */
function approval(lesson) {
    if (lesson.pending) {
        return { text: lesson.text };
    }

    return lesson.proposal?.forget ? { forget: true } : { text: lesson.proposal?.text };
}

/** Who saved a lesson, and where it came from, in a line. */
function Source({ lesson }) {
    const { me } = store.state;
    const who = lesson.byPi ? "Pi" : lesson.by === me?.id ? "you" : lesson.byName;

    const open = (event) => {
        event.preventDefault();
        closeSheet();
        closeSettings();
        navigate(lesson.from.id);
    };

    return html`<div class="muted small lesson-source">
        <span>${who}</span>
        ${lesson.byPi && lesson.by !== me?.id && html`<span> for ${lesson.byName}</span>`}
        ${
            lesson.from &&
            html` · <a href=${`/s/${lesson.from.id}`} onClick=${open}>${lesson.from.title}</a>`
        }
        <span> · ${timeAgo(lesson.updatedAt ?? lesson.createdAt)}</span>
        ${(lesson.pending || lesson.proposal) && html`<span> · for ${reach(lesson)}</span>`}
    </div>`;
}

/** Where a lesson applies, said where it waits: everywhere's reach every session. */
const reach = (lesson) =>
    lesson.scope === "everywhere"
        ? "everywhere: every session"
        : (lesson.projectName ?? "this project");

/** One lesson: its text, where it came from, and what this person may do with it. */
function Lesson({ lesson, data, conversationId, pendingOnly = false }) {
    const id = conversationId ?? store.state.conversationId;
    const [draft, setDraft] = useState(null);
    const [forgetting, setForgetting] = useState(false);
    const act = (rest, body = {}, done = "") =>
        attempt(async () => {
            // Fetched again either way: after a refusal (it changed since), the sheet shows what waits now.
            try {
                await api(path(id, `/${encodeURIComponent(lesson.id)}${rest}`, pendingOnly), body);
            } finally {
                refresh();
            }

            setDraft(null);
            setForgetting(false);

            if (done) {
                notify("info", done);
            }
        });
    const approving = data.owner && (lesson.pending || lesson.proposal);
    const withdrawing = !data.owner && lesson.proposal?.mine;

    if (draft !== null) {
        return html`<div class="lesson">
            <textarea
                rows="3"
                autofocus
                maxlength=${data.limits.text}
                value=${draft}
                onInput=${(event) => setDraft(event.currentTarget.value)}
            ></textarea>
            <div class="row lesson-actions">
                <button class="button small ghost" onClick=${() => setDraft(null)}>Cancel</button>
                <button
                    class="button small primary"
                    disabled=${draft.trim() === ""}
                    onClick=${() => act("", { text: draft })}
                >
                    Save
                </button>
            </div>
        </div>`;
    }

    return html`<div class=${`lesson ${lesson.pending ? "pending" : ""}`}>
        <div class="lesson-text">${lesson.text}</div>
        ${
            lesson.proposal &&
            html`<div class="lesson-proposal">
                <span class="muted small">
                    ${lesson.proposal.byPi ? "Pi" : lesson.proposal.mine ? "You" : lesson.proposal.byName} ${lesson.proposal.forget ? "proposes forgetting it." : "proposes:"}
                </span>
                ${lesson.proposal.text && html`<div class="lesson-text">${lesson.proposal.text}</div>`}
            </div>`
        }
        ${
            (lesson.pending || lesson.proposal) &&
            !data.owner &&
            html`<div class="muted small">Waits for the owner's approval; until then Pi goes on as before.</div>`
        }
        <div class="lesson-foot">
            <${Source} lesson=${lesson} />
            ${
                (lesson.mine || approving || withdrawing) &&
                html`<div class="row lesson-actions">
                    ${
                        approving &&
                        html`<button
                            class="button small primary"
                            onClick=${() =>
                                act(
                                    "/approve",
                                    approval(lesson),
                                    "Approved: Pi goes by it from its next message.",
                                )}
                        >
                            Approve
                        </button>`
                    }
                    ${
                        (approving || withdrawing) &&
                        html`<button class="button small ghost" onClick=${() => act("/discard")}>
                            ${approving ? "Discard" : "Withdraw"}
                        </button>`
                    }
                    ${
                        lesson.mine &&
                        html`<button
                            class="button small ghost"
                            onClick=${() => setDraft(lesson.text)}
                        >
                            Edit
                        </button>`
                    }
                    ${
                        lesson.mine &&
                        !(approving && lesson.pending) &&
                        html`<button
                            class=${`button small ghost ${forgetting ? "danger" : ""}`}
                            onClick=${() => (forgetting ? act("/remove") : setForgetting(true))}
                            onBlur=${() => setForgetting(false)}
                        >
                            ${forgetting ? "Forget it" : "Forget"}
                        </button>`
                    }
                </div>`
            }
        </div>
    </div>`;
}

/** A group of lessons with its title, or nothing when it has none. */
function Group({ title, lessons, data, empty, conversationId, pendingOnly = false }) {
    return html`<div class="group">
        <div class="group-title">${title}</div>
        ${lessons.length === 0 && empty && html`<p class="muted small">${empty}</p>`}
        ${
            lessons.length > 0 &&
            html`<div class="sheet-list">
                ${lessons.map(
                    (lesson) => html`<${Lesson}
                        key=${lesson.id}
                        lesson=${lesson}
                        data=${data}
                        conversationId=${conversationId}
                        pendingOnly=${pendingOnly}
                    />`,
                )}
            </div>`
        }
    </div>`;
}

function NativeLessonAdd({ id, data, initial }) {
    const [text, setText] = useState(initial);
    const [scope, setScope] = useState("project");
    const [busy, setBusy] = useState(false);
    const chosen = data.project ? scope : "everywhere";

    const add = () => {
        if (busy || text.trim() === "") {
            return;
        }

        setBusy(true);
        attempt(async () => {
            const lesson = await remember(text, chosen, id);

            setText("");
            notify(
                "info",
                lesson.pending
                    ? "Saved. Pi uses it once the owner approves it."
                    : "Saved. Pi gets it from its next message.",
            );
        }).finally(() => setBusy(false));
    };

    return html`<div class="lesson-add">
        <textarea
            rows="2"
            placeholder="e.g. Run the tests with npm test; the browser tests need Chromium."
            maxlength=${data.limits.text}
            value=${text}
            onInput=${(event) => setText(event.currentTarget.value)}
            onKeyDown=${(event) => {
                if (event.key === "Enter" && !event.shiftKey && !composing(event)) {
                    event.preventDefault();
                    add();
                }
            }}
        ></textarea>
        <div class="row">
            ${
                data.project &&
                html`<div class="segmented grow" role="radiogroup" aria-label="For">
                    <button
                        role="radio"
                        aria-checked=${chosen === "project" ? "true" : "false"}
                        class=${chosen === "project" ? "on" : ""}
                        onClick=${() => setScope("project")}
                    >
                        This project
                    </button>
                    <button
                        role="radio"
                        aria-checked=${chosen === "everywhere" ? "true" : "false"}
                        class=${chosen === "everywhere" ? "on" : ""}
                        onClick=${() => setScope("everywhere")}
                    >
                        Everywhere
                    </button>
                </div>`
            }
            <button class="button primary" disabled=${busy || text.trim() === ""} onClick=${add}>
                Remember
            </button>
        </div>
    </div>`;
}

function NativeMemoryGroups({ id, data, initial, waiting, shown }) {
    return html`<p class="muted small">
            Short lessons Pi keeps across sessions: how to build and test, gotchas, conventions, preferences. ${data.project ? html`Those for <b>${data.project.name}</b> go to every session in it, worktrees too; the rest go everywhere.` : "Lessons for everywhere reach every session."} Pi saves the owner's as it learns, and they count at once: check them now and then, as what Pi read could talk it into a bad one. A guest's wait for the owner.
        </p>
        ${data.canWrite && html`<${NativeLessonAdd} id=${id} data=${data} initial=${initial} />`}
        ${
            waiting.length > 0 &&
            html`<${Group}
                title=${`To approve · ${waiting.length}`}
                lessons=${waiting}
                data=${data}
                conversationId=${id}
            />`
        }
        ${
            data.project &&
            html`<${Group}
                title=${`This project: ${data.project.name}`}
                lessons=${shown.filter((lesson) => lesson.scope === "project")}
                data=${data}
                conversationId=${id}
                empty="Nothing yet."
            />`
        }
        <${Group}
            title="Everywhere"
            lessons=${shown.filter((lesson) => lesson.scope === "everywhere")}
            data=${data}
            conversationId=${id}
            empty="Nothing yet."
        />`;
}

/** Native Nadi conversation memory body (lessons for this project and everywhere). */
function NativeMemoryBody({ draft: initial = "", conversationId, pendingOnly = false }) {
    const id = conversationId ?? store.state.conversationId;
    const data = useMemory(id, pendingOnly);

    if (pendingOnly && store.state.me?.role !== "owner") {
        return html`<p class="muted">Only the owner can review pending memories.</p>`;
    }

    if (id === null || id === undefined) {
        return html`<p class="muted small">
            Open a conversation to view or add native Nadi lessons, or switch memory engines in Settings → Extensions.
        </p>`;
    }

    if (!data) {
        return html`<p class="muted">Loading…</p>`;
    }

    if (pendingOnly && data.restartRequired) {
        return html`<p class="muted">
            Restart the server from Settings → Restart server to review pending memories across projects.
        </p>`;
    }

    const waiting = data.owner
        ? data.lessons.filter((lesson) => lesson.pending || lesson.proposal)
        : [];

    if (pendingOnly) {
        return html`<p class="muted small">
                Memories waiting for your approval, across every project and everywhere. Approve only what you want Pi to keep; until then Pi goes on as before.
            </p>
            <${Group}
                title=${`To approve · ${waiting.length}`}
                lessons=${waiting}
                data=${data}
                conversationId=${id}
                pendingOnly=${true}
                empty="No memories waiting for approval."
            />`;
    }

    const shown = data.lessons.filter((lesson) => !waiting.includes(lesson));

    return html`<${NativeMemoryGroups}
        id=${id}
        data=${data}
        initial=${initial}
        waiting=${waiting}
        shown=${shown}
    />`;
}

/** Native Nadi Settings view: shows the owner's all-project pending queue without needing an open chat. */
function NativeMemorySettings() {
    const owner = store.state.me?.role === "owner";
    const main = owner ? mainBot() : null;

    if (main) {
        return html`<${NativeMemoryBody} conversationId=${main.id} pendingOnly=${true} />`;
    }

    const id = store.state.conversationId ?? store.state.sessions[0]?.id ?? null;

    if (id === null) {
        return html`<p class="muted small">
            Nadi's built-in Memory is active. Start a conversation to view or add lessons, or enable another memory extension in Settings → Extensions.
        </p>`;
    }

    return html`<${NativeMemoryBody} conversationId=${id} />`;
}

function activeMemoryPanels() {
    const panels = [];

    if (nativeMemoryEnabled()) {
        panels.push({ id: "native:memory", label: "Memory", kind: "native" });
    }

    for (const ext of extensionMemoryPanels()) {
        panels.push({ id: ext.key, label: ext.label, kind: "extension", panel: ext });
    }

    return panels;
}

/** Shared memory engine host: direct for 1 active engine, accessible Tabs for 2+, clear empty state for 0. */
function MemoryPanelHost({ mode, conversationId, draft = "", close }) {
    const panels = activeMemoryPanels();
    const [picked, setPicked] = useState(() => panels[0]?.id ?? null);
    const active = panels.find((each) => each.id === picked) ?? panels[0] ?? null;

    useEffect(() => {
        if (active && active.id !== picked) {
            setPicked(active.id);
        }
    }, [active?.id, picked]);

    if (panels.length === 0) {
        // In Settings → Memory the engine choice sits right above; elsewhere, a way there.
        if (mode === "settings") {
            return html`<div class="memory-empty">
                <p class="muted small">No memory engine is on. Choose one above.</p>
            </div>`;
        }

        return html`<div class="memory-empty">
            <p class="muted small">No memory engine is on. Choose one in Settings → Memory.</p>
            <button
                type="button"
                class="button small"
                onClick=${() => {
                    close?.();
                    openSettings("memory");
                }}
            >
                Open Memory settings
            </button>
        </div>`;
    }

    const renderPanel = (entry) => {
        if (entry.kind === "native") {
            return mode === "settings"
                ? html`<${NativeMemorySettings} />`
                : html`<${NativeMemoryBody} draft=${draft} conversationId=${conversationId} />`;
        }

        return html`<${ExtensionMemoryPanel}
            key=${`${entry.id}:${mode}:${conversationId ?? ""}`}
            panel=${entry.panel}
            mode=${mode}
            conversationId=${conversationId}
            close=${close}
        />`;
    };

    if (panels.length === 1) {
        return renderPanel(panels[0]);
    }

    return html`<div class="memory-tabs-host">
        <${Tabs}
            label="Memory engines"
            prefix="memory-engine"
            tabs=${panels.map(({ id, label }) => ({ id, label }))}
            current=${active.id}
            onPick=${setPicked}
        />
        <div
            role="tabpanel"
            id=${tabPanelId("memory-engine")}
            aria-labelledby=${`memory-engine-tab-${active.id}`}
        >
            ${renderPanel(active)}
        </div>
    </div>`;
}

/** Settings → Memory page: renders the active memory engine directly, or tabs when multiple are active. */
export function MemorySettingsPage() {
    return html`<${MemoryPanelHost} mode="settings" conversationId=${store.state.conversationId} />`;
}

/** Conversation ⋯ → Memory sheet: native Memory, an extension memory panel, or tabs if multiple are active. */
export function MemorySheet({ draft = "", conversationId, pendingOnly = false }) {
    const id = conversationId ?? store.state.conversationId;

    if (pendingOnly) {
        return html`<${Sheet} title="Pending memories" onClose=${closeSheet}>
            <${NativeMemoryBody} conversationId=${id} pendingOnly=${true} />
        <//>`;
    }

    const panels = activeMemoryPanels();
    const title =
        panels.length === 1 && panels[0].kind === "extension" ? panels[0].label : "Memory";

    return html`<${Sheet} title=${title} onClose=${closeSheet}>
        <${MemoryPanelHost}
            mode="conversation"
            conversationId=${id}
            draft=${draft}
            close=${closeSheet}
        />
    <//>`;
}

/**
 * Under Pi's memory call: what became of the lesson it saved, changed, or forgot, in conversation `conversationId` (the
 * one open when absent). While it waits, the owner reads it and approves or discards it right here, without opening
 * the sheet.
 */
export function LessonCall({ lessonId, conversationId }) {
    const id = conversationId ?? store.state.conversationId;
    const data = useMemory(id);

    if (!data) {
        return null;
    }

    const lesson = data.lessons.find((each) => each.id === lessonId);
    // Fetched again either way: after a refusal (it changed since), the card shows what waits now.
    const act = (rest, body, done) =>
        attempt(async () => {
            try {
                await api(path(id, `/${encodeURIComponent(lessonId)}${rest}`), body);
            } finally {
                refresh();
            }

            notify("info", done);
        });

    // One waiting for the owner is hidden from others: say nothing rather than that it is gone.
    if (!lesson) {
        return data.owner
            ? html`<div class="lesson-call muted small">No longer in memory.</div>`
            : null;
    }

    if (!lesson.pending && !lesson.proposal) {
        return html`<div class="lesson-call muted small">In memory: Pi goes by it.</div>`;
    }

    const what = lesson.pending
        ? "A new lesson"
        : lesson.proposal.forget
          ? "Forgetting this lesson"
          : "New text for this lesson";
    const text = lesson.pending || lesson.proposal.forget ? lesson.text : lesson.proposal.text;

    return html`<div class="lesson-call waiting">
        <div class="grow">
            <div>${what}, for ${reach(lesson)}, waits for ${data.owner ? "you" : "the owner"}:</div>
            <div class="lesson-text">${text}</div>
        </div>
        ${
            data.owner &&
            html`<button
                    class="button small primary"
                    onClick=${() =>
                        act(
                            "/approve",
                            approval(lesson),
                            "Approved: Pi goes by it from its next message.",
                        )}
                >
                    Approve
                </button>
                <button
                    class="button small ghost"
                    onClick=${() => act("/discard", {}, "Discarded.")}
                >
                    Discard
                </button>`
        }
    </div>`;
}
