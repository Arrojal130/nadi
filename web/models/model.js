// The model picker: a menu over the model chip, searchable once there are many models; and the same menu for the model
// and thinking level new sessions start with.
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import {
    actions,
    api,
    attempt,
    closeSheet,
    openSheet,
    notify,
    store,
    uiOf,
} from "../sessions/stream/store.js";
import { useDragToClose } from "../shell/gestures.js";
import {
    anchorStyle,
    BOTTOM_SHEETS,
    html,
    Icon,
    popAnchor,
    scrimPress,
    SheetEmbed,
} from "../shell/ui.js";
import { chatSpeedAvailable, FastToggle } from "./fast.js";
import {
    adjustedThinking,
    MODEL_SEARCH_AT,
    modelKey,
    ModelPickerList,
    ModelScopeToggle,
    useModelPicker,
} from "./model-picker.js";
import { ThinkingEffort } from "./thinking-effort.js";

/** Over the message box the picker is 330px wide; on a phone, the width `popAnchor` gives. */
const widthOf = (anchor) =>
    matchMedia("(min-width: 700px)").matches ? Math.min(anchor.width, 330) : anchor.width;

const coarsePointer = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

/** Where the picker opens: above the message box's model chip (`popAnchor`). */
// A room's chip (a Scratch or inactive pane) picks for that room; a draft picks over `.profile-draft`; active pane prefers `[data-active]`.
const modelAnchor = (room, isDraft = false) => {
    if (isDraft) {
        return popAnchor(".profile-draft .model-chip");
    }

    if (room && room !== store.state.conversationId) {
        return popAnchor(`[data-room="${room}"] .model-chip`);
    }

    return popAnchor(
        document.querySelector(".session-pane[data-active] .model-chip")
            ? ".session-pane[data-active] .model-chip"
            : ".model-chip",
    );
};

/** Whether the server keeps a default model: one started before it did sends none, and would ignore one. */
export const defaultsKept = () => store.state.server?.defaultModel !== undefined;

// Keep picks in order even if the picker is closed and reopened while a save is in flight.
const modelSaves = new Map();

function queueModelSave(target, save) {
    const queued = (modelSaves.get(target) ?? Promise.resolve()).then(() => attempt(save));

    modelSaves.set(target, queued);
    store.set({});
    void queued.then(() => {
        if (modelSaves.get(target) === queued) {
            modelSaves.delete(target);
            store.set({});
        }
    });

    return queued;
}

async function savePickerChoice({ id, draft, change, setError }) {
    setError("");

    if (draft) {
        const saved = draft.onPick(change);

        if (!saved) {
            setError("The draft could not save this choice.");
        }

        return saved;
    }

    return queueModelSave(id, async () => {
        try {
            return await api(`c/${id}/configure`, change);
        } catch (failure) {
            setError(failure.message);
            notify("error", failure.message);

            return false;
        }
    });
}

function useModelChoice({ id, forDefault, currentKey, level, defaultModel, draft }) {
    const target = draft?.key ?? (forDefault ? "default" : id);
    const [preview, setPreview] = useState(null);
    const visible = preview?.target === target && preview?.key === currentKey ? preview : null;
    const [error, setError] = useState("");
    const [speedPending, setSpeedPending] = useState(false);
    const configure = (change) => savePickerChoice({ id, draft, change, setError });
    const saveDefault = (choice) =>
        queueModelSave("default", async () => {
            setError("");

            try {
                return await actions.setDefaultModel(choice);
            } catch (failure) {
                setError(failure.message);

                throw failure;
            }
        });
    const setDefault = (model, thinkingLevel, speed) =>
        saveDefault({
            provider: model.provider,
            modelId: model.id ?? model.modelId,
            thinkingLevel,
            speed,
        });

    // A successful HTTP response can arrive before the saved level reaches this tab's stream.
    useEffect(() => {
        if (preview && (!visible || (preview.saved && preview.level === level))) {
            setPreview((now) => (now === preview ? null : now));
        }
    }, [preview, visible, level]);

    const think = async (choice) => {
        if (draft) {
            await configure({ thinkingLevel: choice });

            return;
        }

        const next = { target, key: currentKey, level: choice, saved: false };

        setPreview(next);
        const saved = forDefault
            ? await setDefault(defaultModel, choice)
            : await configure({ thinkingLevel: choice });
        const result = saved ? { ...next, saved: true } : null;

        setPreview((now) => (now === next ? result : now));
    };

    return {
        pending: Boolean(visible) || speedPending || modelSaves.has(id),
        setSpeedPending,
        levelShown: visible?.level ?? level,
        configure,
        setDefault,
        saveDefault,
        think,
        error,
    };
}

