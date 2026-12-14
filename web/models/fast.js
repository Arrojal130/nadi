import { useEffect, useLayoutEffect, useState } from "preact/hooks";
import { store, uiOf } from "../sessions/stream/store.js";
import { html, Icon } from "../shell/ui.js";

export const FAST_UNAVAILABLE = "This model does not support Fast.";

export function chatSpeedAvailable(id = store.state.conversationId) {
    const { me, sessions } = store.state;
    const { view } = uiOf(id);
    const kind = view.conversation?.kind;

    return (
        id != null &&
        me?.role === "owner" &&
        (kind === "session" || kind === "subagent") &&
        typeof view.agent?.fastSupported === "boolean" &&
        !sessions.some((session) => session.id === id && session.groupRoom !== undefined)
    );
}

function fastButtonState(supported, on) {
    const savedOnUnsupported = !supported && on;
    const classes = ["chip", "pick", "model-fast", on ? "on" : "", savedOnUnsupported ? "dim" : ""]
        .filter(Boolean)
        .join(" ");

    if (!supported) {
        return {
            classes,
            savedOnUnsupported,
            disabled: !on,
            ariaLabel: on ? undefined : `Fast unavailable: ${FAST_UNAVAILABLE}`,
            title: on
                ? "Fast is saved, but this model runs Normal. Click to turn Fast off."
                : `Fast unavailable: ${FAST_UNAVAILABLE}`,
        };
    }

    return {
        classes,
        savedOnUnsupported: false,
        disabled: false,
        ariaLabel: undefined,
        title: on ? "Turn Fast off" : "Turn Fast on",
    };
}

/** The picker previews the request, not the effective speed. The composer only shows server state. */
export function FastToggle({ id, agent, configure, onPending }) {
    const [preview, setPreview] = useState(null);
    const visible = preview?.id === id ? preview : null;
    const on = (visible?.speed ?? agent.speed) === "fast";
    const state = fastButtonState(agent.fastSupported, on);

    // The host may copy this selection only once the visible preview agrees with the stream.
    useLayoutEffect(() => {
        onPending?.(Boolean(visible));
    }, [onPending, visible]);

    useEffect(() => {
        if (preview && (!visible || (preview.saved && preview.speed === agent.speed))) {
            setPreview((current) => (current === preview ? null : current));
        }
    }, [preview, visible, agent.speed]);

    const toggle = async () => {
        const next = { id, speed: on ? "normal" : "fast", saved: false };

        setPreview(next);
        const saved = await configure({ speed: next.speed });
        const result = saved ? { ...next, saved: true } : null;

        setPreview((current) => (current === next ? result : current));
    };

    return html`<button
            type="button"
            class=${state.classes}
            aria-pressed=${String(on)}
            aria-label=${state.ariaLabel}
            aria-describedby=${state.savedOnUnsupported ? "model-fast-saved-off" : undefined}
            title=${state.title}
            disabled=${state.disabled}
            onClick=${toggle}
        >
            <${Icon} name="bolt" size=${13} /> <span>Fast</span>
        </button>
        ${
            state.savedOnUnsupported &&
            html`<div id="model-fast-saved-off" class="model-fast-note muted small">
                Fast is saved, but this model runs Normal. Tap Fast to turn it off.
            </div>`
        }`;
}
