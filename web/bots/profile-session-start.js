import { useRef, useState } from "preact/hooks";
import { actions, navigate, store, uid } from "../sessions/stream/store.js";

/** The bot settings and roster use the same one-at-a-time start, keeping the key across a retry. */
export function useBotSessionStart(id) {
    const request = useRef(null);
    const pending = useRef(false);
    const [starting, setStarting] = useState(false);
    const [error, setError] = useState("");

    const start = async (event) => {
        if (pending.current) {
            return;
        }

        const button = event.currentTarget;
        const { conversationId, sheet, drawer } = store.state;

        pending.current = true;
        request.current ??= uid();
        setStarting(true);
        setError("");

        try {
            const session = await actions.startBotSession(id, request.current);
            const current = store.state;

            request.current = null;

            if (
                button.isConnected &&
                current.conversationId === conversationId &&
                current.sheet === sheet &&
                current.drawer === drawer
            ) {
                navigate(session.id);
            }
        } catch (failure) {
            setError(
                failure.status === 404
                    ? "New session is not available for this bot on this server."
                    : failure.message,
            );
        } finally {
            pending.current = false;
            setStarting(false);
        }
    };

    return { start, starting, error };
}