function livePickerState(chosen, defaultModel, agent, forDefault) {
    if (forDefault) {
        return {
            current: chosen,
            currentKey: modelKey(chosen),
            levels: defaultModel?.levels ?? ["off"],
            level: chosen?.thinkingLevel ?? agent?.thinkingLevel ?? "off",
            reasoning: defaultModel?.reasoning,
        };
    }

    const current = agent?.model;

    return {
        current,
        currentKey: modelKey(current),
        levels: agent?.levels ?? ["off"],
        level: agent?.thinkingLevel ?? "off",
        reasoning: agent?.reasoning,
    };
}

function resolvePickerState(models, chosen, agent, forDefault) {
    const isDefault = (model) =>
        chosen?.provider === model?.provider && chosen?.modelId === (model?.id ?? model?.modelId);
    const defaultModel = models.find(isDefault);
    const state = livePickerState(chosen, defaultModel, agent, forDefault);

    const speed = chosen?.speed ?? "normal";
    const sessionIsDefault =
        isDefault(agent?.model) &&
        (chosen?.thinkingLevel ?? "off") === (agent?.thinkingLevel ?? "off") &&
        speed === (agent?.speed ?? "normal");
    const speedAgent = forDefault
        ? { speed, fastSupported: defaultModel?.fastSupported && !defaultModel.signIn }
        : agent;

    return { isDefault, defaultModel, sessionIsDefault, speedAgent, ...state };
}

/** The chat the picker is for, fixed when it opens: a room's (a Scratch beside the open chat), else the open chat. */
function usePickerRoom() {
    const [room] = useState(() => store.state.sheet?.conversationId ?? store.state.conversationId);

    return { room, view: uiOf(room).view };
}

/**
 * The model picker: a menu that opens up from the message box's model chip, with the current model first and checked,
 * and a compact folded Thinking Effort pill below, then, for the owner, Make default. Arrows and Enter pick, and Tab
 * switches between the scoped models (Pi's `enabledModels`) and all of them; a search box shows when there are many
 * models, or when `/model son` opened it already searching. Opened for the default (`forDefault`, from the menu), it
 * picks the model and thinking level new sessions start with instead, and stays open for both.
 */
