// Group message composer: picked @bot mentions (highlighted, routed by bot id), a quiet hint for hand-typed ones,
// files staged by picker, paste or drop, dictation, and a draft kept per group across reloads.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { focusOnOpen } from "../../sessions/composer/composer.js";
import { Face, faceOf } from "../../faces/face.js";
import {
    dropRequest,
    forgetPreviews,
    remainingDraft,
    requestFor,
    StagedFiles,
    stageFiles,
    storedDraft,
    storeDraft,
} from "../../sessions/composer/composer-controller.js";
import {
    DictationControls,
    join,
    useDictation,
    VoiceStrip,
} from "../../sessions/composer/voice.js";
import {
    activeGroupId,
    api,
    canKeepProfileDraft,
    notify,
    store,
    uid,
} from "../../sessions/stream/store.js";
import { composing, html, Icon, Marked, Spinner } from "../../shell/ui.js";
import {
    applyGroupMention,
    departedMentions,
    groupMentionAt,
    keptMentions,
    mentionHint,
    pickedMentionSpans,
    pickHinted,
    suggestGroupMembers,
} from "./group-mentions.js";

const coarse = globalThis.matchMedia?.("(pointer: coarse)").matches ?? false;

function fitGroupBox(element) {
    if (!element) {
        return;
    }

    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, innerHeight * 0.4)}px`;
}

function GroupMentionMenu({ suggestions, pick, menuMaxHeight, listRef, onChoose }) {
    return html`<div
        class="commands group-mentions"
        role="listbox"
        aria-label="Mention bot"
        ref=${listRef}
        style=${menuMaxHeight ? `max-height:${menuMaxHeight}px` : undefined}
    >
        ${suggestions.map(({ member, duplicate, hits }, index) => {
            const active = index === pick;
            const detail = duplicate ? member.role || `@${member.id}` : member.role || "";

            return html`<button
                key=${member.id}
                type="button"
                class=${`command group-mention-option ${active ? "on" : ""}`}
                role="option"
                aria-selected=${active ? "true" : "false"}
                onMouseDown=${(event) => event.preventDefault()}
                onClick=${() => onChoose(member)}
            >
                <${Face} ...${faceOf(member)} size=${26} label=${member.name} />
                <span class="group-mention-name">
                    @<${Marked} text=${member.name.trim()} hits=${hits} />
                </span>
                ${detail && html`<span class="command-description">${detail}</span>`}
            </button>`;
        })}
    </div>`;
}

/**
 * Each group's send on its way, by draft box (owner and group). Kept here, not in the composer, which reopening the
 * group makes anew: back in a group whose send is still going, Send waits for it, and once it went only what went
 * leaves the draft as it is now, in whichever composer shows it (or in storage, with none shown), never a newer one.
 */
const groupSends = new Map();
/** The composer showing each box, told when its send changes or lands. */
const groupBoxes = new Map();

/** Draft `draft` ({ text, mentions, files }) once the send of `was` went: its words and files leave, the rest stays. */
export function afterGroupSend(draft, was, fileId = (file) => file?.id) {
    const text = remainingDraft(String(draft.text ?? ""), was.text);
    const went = new Set(was.fileIds);

    return {
        text,
        mentions: keptMentions(text, draft.mentions ?? []),
        files: (draft.files ?? []).filter((file) => !went.has(fileId(file))),
    };
}

async function sendGroupMessage(box, path, payload, was) {
    groupSends.set(box, was);
    groupBoxes.get(box)?.changed();

    try {
        const message = await api(`${path}/messages`, payload);
        const shown = groupBoxes.get(box);

        dropRequest(box, payload.requestId);

        if (shown) {
            shown.sent(was, message);
        } else {
            const stored = storedDraft(box) ?? {};

            storeDraft(
                box,
                afterGroupSend(
                    { ...stored, files: Array.isArray(stored.files) ? stored.files : [] },
                    was,
                ),
            );
        }
    } catch (failure) {
        // Refused as it stands (a bot left, a changed retry): the next send is a new message.
        if (failure?.status === 409) {
            dropRequest(box, payload.requestId);
        }

        groupBoxes.get(box)?.failed(failure);
    } finally {
        groupSends.delete(box);
        groupBoxes.get(box)?.changed();
    }
}

async function sendGroupDraft({ box, path, body, picked, files, setSendError }) {
    const ids = picked.map(({ botId }) => botId);
    const attachments = files
        .filter((file) => file.state === "done")
        .map(({ attachment }) => ({ id: attachment.id, mime: attachment.mime }));
    const requestId = requestFor(box, JSON.stringify([body, ids, attachments.map(({ id }) => id)]));
    const payload = {
        text: body,
        requestId,
        mentions: ids,
        ...(attachments.length > 0 ? { attachments } : {}),
    };

    setSendError("");
    await sendGroupMessage(box, path, payload, {
        text: body,
        fileIds: attachments.map(({ id }) => id),
    });
}

// Pending uploads aren't serializable. Keep only the ones whose composer left while staging.
const detachedUploads = new Map();

function restoreFiles(box, saved) {
    const ready = Array.isArray(saved) ? saved : [];

    return [
        ...ready.map((attachment) => ({
            key: uid(),
            name: attachment.name,
            size: attachment.size,
            state: "done",
            preview: null,
            attachment,
        })),
        ...(detachedUploads.get(box) ?? []),
    ];
}

function updateGroupFiles(box, person, update) {
    const shown = groupBoxes.get(box);

    if (shown) {
        shown.setFiles(update);

        return;
    }

    const next = update(detachedUploads.get(box) ?? []);
    const pending = next.filter((file) => file.state === "uploading");
    const done = next.filter((file) => file.state === "done");

    if (pending.length) {
        detachedUploads.set(box, pending);
    } else {
        detachedUploads.delete(box);
    }

    forgetPreviews(done);

    if (done.length && canKeepProfileDraft(person)) {
        const draft = storedDraft(box) ?? { text: "" };
        const files = [...(draft.files ?? []), ...done.map((file) => file.attachment)];

        if (!storeDraft(box, { ...draft, files })) {
            notify("warning", "Could not keep the attachment in the draft.");
        }
    }
}

function useGroupDictation(boxRef, box, active, updateDraft, sendVoice) {
    const person = store.state.me.id;

    return useDictation(boxRef, (joined, at) => updateDraft(joined, at), {
        draftId: box,
        room: active ? undefined : box,
        onDraft: (origin, transcript) => {
            if (canKeepProfileDraft(person)) {
                const draft = storedDraft(origin) ?? {};
                const { value } = join(draft.text ?? "", transcript, "");

                if (!storeDraft(origin, { ...draft, text: value })) {
                    notify("warning", "Could not keep the transcript in the draft.");
                }
            }
        },
        onSend: (joined) => sendVoice.current?.(joined),
    });
}

function useGroupDraftSave(box, text, mentions, files) {
    const warnedFull = useRef(false);

    // A tab can switch before passive effects run. Commit this box before unmount.
    useLayoutEffect(() => {
        const staged = files.flatMap((file) => (file.state === "done" ? [file.attachment] : []));

        if (!storeDraft(box, { text, mentions, files: staged }) && !warnedFull.current) {
            warnedFull.current = true;
            notify("warning", "This browser has no room to keep the draft after a reload.");
        }
    }, [text, mentions, files]);
}

export function GroupComposer({ group, rosterMembers, path, headRef, onSent, refresh }) {
    // One draft per owner and group: words, picked mentions and staged files survive a reload.
    const box = `group.${store.state.me?.id ?? "owner"}.${group.id}`;
    const [initial] = useState(() => storedDraft(box) ?? {});
    const [text, setText] = useState(() => String(initial.text ?? ""));
    const [mentions, setMentions] = useState(() =>
        keptMentions(String(initial.text ?? ""), initial.mentions ?? []),
    );
    const [files, setFiles] = useState(() => restoreFiles(box, initial.files));
    const person = store.state.me.id;
    const [caret, setCaret] = useState(0);
    const [pick, setPick] = useState(0);
    const [hiddenMention, setHiddenMention] = useState(null);
    const [, setSendTick] = useState(0);
    const sending = groupSends.has(box);
    const [sendError, setSendError] = useState("");
    const [menuMaxHeight, setMenuMaxHeight] = useState(null);
    const [boxHeight, setBoxHeight] = useState(0);
    const textNow = useRef(text);
    // Read by callbacks made in an earlier render (dictation's), so a pick made since is not lost.
    const mentionsNow = useRef(mentions);

    mentionsNow.current = mentions;
    const filesNow = useRef(files);

    filesNow.current = files;
    const boxRef = useRef(null);
    const highlightRef = useRef(null);
    const composerRef = useRef(null);
    const mentionListRef = useRef(null);
    const picker = useRef(null);

    const updateDraft = (
        nextText,
        nextCaret = boxRef.current?.selectionStart ?? nextText.length,
        nextMentions = mentionsNow.current,
    ) => {
        textNow.current = nextText;
        setText(nextText);
        setCaret(nextCaret);
        // An edit inside a picked mention drops it: the words decide who it goes to.
        mentionsNow.current = keptMentions(nextText, nextMentions);
        setMentions(mentionsNow.current);
        setSendError("");
    };

    useGroupDraftSave(box, text, mentions, files);

    // This box's send, also one made by an earlier composer of this group: what went leaves the draft as it is now.
    const handlers = useRef({});

    handlers.current = {
        changed: () => setSendTick((tick) => tick + 1),
        sent: (was, message) => {
            const shown = afterGroupSend(
                { text: textNow.current, mentions: mentionsNow.current, files: filesNow.current },
                was,
                (file) => file.attachment?.id,
            );
            const gone = filesNow.current.filter((file) => !shown.files.includes(file));

            // Also in storage at once: this box may be gone (back to the list) before it renders again.
            storeDraft(box, {
                text: shown.text,
                mentions: shown.mentions,
                files: shown.files.flatMap((file) =>
                    file.state === "done" ? [file.attachment] : [],
                ),
            });
            textNow.current = shown.text;
            setText(shown.text);
            setCaret(shown.text.length);
            mentionsNow.current = shown.mentions;
            setMentions(shown.mentions);
            forgetPreviews(gone);
            filesNow.current = shown.files;
            // An upload that ends meanwhile stays.
            setFiles((current) =>
                current.filter((file) => !was.fileIds.includes(file.attachment?.id)),
            );
            setHiddenMention(null);
            onSent(message);
        },
        failed: (failure) => {
            setSendError(failure?.message ?? String(failure));

            if (failure?.status === 409) {
                void refresh();
            }
        },
    };

    // In the same commit as the draft read: a send that lands right after it still finds this box.
    useLayoutEffect(() => {
        const entry = {
            setFiles,
            changed: () => handlers.current.changed(),
            sent: (was, message) => handlers.current.sent(was, message),
            failed: (failure) => handlers.current.failed(failure),
        };

        detachedUploads.delete(box);
        groupBoxes.set(box, entry);

        return () => {
            if (groupBoxes.get(box) === entry) {
                groupBoxes.delete(box);
                const pending = filesNow.current.filter((file) => file.state === "uploading");

                if (pending.length) {
                    detachedUploads.set(box, pending);
                }
            }
        };
    }, [box]);

    const sendVoice = useRef(null);
    const active = activeGroupId() === group.id;

    useEffect(() => {
        if (active) {
            focusOnOpen(boxRef.current, true, coarse);
        }
    }, [active]);
    const dictation = useGroupDictation(boxRef, box, active, updateDraft, sendVoice);
    const recording = dictation.state === "recording";
    const transcribing = dictation.state === "transcribing";

    const typedMention = groupMentionAt(text, caret, rosterMembers);
    const activeMention =
        typedMention && typedMention.start !== hiddenMention ? typedMention : null;
    const suggestions = activeMention
        ? suggestGroupMembers(rosterMembers, activeMention.query)
        : [];
    const showMentionMenu = activeMention !== null && suggestions.length > 0;
    const activeIndex = Math.max(0, Math.min(pick, Math.max(0, suggestions.length - 1)));

    const departed = departedMentions(mentions, rosterMembers);
    const hint = showMentionMenu ? null : mentionHint(text, rosterMembers, mentions);
    const mentionHighlights = useMemo(() => pickedMentionSpans(text, mentions), [text, mentions]);
    const uploading = files.some((file) => file.state === "uploading");
    const canSend =
        !sending &&
        !transcribing &&
        !uploading &&
        departed.length === 0 &&
        (recording || text.trim() !== "");

    useLayoutEffect(() => {
        const element = boxRef.current;

        fitGroupBox(element);

        if (element) {
            const nextHeight = element.offsetHeight;

            setBoxHeight((prev) => (prev === nextHeight ? prev : nextHeight));

            if (highlightRef.current) {
                highlightRef.current.scrollTop = element.scrollTop;
            }
        }
    }, [text]);

    useEffect(() => {
        if (!typedMention && hiddenMention !== null) {
            setHiddenMention(null);
        }
    }, [typedMention === null]);

    const activeMentionKey = activeMention ? `${activeMention.start}:${activeMention.query}` : "";
    const prevMentionKey = useRef(activeMentionKey);

    if (prevMentionKey.current !== activeMentionKey) {
        prevMentionKey.current = activeMentionKey;

        if (pick !== 0) {
            setPick(0);
        }
    }

    useEffect(() => {
        mentionListRef.current?.querySelector(".command.on")?.scrollIntoView({ block: "nearest" });
    }, [activeIndex, showMentionMenu]);

    useEffect(() => {
        if (!showMentionMenu) {
            setMenuMaxHeight(null);

            return;
        }

        const clamp = () => {
            const vvTop = visualViewport?.offsetTop ?? 0;
            const vvBottom = vvTop + (visualViewport?.height ?? innerHeight);
            const headBottom = headRef.current?.getBoundingClientRect().bottom ?? vvTop;
            const composerTop = composerRef.current?.getBoundingClientRect().top ?? vvBottom;
            const available = composerTop - Math.max(vvTop, headBottom) - 12;
            const next = Math.max(132, Math.min(220, Math.floor(available)));

            setMenuMaxHeight((prev) => (prev === next ? prev : next));
        };

        clamp();
        addEventListener("resize", clamp);
        visualViewport?.addEventListener("resize", clamp);

        return () => {
            removeEventListener("resize", clamp);
            visualViewport?.removeEventListener("resize", clamp);
        };
    }, [showMentionMenu, boxHeight]);

    const placeCaret = (nextCaret) =>
        requestAnimationFrame(() => {
            const element = boxRef.current;

            if (!element) {
                return;
            }

            element.focus();
            element.setSelectionRange(nextCaret, nextCaret);
        });

    const chooseMember = (member) => {
        if (!activeMention) {
            return;
        }

        const { text: nextText, caret: nextCaret } = applyGroupMention(text, activeMention, member);

        setHiddenMention(null);
        updateDraft(nextText, nextCaret, [
            ...mentions.filter(({ botId }) => botId !== member.id),
            { botId: member.id, label: member.name.trim() },
        ]);
        placeCaret(nextCaret);
    };

    const pickHint = () => {
        const next = pickHinted(text, hint, mentions);

        // The caret ends on the picked name: autocomplete stays shut for it, so Enter sends.
        setHiddenMention(hint.start);
        updateDraft(next.text, next.caret, next.mentions);
        placeCaret(next.caret);
    };

    const insertAtTrigger = () => {
        const element = boxRef.current;
        const pos = element ? (element.selectionStart ?? text.length) : text.length;
        const end = element ? (element.selectionEnd ?? pos) : pos;
        const before = text.slice(0, pos);
        const after = text.slice(end);
        const needSpace = before.length > 0 && /[\p{L}\p{M}\p{N}_%+-]$/u.test(before);
        const prefix = `${needSpace ? " " : ""}@`;
        const nextText = `${before}${prefix}${after}`;
        const nextCaret = pos + prefix.length;

        setHiddenMention(null);
        updateDraft(nextText, nextCaret);
        placeCaret(nextCaret);
    };

    const addFiles = (list) =>
        stageFiles(
            list,
            (file) => api(`${path}/upload?name=${encodeURIComponent(file.name)}`, file),
            (update) => updateGroupFiles(box, person, update),
        );

    const removeFile = (file) => {
        forgetPreviews([file]);
        setFiles((current) => current.filter((each) => each.key !== file.key));
    };

    const send = async (override) => {
        if (override === undefined && recording) {
            if (canSend) {
                dictation.send();
            }

            return;
        }

        const body = override ?? text;
        const picked = override === undefined ? mentions : mentionsNow.current;

        if (
            (override === undefined && !canSend) ||
            sending ||
            uploading ||
            departedMentions(picked, rosterMembers).length ||
            !body.trim()
        ) {
            return;
        }

        await sendGroupDraft({ box, path, body, picked, files, setSendError });
    };

    sendVoice.current = (joined) => void send(joined);

    const onKeyDown = (event) => {
        if (composing(event)) {
            return;
        }

        if (showMentionMenu) {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const step = event.key === "ArrowDown" ? 1 : -1;

                setPick(
                    (current) =>
                        (Math.max(0, Math.min(current, suggestions.length - 1)) +
                            step +
                            suggestions.length) %
                        suggestions.length,
                );

                return;
            }

            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setHiddenMention(activeMention.start);

                return;
            }

            if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                chooseMember(suggestions[activeIndex].member);

                return;
            }

            // Tab preserves normal keyboard focus navigation.
            return;
        }

        if (event.key === "Enter" && !event.shiftKey && !coarse) {
            event.preventDefault();
            void send();
        }
    };

    const onPaste = (event) => {
        const pasted = [...(event.clipboardData?.files ?? [])];

        if (pasted.length > 0) {
            event.preventDefault();
            addFiles(pasted);
        }
    };

    const alertMessage =
        departed.length > 0
            ? `${departed.map(({ label }) => `@${label}`).join(", ")} left this group. Remove or pick again.`
            : sendError;
    const audience =
        mentions.length === 0
            ? "Sending to everyone"
            : `Sending to ${mentions.map(({ label }) => `@${label}`).join(", ")} only`;

    const highlightParts = [];

    if (mentionHighlights.length > 0) {
        let last = 0;

        for (const span of mentionHighlights) {
            if (span.start > last) {
                highlightParts.push(text.slice(last, span.start));
            }

            highlightParts.push(
                html`<mark key=${span.start} class="group-compose-mention">${span.text}</mark>`,
            );
            last = span.end;
        }

        if (last < text.length) {
            highlightParts.push(text.slice(last));
        }

        if (text.endsWith("\n")) {
            highlightParts.push(" ");
        }
    }

    return html`<footer class="composer-wrap group-compose" ref=${composerRef}>
        ${alertMessage && html`<div class="group-inline-alert" role="alert">${alertMessage}</div>`}
        ${
            !alertMessage &&
            hint &&
            html`<div class="group-inline-hint" role="status">
                ${"Did you mean "}<button
                    type="button"
                    class="group-hint-pick"
                    onClick=${pickHint}
                >${`@${hint.member.name.trim()}`}</button>${`? ${audience}`}
            </div>`
        }
        ${
            showMentionMenu &&
            html`<${GroupMentionMenu}
                suggestions=${suggestions}
                pick=${activeIndex}
                menuMaxHeight=${menuMaxHeight}
                listRef=${mentionListRef}
                onChoose=${chooseMember}
            />`
        }
        <form
            class=${`composer ${text.trim() !== "" || files.length > 0 ? "filled" : ""} ${recording ? "voice-recording" : ""}`}
            aria-busy=${sending}
            onSubmit=${(event) => {
                event.preventDefault();
                void send();
            }}
            onClick=${(event) => {
                if (
                    event.target === event.currentTarget ||
                    event.target.classList.contains("composer-row") ||
                    event.target.classList.contains("files")
                ) {
                    boxRef.current?.focus();
                }
            }}
            onDragOver=${(event) => event.preventDefault()}
            onDrop=${(event) => {
                event.preventDefault();
                addFiles([...(event.dataTransfer?.files ?? [])]);
            }}
        >
            <${StagedFiles} files=${files} onRemove=${removeFile} />
            <${VoiceStrip} dictation=${dictation} />
            <div class="group-compose-field">
                ${
                    highlightParts.length > 0 &&
                    html`<div class="group-compose-highlights" aria-hidden="true" ref=${highlightRef}>
                        ${highlightParts}
                    </div>`
                }
                <textarea
                    ref=${boxRef}
                    rows="1"
                    value=${text}
                    placeholder=${
                        recording
                            ? "Recording…"
                            : transcribing
                              ? "Transcribing…"
                              : `Message ${group.name}…`
                    }
                    enterkeyhint=${coarse ? "enter" : "send"}
                    onInput=${(event) =>
                        updateDraft(
                            event.currentTarget.value,
                            event.currentTarget.selectionStart ?? 0,
                        )}
                    onScroll=${(event) => {
                        if (highlightRef.current) {
                            highlightRef.current.scrollTop = event.currentTarget.scrollTop;
                        }
                    }}
                    onKeyDown=${onKeyDown}
                    onKeyUp=${(event) => setCaret(event.currentTarget.selectionStart ?? 0)}
                    onClick=${(event) => setCaret(event.currentTarget.selectionStart ?? 0)}
                    onSelect=${(event) => setCaret(event.currentTarget.selectionStart ?? 0)}
                    onPaste=${onPaste}
                ></textarea>
            </div>
            <div class="composer-row">
                <button
                    type="button"
                    class="icon-button group-mention-btn"
                    aria-label="Mention a bot"
                    title="Mention a bot (@)"
                    disabled=${rosterMembers.length === 0}
                    onMouseDown=${(event) => event.preventDefault()}
                    onClick=${insertAtTrigger}
                >
                    @
                </button>
                <button
                    type="button"
                    class="icon-button attach-button"
                    aria-label="Attach files"
                    title="Attach files"
                    onClick=${() => picker.current?.click()}
                >
                    <${Icon} name="clip" size=${17} />
                </button>
                <input
                    ref=${picker}
                    type="file"
                    multiple
                    hidden
                    onChange=${(event) => {
                        addFiles([...event.currentTarget.files]);
                        event.currentTarget.value = "";
                    }}
                />
                <span class="grow"></span>
                <${DictationControls} dictation=${dictation} class="composer-mic" />
                <button
                    type="submit"
                    class=${`send-button ${canSend ? "ready" : ""}`}
                    aria-label="Send"
                    title=${coarse ? "Send" : "Send (Enter)"}
                    disabled=${!canSend}
                >
                    ${
                        sending
                            ? html`<${Spinner} />`
                            : html`<${Icon} name="send" size=${16} stroke=${2.4} />`
                    }
                </button>
            </div>
        </form>
    </footer>`;
}
