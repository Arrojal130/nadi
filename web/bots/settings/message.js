// What a message's menu does: copy, fork from here, and send again (with this model or another).
import { useEffect, useRef, useState } from "preact/hooks";
import {
    actions,
    attempt,
    canSteer,
    closeSheet,
    navigate,
    notify,
    openSheet,
    scoped,
    store,
    uid,
} from "../../sessions/stream/store.js";
import {
    copyText,
    html,
    item,
    modelLabel,
    replyText,
    Sheet,
    Switch,
    writtenText,
} from "../../shell/ui.js";
import { adjustedThinking, ModelChip, modelKey } from "../../models/model-picker.js";
import { ModelSelectionControls } from "../../models/model.js";
import { SubSheet } from "../../shell/controls.js";
import { BotModelPickerModal } from "./bot-model.js";
import { memoryAvailable } from "../../sessions/context/memory.js";
import { cutWhole } from "../../sessions/transcript/cut.js";

/** The message to Pi a reply answers: the newest one before it. */
function promptBefore(entryId) {
    const { view } = store.state;

    for (let index = view.order.indexOf(entryId) - 1; index >= 0; index--) {
        const entry = view.entries.get(view.order[index]);

        if (entry?.kind === "user") {
            return entry;
        }
    }

    return undefined;
}

/** A message as the start of a lesson: one line, cut to a lesson's length. */
function lessonFrom(text) {
    const flat = text.replace(/\s+/g, " ").trim();

    return flat.length > 300 ? `${cutWhole(flat, 299)}…` : flat;
}

/** A fork or a send again on its way: a second tap waits for it. */
let branching = false;

/** Make a new session from this one and open it. A second tap while the first is on its way does nothing. */
const openBranch = (run) => {
    if (branching) {
        return;
    }

    branching = true;
    attempt(async () => {
        const created = await run();

        navigate(created.id);
        notify("info", "Opened the new session. The original is unchanged.");
    }).finally(() => {
        branching = false;
    });
};

// Unknown outcomes keep the exact request; a refusal leaves the form editable.
function useResend(id, entryId, worktree) {
    const [status, setStatus] = useState({});
    const pending = useRef(false);
    const mounted = useRef(true);

    useEffect(
        () => () => {
            mounted.current = false;
        },
        [],
    );
    const sheet = store.state.sheet;
    const active = () =>
        mounted.current && store.state.sheet === sheet && store.state.conversationId === id;

    const send = async ({ model, thinkingLevel, speed, text } = {}) => {
        if (pending.current || !active()) {
            return;
        }

        const body = status.retry ?? {
            entryId,
            worktree,
            attempt: uid(),
            model,
            thinkingLevel,
            speed,
            text,
        };

        pending.current = true;
        setStatus({ busy: true });

        try {
            const created = await actions.resend(id, body);

            if (!created.id) {
                throw new Error("Missing confirmation.");
            }

            if (active()) {
                navigate(created.id);
                notify("info", "Opened the new session. The original is unchanged.");
            }
        } catch (error) {
            if (error.status >= 400 && error.status < 500) {
                setStatus({ error: error.message });
            } else {
                setStatus({
                    retry: body,
                    error: "No confirmation. Retry to find or finish this send.",
                });
            }
        } finally {
            pending.current = false;
        }
    };

    return { ...status, send };
}

function ResendModel({ choice, model, change, onOpen }) {
    const fastSupported = Boolean(model?.fastSupported);
    const agent = {
        ...choice,
        modelName: model?.name,
        reasoning: model?.reasoning,
        available: Boolean(model),
        fastSupported,
        effectiveSpeed: fastSupported ? choice.speed : "normal",
    };

    return html`<div class="field onb-default-model">
        <span class="label">Model</span>
        <${ModelChip} agent=${agent} onOpen=${onOpen} />
        ${!model && html`<span class="warn small">Unavailable. Choose another model.</span>`}
        <${ModelSelectionControls}
            agent=${agent}
            speedId="resend"
            speedAllowed=${choice.speed !== undefined}
            configure=${change}
            thinking=${{
                reasoning: model?.reasoning,
                levels: model?.levels,
                value: choice.thinkingLevel,
                onChange: (thinkingLevel) => change({ thinkingLevel }),
            }}
        />
        ${
            choice.fallback.length > 0 &&
            html`<p class="muted small">Missing history · ${choice.fallback.join(" · ")}</p>`
        }
    </div>`;
}

