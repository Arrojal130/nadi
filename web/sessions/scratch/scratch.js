import { useEffect, useRef, useState } from "preact/hooks";
import { PopoverMenu, SubSheet } from "../../shell/controls.js";
import { html, Icon, Spinner } from "../../shell/ui.js";
import { Composer } from "../composer/composer.js";
import { ConversationView } from "../stream/conversation-view.js";
import {
    actionsFor,
    api,
    drafts,
    notify,
    storeJSON,
    storedJSON,
    store,
    uiOf,
    unwatchRoom,
    watchRoom,
} from "../stream/store.js";
import { Transcript } from "../transcript/transcript.js";

/** When this browser last looked at each Scratch: one that answered since shows a dot. */
const SEEN_KEY = "nadi.scratchSeen";
const seenAt = (id) => storedJSON(SEEN_KEY)?.[id] ?? 0;

function markSeen(id) {
    storeJSON(SEEN_KEY, { ...storedJSON(SEEN_KEY), [id]: Date.now() });
}

const clock = (at) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const finished = (entry) =>
    entry?.kind === "assistant" && ["stop", "length"].includes(entry.stopReason);

/** A side chat on the main chat's copy, in the real chat view; it returns a summary to the main chat or is discarded. */
function ScratchSheet({ id, origin, mainBusy, park, trigger }) {
    useEffect(() => {
        watchRoom(id);

        return () => unwatchRoom(id);
    }, [id]);

    const room = uiOf(id);
    const view = room.view;
    const info = view.conversation?.scratch;
    const busy = view.live.busy;
    const [pending, setPending] = useState(false);
    const title = store.state.sessions.find((each) => each.id === origin)?.title ?? "the chat";
    const waiting = `Waiting for ${title}`;
    // Return needs a finished answer of its own: not one that failed or stopped.
    const answered =
        info !== undefined &&
        view.order.some((entryId) => entryId > info.upTo && finished(view.entries.get(entryId)));

    // Ended elsewhere (another tab returned or discarded it), or no longer this person's.
    useEffect(() => {
        if (room.missing) {
            park();
        }
    }, [room.missing]);

    const end = (action) => async () => {
        if (pending) {
            return;
        }

        setPending(true);

        try {
            await action();
            drafts.set(id, "");
            localStorage.removeItem(`pocket.pastes.${id}`);
            park();
        } catch (error) {
            notify("error", error.message);
        } finally {
            setPending(false);
        }
    };

    const headActions = html`${
        info !== undefined &&
        !info.effects &&
        html`<button
            type="button"
            class="icon-button"
            data-part="scratch-discard"
            aria-label="Discard"
            title="Discard"
            disabled=${pending || busy}
            onClick=${end(() => api(`c/${id}/scratch/discard`, {}))}
        >
            <${Icon} name="trash" />
        </button>`
    }
        <button
            type="button"
            class="button small"
            data-part="scratch-return"
            aria-label=${mainBusy ? waiting : "Return"}
            title=${mainBusy ? waiting : "Return a summary to the chat"}
            disabled=${pending || mainBusy || busy || !answered}
            onClick=${end(() => actionsFor(id).returnFromFork(id))}
        >
            ${mainBusy && html`<${Spinner} />`} Return
        </button>`;

    return html`<${SubSheet}
        title="Scratch"
        icon="ajna"
        sheetClass="scratch-sheet"
        headActions=${headActions}
        returnFocusTo=${trigger}
        onClose=${park}
    >
        <${ConversationView} id=${id}>
            <${Transcript} />
            <${Composer} />
        <//>
    <//>`;
}

const unread = (scratch) => !scratch.busy && (scratch.endedAt ?? 0) > seenAt(scratch.id);

/** The round button: a new Scratch, or, with some parked, the menu of them. */
function ScratchFab({ trigger, parked, menu, disabled, onClick }) {
    const label = parked.length > 0 ? `Scratch (${parked.length} parked)` : "Scratch";

    return html`<button
        type="button"
        ref=${trigger}
        class=${`button primary scratch-fab badge-host ${parked.some((each) => each.busy) ? "working" : ""}`}
        data-part="scratch-fab"
        aria-label=${label}
        title=${label}
        aria-haspopup=${parked.length > 0 ? "menu" : undefined}
        aria-expanded=${parked.length > 0 ? menu : undefined}
        disabled=${disabled}
        onClick=${onClick}
    >
        <${Icon} name="ajna" size=${22} />
        ${
            parked.length > 0 &&
            html`<span class="badge scratch-badge" aria-hidden="true">${parked.length}</span>`
        }
    </button>`;
}

/** The parked Scratches, newest last, then New. */
function ScratchItems({ parked, ready, open, openNew }) {
    return html`${parked.map(
        (scratch) => html`<button
            type="button"
            key=${scratch.id}
            class="sb-menu-item"
            role="menuitem"
            onClick=${() => open(scratch.id)}
        >
            <span
                class=${`scratch-dot ${scratch.busy ? "working" : unread(scratch) ? "unread" : ""}`}
                aria-hidden="true"
            ></span>
            <span class="scratch-menu-title">${scratch.title || "Scratch"}</span>
            <span class="muted small">${clock(scratch.createdAt)}</span>
        </button>`,
    )}
        <button type="button" class="sb-menu-item" role="menuitem" disabled=${!ready} onClick=${openNew}>
            <${Icon} name="plus" size=${14} />
            <span>New</span>
        </button>`;
}

/** The chat's Scratch button: a new Scratch, or the ones parked and New. The server lists them for the owner only. */
export function Scratch({ id, main }) {
    const info = main.scratches;
    const [active, setActive] = useState(null);
    const [menu, setMenu] = useState(false);
    const [opening, setOpening] = useState(false);
    const trigger = useRef(null);
    const parked = info?.parked ?? [];
    // A Scratch copies the chat up to its last finished reply.
    const ready =
        info?.allowed === true &&
        main.order.some((entryId) => main.entries.get(entryId)?.kind === "assistant");

    if (!info && active === null) {
        return null;
    }

    const open = (scratchId) => {
        setMenu(false);
        setActive(scratchId);
    };

    const openNew = async () => {
        setMenu(false);
        setOpening(true);

        try {
            open((await api(`c/${id}/scratch`, {})).id);
        } catch (error) {
            notify("error", error.message);
        } finally {
            setOpening(false);
        }
    };

    const park = () => {
        markSeen(active);
        setActive(null);
    };

    const fab = html`<${ScratchFab}
        trigger=${trigger}
        parked=${parked}
        menu=${menu}
        disabled=${opening || (parked.length === 0 && !ready)}
        onClick=${() => (parked.length === 0 ? openNew() : setMenu(!menu))}
    />`;

    return html`<div class="scratch-anchor">
        ${
            active === null &&
            html`<${PopoverMenu}
                open=${menu}
                onClose=${() => setMenu(false)}
                label="Scratch"
                className="scratch-menu"
                trigger=${fab}
            >
                <${ScratchItems} parked=${parked} ready=${ready} open=${open} openNew=${openNew} />
            <//>`
        }
        ${
            active !== null &&
            html`<${ScratchSheet}
                key=${active}
                id=${active}
                origin=${id}
                mainBusy=${main.live.busy || main.inbox.length > 0}
                park=${park}
                trigger=${trigger}
            />`
        }
    </div>`;
}