export function ModelPicker({ forDefault: forDefaultProp = false } = {}) {
    const { models, server, me } = store.state;
    const { room, view } = usePickerRoom();
    const [openedSheet] = useState(() => store.state.sheet);
    const draft = openedSheet?.draft ?? null;
    // Settings shows it as a page, with no sheet in the store: the page says it is for the default.
    const [forDefault] = useState(() => forDefaultProp || store.state.sheet?.forDefault === true);
    const [initialQuery] = useState(() => store.state.sheet?.query ?? "");
    // Decided once: a search box that went away when emptied would take the caret with it.
    const [searchable] = useState(() => models.length > MODEL_SEARCH_AT || initialQuery !== "");
    const [anchor, setAnchor] = useState(() =>
        forDefault ? null : modelAnchor(room, Boolean(draft)),
    );
    const box = useRef(null);
    const search = useRef(null);
    const list = useRef(null);
    const agent = draft ? draft.read() : view.agent;
    // the default model as a page of Settings: the list in the page, not a menu over it.
    const embedded = useContext(SheetEmbed) !== null;

    // On a phone, a swipe away from where it opens closes it, as a sheet's does.
    useDragToClose(box, {
        dir: anchor?.down ? "up" : "down",
        onClose: closeSheet,
        enabled: !embedded && BOTTOM_SHEETS.matches,
    });
    const owner = me?.role === "owner";
    const chosen = server?.defaultModel ?? null;
    const selection = resolvePickerState(models, chosen, agent, forDefault);
    const { isDefault, defaultModel, current, currentKey, levels, level, reasoning } = selection;
    const isCurrent = (model) => modelKey(model) === currentKey;
    const picker = useModelPicker({
        models,
        currentKey,
        currentProvider: current?.provider ?? null,
        initialQuery,
        sortByCurrent: true,
    });
    const choice = useModelChoice({
        id: room,
        forDefault,
        currentKey,
        level,
        defaultModel,
        draft,
    });

    useEffect(() => {
        if (embedded) {
            return;
        }

        // The default's picker has no chip to open from: it stays in the middle.
        const place = () => setAnchor(forDefault ? null : modelAnchor(room, Boolean(draft)));
        const onKey = (event) => event.key === "Escape" && closeSheet();

        addEventListener("resize", place);
        visualViewport?.addEventListener("resize", place);
        addEventListener("keydown", onKey);
        // Keys go to the picker, not the message box behind it. Phones keep their keyboard down until the search is tapped.
        (searchable && !coarsePointer ? search.current : box.current)?.focus({
            preventScroll: true,
        });

        return () => {
            removeEventListener("resize", place);
            visualViewport?.removeEventListener("resize", place);
            removeEventListener("keydown", onKey);
        };
    }, []);

    const pick = async (model) => {
        if (forDefault) {
            return isCurrent(model)
                ? undefined
                : choice.setDefault(model, adjustedThinking(model.levels, level));
        }

        const same = !draft && isCurrent(model);
        const saved =
            same ||
            (await choice.configure({ model: { provider: model.provider, modelId: model.id } }));

        if (saved && store.state.sheet === openedSheet) {
            closeSheet();
        }
    };

    const onKeyDown = (event) =>
        picker.handleKeyDown(event, {
            allowedTarget: (target) => target === search.current || target === box.current,
            onSelect: (row) => row.model && pick(row.model),
            listEl: list.current,
            allowButtonEnter: true,
        });

    const menu = html`<section
            class=${`pop-menu model-menu ${embedded ? "embedded" : anchor ? (anchor.down ? "down" : "") : "free"}`}
            style=${embedded ? "" : anchorStyle(anchor && { ...anchor, width: widthOf(anchor) })}
            ref=${box}
            role="dialog"
            aria-modal="true"
            aria-label=${forDefault ? "Default model" : "Model"}
            aria-keyshortcuts=${picker.scopedModels.length > 0 ? "Tab" : undefined}
            tabindex="-1"
            onKeyDown=${onKeyDown}
        >
            <div class="grip" aria-hidden="true"></div>
            <${ModelPickerHeader}
                forDefault=${forDefault}
                picker=${picker}
                list=${list}
                search=${searchable ? search : null}
            />
            <${ModelPickerList}
                modelsCount=${models.length}
                shown=${picker.shown}
                query=${picker.query}
                currentKey=${currentKey}
                activeKey=${picker.activeKey}
                isDefault=${(model) => !forDefault && isDefault(model)}
                variant="popover"
                subFormat="provider"
                emptyNoModels="No models are available. Add a provider first."
                listRef=${list}
                keyedRef=${picker.keyed}
                onHoverKey=${(key) => {
                    const index = picker.selectable.findIndex((row) => row.key === key);

                    if (index >= 0) {
                        picker.setCursor(index);
                    }
                }}
                onPickModel=${(model) => pick(model)}
            />
            <${ModelSelectionControls}
                agent=${selection.speedAgent}
                speedId=${forDefault ? "default" : (draft?.key ?? room)}
                speedAllowed=${canPickSpeed({ forDefault, draft, owner, agent, room, chosen })}
                configure=${forDefault ? choice.saveDefault : choice.configure}
                onSpeedPending=${choice.setSpeedPending}
                error=${choice.error}
                thinking=${{ reasoning, levels, value: choice.levelShown, onChange: choice.think }}
            />
            <${ModelPickerDefaultFooter}
                forDefault=${forDefault}
                chosen=${chosen}
                owner=${owner}
                draft=${draft}
                hasCurrent=${models.some((model) => isCurrent(model))}
                sessionIsDefault=${selection.sessionIsDefault}
                agent=${agent}
                choice=${choice}
            />
        </section>`;

    return embedded
        ? menu
        : html`<div class="overlay pop-overlay" onMouseDown=${scrimPress(closeSheet)}>${menu}</div>`;
}