function ResendForm({ id, prompt, editor, worktree, onClose }) {
    const field = useRef(null);
    const [text, setText] = useState(editor.text);
    const [choice, setChoice] = useState(null);
    const [previewError, setError] = useState("");
    const [trigger, setTrigger] = useState(null);
    const { models } = store.state;
    const { busy, send, retry, error: refusal } = useResend(id, prompt.id, worktree);
    const change = (patch) => setChoice((previous) => ({ ...previous, ...patch }));

    const select = (key) => {
        const next = models.find((row) => modelKey(row) === key);

        if (!next || next.signIn) {
            return false;
        }

        change({
            model: { provider: next.provider, modelId: next.id },
            thinkingLevel: adjustedThinking(next.levels, choice.thinkingLevel),
        });
    };

    useEffect(() => {
        actions
            .resendPreview(id, prompt.id)
            .then(setChoice, (failure) => setError(failure.message));
    }, []);
    const model = models.find((row) => modelKey(row) === modelKey(choice?.model) && !row.signIn);

    const error = previewError || refusal;
    const label = retry ? "Retry" : "Send in a new session";

    return html`<${SubSheet}
        title=${text === undefined ? "Send again" : "Edit and send again"}
        onClose=${onClose}
        focusRef=${field}
        returnFocusTo=${editor.trigger}
        footer=${html`<div class="sheet-actions">
            <button
                class="button primary"
                disabled=${busy || (!retry && !model)}
                onClick=${() => send({ ...choice, text })}
            >${busy ? "Sending…" : label}</button>
        </div>`}
    >
        <fieldset disabled=${busy || retry} class="field">
            ${
                text === undefined
                    ? html`<div class="message-preview">${writtenText(prompt) || "(attachments)"}</div>`
                    : html`<label class="field">
                          <span class="label">Message</span>
                          <textarea
                              ref=${field}
                              rows="5"
                              value=${text}
                              onInput=${(event) => setText(event.currentTarget.value)}
                          ></textarea>
                      </label>`
            }
            ${
                choice &&
                html`<${ResendModel}
                    ...${{ choice, model, change }}
                    onOpen=${(event) => setTrigger({ current: event.currentTarget })}
                />`
            }
        </fieldset>
        ${!choice && !error && html`<p role="status">Loading model…</p>`}
        ${error && html`<div class="error err" role="alert">${error}</div>`}
    <//>
    ${
        trigger &&
        html`<${BotModelPickerModal}
            models=${models}
            current=${modelKey(choice.model)}
            allowDefault=${false}
            returnFocusTo=${trigger}
            onPick=${select}
            onClose=${() => setTrigger(null)}
        />`
    }`;
}

function SendAgain({ prompt, worktree, toPi }) {
    const [id] = useState(store.state.view.conversation.id);
    const [editor, setEditor] = useState(null);
    const request = useResend(id, prompt.id, worktree);
    const open = (text) => (event) =>
        setEditor({ text, trigger: { current: event.currentTarget } });
    const current = `With ${modelLabel(store.state.view.agent)}`;
    const quick = request.retry ? "Retry" : current;
    const locked = request.busy || request.retry;

    return html`<div class="group-title">Send again in a new session</div>
    <button class="list-item" disabled=${request.busy} onClick=${() => request.send()}>
        <span>${request.busy ? "Sending…" : quick}</span>
        <span class="muted small">same model</span>
    </button>
    ${!editor && request.error && html`<div class="error err" role="alert">${request.error}</div>`}
    ${!locked && item("Send again…", open(), "choose settings")}
    ${!locked && toPi && item("Edit and send again…", open(writtenText(prompt)))}
    ${
        editor &&
        html`<${ResendForm}
            ...${{ id, prompt, editor, worktree }}
            onClose=${() => setEditor(null)}
        />`
    }`;
}

