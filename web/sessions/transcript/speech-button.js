import { useEffect, useState } from "preact/hooks";
import { html, Icon } from "../../shell/ui.js";
import { store } from "../stream/store.js";
import { speechPlayer, targetKey } from "./speech-player.js";

function SpeechControl({ target, title, test }) {
    const key = targetKey(target);
    const [{ phase, status: playerStatus, error }, setStatus] = useState(() =>
        speechPlayer.getState(key),
    );

    useEffect(() => speechPlayer.subscribe(key, setStatus), [key]);

    const active = phase === "loading" || phase === "playing";
    const label = test ? "Test" : "Read aloud";
    const stopLabel = test ? "Stop test" : "Stop reading aloud";
    let status;

    if (phase === "loading") {
        status = playerStatus || "Preparing audio…";
    } else if (test && phase === "done") {
        status = "Sample played.";
    }

    return html`<button
            type="button"
            class=${test ? "button small" : "answer-tool"}
            data-reading=${active ? "" : undefined}
            aria-label=${active ? stopLabel : label}
            onClick=${() => speechPlayer.toggle(target, title)}
        >
            ${!test && html`<${Icon} name=${active ? "stop" : "play"} size=${13} />`}
            ${active ? "Stop" : label}
        </button>
        ${status && html`<span class="muted small" role="status">${status}</span>`}
        ${error && html`<span class="error small" role="alert">${error}</span>`}`;
}

/** An unconfigured server (or a guest, viewer or scoped sign-in) gets no button. */
export function SpeechButton({ target, text, title, test = false, standalone = false }) {
    const { me, server } = store.state;
    const tts = server?.tts;

    if (me?.role !== "owner" || me.sessions !== undefined || !tts?.configured) {
        return null;
    }

    if (!test && !text?.trim()) {
        return null;
    }

    const resolvedTarget = test ? { test: true } : target;
    const control = html`<${SpeechControl}
        key=${`${tts.model ?? tts.baseUrl ?? ""}:${targetKey(resolvedTarget)}`}
        target=${resolvedTarget}
        title=${title ?? (test ? "Read aloud test" : "Read aloud")}
        test=${test}
    />`;

    return standalone ? html`<div class="answer-actions">${control}</div>` : control;
}
