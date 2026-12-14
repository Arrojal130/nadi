import { useBack } from "./back.js";
import { closeTool } from "../sessions/stream/store.js";
import { html, Icon } from "./ui.js";

/** A tool's page: a head with its name, a line under it, and its actions; the tool fills the rest. */
export function ToolFrame({ kind, title, sub, actions = null, children }) {
    useBack(true, closeTool);

    return html`<section class="tool-page" data-part="tool-page" data-tool=${kind} aria-label=${title}>
        <header class="board-head tool-head">
            <div class="board-title">
                <h2>${title}</h2>
                ${sub && html`<div class="board-sub">${sub}</div>`}
            </div>
            ${actions}
            <button
                class="icon-button"
                title="Back to the conversation"
                aria-label="Close"
                onClick=${closeTool}
            >
                <${Icon} name="close" />
            </button>
        </header>
        <div class="tool-body">${children}</div>
    </section>`;
}