/** What can be done with one message: fork from it, edit it, send it again, or copy it. */
export function MessageSheet({ entryId }) {
    const { view } = store.state;
    const entry =
        view.entries.get(entryId) ?? store.state.history?.find((each) => each.id === entryId);
    const [worktree, setWorktree] = useState(false);

    if (entry?.kind !== "user" && entry?.kind !== "assistant") {
        return html`<${Sheet} title="Message" onClose=${closeSheet}>
            <p class="muted">This message is not here anymore.</p>
        <//>`;
    }

    // A bot chat (anchor or fresh profile session) can also launch a fresh chat via submitProfileSession.
    const currentChat = store.state.sessions.find((chat) => chat.id === view.conversation?.id);
    // Forks are new sessions: who may start one may fork (never from an internal Group room).
    const canBranch =
        canSteer() &&
        !scoped() &&
        view.conversation?.kind === "session" &&
        currentChat?.groupRoom === undefined;
    const botProfileId = currentChat?.bot?.id ?? currentChat?.profileId;
    const botAnchor =
        botProfileId === undefined
            ? undefined
            : store.state.sessions.find((chat) => chat.bot?.id === botProfileId && !chat.archived);
    const canSendInNewBotChat = canSteer() && !scoped() && botAnchor !== undefined;
    // A message to Pi (from anyone), or one of its replies.
    const toPi = entry.kind === "user";
    const text = toPi ? writtenText(entry) : replyText(entry);
    // A message of files alone has no words: its preview says so, and there is nothing to copy or remember.
    const filesAlone = toPi && text.trim() === "";
    const prompt = toPi ? entry : promptBefore(entryId);

    const copy = () => {
        closeSheet();
        copyText(text).then(
            () => notify("info", "Copied."),
            () => notify("error", "Could not copy."),
        );
    };

    return html`<${Sheet} title=${toPi ? "Message" : "Reply"} onClose=${closeSheet}>
        <div class="message-preview">${filesAlone ? "(attachments)" : text}</div>
        ${
            canBranch &&
            view.conversation.inRepository &&
            html`<div class="sheet-list">
                <div class="extension message-worktree">
                    <div class="extension-main">New sessions get a git worktree of their own</div>
                    <${Switch}
                        on=${worktree}
                        label="New sessions get a git worktree of their own"
                        onChange=${() => setWorktree(!worktree)}
                    />
                </div>
            </div>`
        }
        <div class="sheet-list message-actions">
            ${canBranch && !toPi && item("Fork from here", () => openBranch(() => actions.fork(entry.id, { worktree })), "everything up to this reply")}
            ${
                canSendInNewBotChat &&
                !filesAlone &&
                item(
                    "Send in new bot chat",
                    () =>
                        openBranch(() =>
                            actions.submitFirstBotMessage(botAnchor.id, crypto.randomUUID(), text),
                        ),
                    `fresh ${botAnchor.bot.name} chat`,
                )
            }
            ${canBranch && prompt && html`<${SendAgain} key=${prompt.id} ...${{ prompt, worktree, toPi }} />`}
            ${
                memoryAvailable() &&
                canSteer() &&
                !filesAlone &&
                item(
                    "Remember…",
                    () => openSheet({ type: "memory", draft: lessonFrom(text) }),
                    "keep it as a lesson for Pi",
                )
            }
            ${!filesAlone && item("Copy text", copy)}
        </div>
    <//>`;
}
