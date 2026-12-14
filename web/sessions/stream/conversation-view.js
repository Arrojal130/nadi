import { createContext } from "preact";
import { useContext, useMemo } from "preact/hooks";
import { html } from "../../shell/ui.js";
import { actions, actionsFor, loadEarlier, setUi, store, uiOf } from "./store.js";

/**
 * The chat a transcript and its message box show and act on. Outside a `ConversationView` that is the open chat;
 * inside one, the named chat stays the same as a pane gains or loses focus.
 */
const OPEN = {
    main: true,
    room: undefined,
    get id() {
        return store.state.conversationId;
    },
    get view() {
        return store.state.view;
    },
    get ui() {
        return store.state;
    },
    set: (change) => store.set(change),
    actions,
    loadEarlier: (options) => loadEarlier(options),
};

const Context = createContext(OPEN);

export const useConversation = () => useContext(Context);

export function ConversationView({ id, children }) {
    const main = id === store.state.conversationId;
    const value = useMemo(
        () => ({
            main,
            room: main ? undefined : id,
            id,
            get view() {
                return uiOf(id).view;
            },
            get ui() {
                return uiOf(id);
            },
            set: (change) => setUi(id, change),
            // Always pin actions to this pane's id so async callbacks never cross rooms if focus moves.
            actions: actionsFor(id),
            loadEarlier: (options) => loadEarlier(options, id),
        }),
        [id, main],
    );

    return html`<${Context.Provider} value=${value}>${children}<//>`;
}
