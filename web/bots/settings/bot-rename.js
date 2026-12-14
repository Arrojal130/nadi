import { useState } from "preact/hooks";
import { api } from "../../sessions/stream/store.js";
import { html } from "../../shell/ui.js";
import { BOT_SAVE_FIELDS } from "./bot-sheet-shell.js";

export function FileBotName({ name, editable, onInput }) {
    return html`<input
        aria-label="Name"
        value=${name}
        readonly=${!editable}
        maxlength="40"
        onInput=${(event) => onInput(event.currentTarget.value)}
    />`;
}

export function useFileBotRename({ id, bot, owner, revision, name, savedName, setName }) {
    const [expected, setExpected] = useState(undefined);
    const dirty = bot?.file !== undefined && name !== savedName;
    const editable =
        owner &&
        bot?.file !== undefined &&
        bot.main !== true &&
        bot.fileGone !== true &&
        bot.fileClaimReleased !== true &&
        typeof revision === "string";

    return {
        dirty,
        editable,
        edit(value) {
            if (!dirty) {
                setExpected(revision);
            }

            setName(value);
        },
        reset: () => setExpected(undefined),
        confirm: () =>
            !dirty ||
            window.confirm(
                `Rename ${savedName} to ${name}?\nThe name also changes outside Nadi in Pi and Claude Code.`,
            ),
        prepare(onSaved) {
            let renameAt = expected;
            const job = dirty
                ? {
                      label: "Name",
                      run: () =>
                          api(`bots/${id}/rename`, {
                              botId: bot.id,
                              path: bot.file,
                              oldName: savedName,
                              name,
                              revision: renameAt,
                          }),
                      onSaved,
                      fieldForError: () => BOT_SAVE_FIELDS.name,
                  }
                : null;

            return {
                job,
                // Only advance across our own successful file writes, not across an outside edit.
                advance(next, previous) {
                    if (job && next !== undefined && renameAt === previous) {
                        renameAt = next;
                        setExpected(next);
                    }
                },
            };
        },
    };
}
