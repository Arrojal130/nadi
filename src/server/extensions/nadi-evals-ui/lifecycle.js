export function LifecycleActions({ html, nadi, archived, disabled, onArchive, onDelete }) {
    const [confirming, setConfirming] = nadi.useState(false);

    return html`<div class="ev-inline ev-lifecycle" data-confirming=${confirming}>
        ${
            confirming
                ? html`<span class="t-broke">Delete?</span>
                      <button
                          type="button"
                          class="button small danger"
                          disabled=${disabled}
                          onClick=${onDelete}
                      >
                          Confirm
                      </button>
                      <button
                          type="button"
                          class="button small"
                          onClick=${() => setConfirming(false)}
                      >
                          Cancel
                      </button>`
                : html`<button
                          type="button"
                          class="button small"
                          disabled=${disabled}
                          onClick=${onArchive}
                      >
                          ${archived ? "Restore" : "Archive"}
                      </button>
                      <button
                          type="button"
                          class="button small danger"
                          disabled=${disabled}
                          onClick=${() => setConfirming(true)}
                      >
                          Delete
                      </button>`
        }
    </div>`;
}
