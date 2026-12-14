// Nadi's main bot (Om by default) looks after other sessions with its session tools. Alt+A goes to it;
// it can receive webhooks and repository watches.
import { useEffect, useState } from "preact/hooks";
import { api, attempt, navigate, notify, openTool, store, uid } from "../sessions/stream/store.js";
import { html } from "../shell/ui.js";

/** The main bot's session, when there is one. */
export const mainBot = () =>
    store.state.sessions.find((session) => session.bot?.main === true && !session.archived);

/** Go to the main bot's conversation. */
export function toMainBot() {
    const main = mainBot();

    if (main !== undefined && store.state.conversationId !== main.id) {
        navigate(main.id);
    }
}

/** The launcher finds the page by name, not the rooms or the people in them. */
export const groupsLauncherAction = (me) =>
    me?.role === "owner" && {
        label: "Groups",
        detail: "you and several bots in one room",
        keywords: "group chat group threads",
        icon: "chats",
        run: () => openTool("groups"),
    };

/** Whether webhooks and watches can go to the main bot: the server has session tools on. */
export const mainBotWatches = () => store.state.server?.sessionTools === true;

/** Send the main bot a message from anywhere (`/noid …`), then go to its chat. */
export async function askMainBot(text) {
    const main = mainBot();

    if (main === undefined) {
        notify("error", "There is no main bot here.");

        return;
    }

    await attempt(() => api(`c/${main.id}/submit`, { text, requestId: uid() }));
    toMainBot();
}

/** A bot's changes, one request for all its cards: kept a little, and dropped once one is undone here. */
const changesOf = new Map();
const CHANGES_KEPT_MS = 30_000;

function botChanges(id) {
    if (!changesOf.has(id)) {
        changesOf.set(
            id,
            api(`bots/${id}/changes`).then(({ changes }) => changes),
        );
        setTimeout(() => changesOf.delete(id), CHANGES_KEPT_MS);
    }

    return changesOf.get(id);
}

/**
 * Under a bot's `bot_settings` call that changed something: what changed and, for the owner, Undo, which puts back what
 * it replaced. Whether it was undone comes from the server, so a reload shows the same.
 */
export function BotChangeCall({ change, summary, conversationId }) {
    const id = conversationId ?? store.state.conversationId;
    const owner = store.state.me?.role === "owner";
    const [undone, setUndone] = useState(false);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        if (!owner) {
            return;
        }

        botChanges(id)
            .then((changes) => setUndone(changes.some((each) => each.id === change && each.undone)))
            .catch(() => changesOf.delete(id));
    }, [id, change, owner]);

    const undo = () => {
        setBusy(true);
        attempt(async () => {
            await api(`bots/${id}/changes/${encodeURIComponent(change)}/undo`, {});
            changesOf.delete(id);
            setUndone(true);
            notify("info", "Undone: the bot's settings are as they were.");
        }).finally(() => setBusy(false));
    };

    return html`<div class="lesson-call bot-change">
        <span>${summary}${undone ? " · undone" : ""}</span>
        ${
            owner &&
            !undone &&
            html`<button class="button small ghost" disabled=${busy} onClick=${undo}>Undo</button>`
        }
    </div>`;
}