function canPickSpeed({ forDefault, draft, owner, agent, room, chosen }) {
    if (forDefault) {
        return owner && chosen != null;
    }

    return draft ? owner && agent != null : chatSpeedAvailable(room);
}

/** Controlled settings: the host supplies capabilities, target and persistence. */
export function ModelSelectionControls({
    agent,
    speedId,
    speedAllowed,
    onSpeedPending,
    configure,
    thinking,
    error,
}) {
    const fast =
        speedAllowed &&
        html`<${FastToggle}
            id=${speedId}
            agent=${agent}
            configure=${configure}
            onPending=${onSpeedPending}
        />`;
    const controls = thinking.reasoning
        ? html`<${ThinkingEffort}
              compact=${true}
              ...${thinking}
              pillAction=${fast}
          />`
        : fast && html`<div class="model-fast-only">${fast}</div>`;

    return (
        (controls || error) &&
        html`<div class="pop-menu-foot model-thinking-foot">
        ${controls}
        ${error && html`<p class="error" role="alert">${error}</p>`}
    </div>`
    );
}

function ModelPickerDefaultFooter({
    forDefault,
    chosen,
    owner,
    draft,
    hasCurrent,
    sessionIsDefault,
    agent,
    choice,
}) {
    if (!defaultsKept()) {
        return null;
    }

    if (forDefault) {
        return html`<div class="pop-menu-foot pop-menu-default">
            ${
                chosen
                    ? html`<button class="pop-menu-link" onClick=${() => choice.saveDefault(null)}>
                          Clear default
                      </button>`
                    : html`<span class="muted">No default set</span>`
            }
        </div>`;
    }

    // Only the owner makes a default: no one else gets an empty footer.
    if (!owner || draft || !hasCurrent) {
        return null;
    }

    return html`<div class="pop-menu-foot pop-menu-default pop-menu-default-session">
        ${
            sessionIsDefault
                ? html`<span class="pop-menu-default-mark">
                      <${Icon} name="check" size=${13} /> Default
                  </span>`
                : html`<button
                      class="pop-menu-link"
                      title="Start new chats with this model, thinking and speed"
                      disabled=${choice.pending}
                      onClick=${() => choice.setDefault(agent.model, agent.thinkingLevel ?? "off", agent.speed ?? "normal")}
                  >
                      Make default
                  </button>`
        }
    </div>`;
}

function ModelPickerHeader({ forDefault, picker, list, search }) {
    const hasScope = picker.scopedModels.length > 0;

    return html`<header class="pop-menu-head">
            <span>
                ${forDefault ? "Default model" : "Model"}
                ${forDefault && html`<span class="pop-menu-head-sub">for new sessions</span>`}
                ${
                    hasScope &&
                    html`<${ModelScopeToggle}
                        scopeName=${picker.scopeName}
                        showAll=${picker.showAll}
                        tabHint=${true}
                        onChange=${(nextAll) => picker.setShowAll(nextAll, list.current)}
                    />`
                }
            </span>
            <button class="pop-menu-link" onClick=${() => openSheet({ type: "providers" })}>
                <${Icon} name="key" size=${13} /> Providers
            </button>
        </header>
        ${
            search &&
            html`<label class="search pop-menu-search">
                <${Icon} name="search" size=${15} />
                <input
                    ref=${search}
                    placeholder="Search models"
                    aria-keyshortcuts=${hasScope ? "Tab" : undefined}
                    value=${picker.query}
                    onInput=${(event) => picker.setQuery(event.currentTarget.value)}
                />
            </label>`
        }`;
}
