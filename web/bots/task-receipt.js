// One task a bot gave out, as a quiet line where it was asked: a 1:1 session or a Group thread. Its live state, nesting
// and Stop live in the docked lineage bar under the top bar (`linked-sessions.js`); here it is a chronological mark.
import { navigate } from "../sessions/stream/store.js";
import { html } from "../shell/ui.js";

const DOTS = { Queued: "more", Running: "running", Returned: "", Stopped: "more" };

/**
 * `task`: the server's receipt (`GroupTask` in `groups.ts`, a delegation row in 1:1). Its `preview` is the server's
 * sanitized start of what was asked, absent when it might be sensitive: nothing else stands in for it.
 */
export function TaskReceipt({ task }) {
    const kind = { bot: "Bot", subagent: "Subagent", host: "Antigravity" }[task.kind];
    const canOpen = task.target !== undefined;
    const stateLabel = task.state === "Needs review" ? "Result in chat" : task.state;

    return html`<div class="task-receipt" data-part="task-receipt">
        <span class=${`group-work-sdot ${DOTS[task.state] ?? "error"}`} aria-hidden="true"></span>
        <span class="task-receipt-state" role="status">${stateLabel}</span>
        <span class="task-receipt-name">${task.name}</span>
        <span>${kind ? `${kind} · ${task.place}` : task.place}</span>
        <span class="task-receipt-folder mono" title=${task.folder}>${task.folder}</span>
        ${
            canOpen &&
            html`<span class="task-receipt-actions">
                <button type="button" class="text-action" onClick=${() => navigate(task.target)}>
                    Open session
                </button>
            </span>`
        }
        ${
            typeof task.preview === "string" &&
            task.preview !== "" &&
            html`<span class="task-receipt-preview" title=${task.preview}>${task.preview}</span>`
        }
    </div>`;
}
