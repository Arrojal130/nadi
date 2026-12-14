// What every message box shares, the 1:1 session's and a group's: the request id kept with the message as it was, the
// draft left after a confirmed send, and files staged for the next message (picker, paste, drop) as chips.
import { notify, storedJSON, storeJSON, uid } from "../stream/store.js";
import { formatBytes, html, Icon, Spinner } from "../../shell/ui.js";

const requestKey = (id) => `pocket.sendRequest.${id ?? "home"}`;
const draftKey = (id) => `pocket.draft.${id}`;

/**
 * The request id of message `what` (its words, picks and files) from box `id`. It is kept until the message is known
 * sent, or what it says changes: sent again after a lost answer, also after a reload, it goes with the same id, and the
 * server gives back the first send instead of making a second (pi-pocket de882e72, f1782983). An edit forks it.
 */
export function requestFor(id, what) {
    const kept = storedJSON(requestKey(id));

    if (kept?.what === what && typeof kept.requestId === "string") {
        return kept.requestId;
    }

    const requestId = uid();

    // With no room, this send still goes, only once more if sent again after a lost answer.
    storeJSON(requestKey(id), { what, requestId });

    return requestId;
}

/** Forget box `id`'s request id; given `requestId`, only while it is still that one (a later send's stays). */
export function dropRequest(id, requestId) {
    if (requestId === undefined || storedJSON(requestKey(id))?.requestId === requestId) {
        storeJSON(requestKey(id), null);
    }
}

/**
 * The draft once a send of `was` is confirmed: empty when it did not change meanwhile, the words typed on since when it
 * only grew (an insert meanwhile trims the sent words' end spaces, pi-pocket 6043bfd0), else as it is now.
 */
export function remainingDraft(now, was) {
    const sentWords = was.trimEnd();

    if (now === was) {
        return "";
    }

    return now.startsWith(sentWords) ? now.slice(sentWords.length).trimStart() : now;
}

/** A structured draft (words, picks, staged files) kept under `pocket.draft.<id>`, so sign-out forgets it. */
export const storedDraft = (id) => storedJSON(draftKey(id));

export function storeDraft(id, draft) {
    const empty =
        draft.text === "" &&
        (draft.mentions ?? []).length === 0 &&
        (draft.files ?? []).length === 0;

    return storeJSON(draftKey(id), empty ? null : draft);
}

/** Free the previews of files leaving the box. */
export function forgetPreviews(list) {
    for (const file of list) {
        if (file.preview) {
            URL.revokeObjectURL(file.preview);
        }
    }
}

/**
 * Stage `list` (a picker's, a paste's or a drop's files): each shows as uploading at once, then holds what `upload`
 * returned (`attachment`), or leaves the box with a notice.
 */
export function stageFiles(list, upload, setFiles) {
    for (const file of list) {
        const key = uid();
        const preview = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;

        setFiles((current) => [
            ...current,
            { key, name: file.name, size: file.size, state: "uploading", preview },
        ]);
        upload(file).then(
            (attachment) =>
                setFiles((current) =>
                    current.map((each) =>
                        each.key === key ? { ...each, state: "done", attachment } : each,
                    ),
                ),
            (error) => {
                notify("error", `Upload failed: ${error.message}`);

                if (preview) {
                    URL.revokeObjectURL(preview);
                }

                setFiles((current) => current.filter((each) => each.key !== key));
            },
        );
    }
}

/** The staged files above the words, each with its size and a remove button. */
export function StagedFiles({ files, onRemove }) {
    if (files.length === 0) {
        return null;
    }

    return html`<div class="files">
        ${files.map(
            (
                file,
            ) => html`<span key=${file.key} class=${`chip ${file.preview ? "with-thumb" : ""}`}>
                ${file.preview && html`<img class="chip-thumb" src=${file.preview} alt="" />`}
                ${file.state === "uploading" ? html`<${Spinner} />` : file.preview ? "" : html`<${Icon} name="clip" size=${13} />`}
                <span class="chip-name" title=${file.name}>${file.name}</span>
                <span class="muted">${formatBytes(file.size)}</span>
                <button
                    type="button"
                    class="icon-button small"
                    aria-label=${`Remove ${file.name}`}
                    onClick=${() => onRemove(file)}
                >
                    <${Icon} name="close" size=${12} />
                </button>
            </span>`,
        )}
    </div>`;
}
