// Bot model picker modal and model/thinking effort controls for BotSheet and group models.
import { useRef, useState } from "preact/hooks";
import {
    adjustedThinking,
    modelKey,
    ModelPickerList,
    ModelScopeToggle,
    useModelPicker,
} from "../../models/model-picker.js";
import { ModelSelectionControls } from "../../models/model.js";
import { store } from "../../sessions/stream/store.js";
import { InfoTip, SubSheet } from "../../shell/controls.js";
import { html, Icon } from "../../shell/ui.js";

export { modelKey };

export function BotModelPickerModal({
    models,
    current,
    allowDefault = true,
    returnFocusTo,
    onPick,
    onClose,
    subtitle,
    controls,
}) {
    const picker = useModelPicker({
        models,
        currentKey: current,
        allowDefault,
        sortByCurrent: Boolean(controls),
        skipSignIn: true,
        initialShowAll: "missing-current",
    });
    const searchRef = useRef(null);
    const listRef = useRef(null);

    const select = async (key) => {
        if ((await onPick(key)) !== false) {
            onClose();
        }
    };

    const onKeyDown = (event) =>
        picker.handleKeyDown(event, {
            allowedTarget: () => !controls || event.key !== "Tab",
            onSelect: (row) => select(row.kind === "default" ? null : row.key),
            listEl: listRef.current,
            allowButtonEnter: event.target === searchRef.current,
        });

    return html`<${SubSheet}
        title="Model"
        subtitle=${subtitle}
        sheetClass="bot-model-subsheet"
        headActions=${
            picker.scopedModels.length > 0 &&
            html`<${ModelScopeToggle}
            scopeName=${picker.scopeName}
            showAll=${picker.showAll}
            onChange=${(nextAll) => picker.setShowAll(nextAll, listRef.current)}
        />`
        }
        focusRef=${searchRef}
        returnFocusTo=${returnFocusTo}
        onClose=${onClose}
    >
        <div class="bot-model-picker" onKeyDown=${onKeyDown}>
            <label class="search">
                <${Icon} name="search" size=${15} />
                <input
                    ref=${searchRef}
                    type="search"
                    aria-label="Filter models"
                    placeholder="Search models…"
                    value=${picker.query}
                    onInput=${(event) => picker.setQuery(event.currentTarget.value)}
                />
            </label>
            ${
                picker.missingCurrent &&
                html`<div class="bot-model-unavailable warn small" role="status">
                    ${current} (unavailable)
                </div>`
            }
            <${ModelPickerList}
                modelsCount=${models.length}
                shown=${picker.shown}
                showDefault=${picker.showDefault}
                query=${picker.query}
                currentKey=${current}
                activeKey=${picker.activeKey}
                variant="sheet"
                subFormat="key"
                disableSignIn=${true}
                listRef=${listRef}
                keyedRef=${picker.keyed}
                tabIndex=${0}
                onPickDefault=${() => select(null)}
                onPickModel=${(_item, key) => select(key)}
            />
        </div>
        ${controls}
    <//>`;
}

function modelDisableReason({ bot, source, modelView }) {
    if (source === "nadi") {
        return "Model and thinking defaults can only be edited when settings save to an agent file.";
    }

    if (modelView?.fileReadOnly) {
        return "This bot's agent file is read-only here.";
    }

    if (bot.file === undefined || modelView?.notFound) {
        return "This bot has no agent file for model defaults.";
    }

    if (modelView?.error) {
        return modelView.error;
    }

    if (!modelView?.file) {
        return "Agent file model settings are unavailable.";
    }

    return "";
}

function ProfileControls({
    bot,
    draft,
    validation,
    canEdit,
    disabled,
    speed,
    setSpeed,
    onChange,
    onOpen,
}) {
    const { effective, levels, supported } = validation;
    const allowed = !bot.main && (canEdit || bot.file === undefined);
    const inherited = store.state.server?.defaultModel?.speed ?? "normal";
    const agent = {
        speed: speed ?? inherited,
        fastSupported: effective?.fastSupported && !effective.signIn,
    };
    const thinking = {
        reasoning: true,
        compact: false,
        value: draft.thinking,
        levels,
        supported,
        disabled: disabled || !canEdit,
        allowDefault: true,
        onChange: (thinking) => onChange({ ...draft, thinking }),
        onReset: () => onChange({ ...draft, thinking: null }),
        onOpenModelPicker: onOpen,
    };

    return html`<fieldset class="field bot-thinking-field" disabled=${disabled}>
        <span class="label">Thinking</span>
        <${ModelSelectionControls}
            agent=${agent}
            speedId=${bot.id}
            speedAllowed=${allowed}
            configure=${(change) => setSpeed(change.speed)}
            thinking=${thinking}
        />
        ${
            allowed &&
            html`<div class="label-info">
            <span class="muted small">
                ${speed === null ? "Default speed" : "New chat speed"}: ${agent.speed === "fast" ? "Fast" : "Normal"}
            </span>
            <button
                class="text-action"
                type="button"
                disabled=${speed === null}
                onClick=${() => setSpeed(null)}
            >Use default speed</button>
        </div>`
        }
    </fieldset>`;
}

function pickProfileModel(model, draft, view, models) {
    const key = model ?? modelKey(view?.file?.inheritedModel);
    const next = models.find((row) => modelKey(row) === key);
    const thinking =
        draft.thinking === null || !next
            ? draft.thinking
            : adjustedThinking(next.levels, draft.thinking);

    return { model, thinking };
}

export function BotBasicsModel({
    bot,
    source,
    modelView,
    draft,
    validation,
    speed,
    setSpeed,
    canEdit,
    note,
    disabled,
    onChange,
}) {
    const { models } = store.state;
    const [pickerOpen, setPickerOpen] = useState(false);
    const triggerRef = useRef(null);
    const originalPick = modelView?.source
        ? `Original session uses ${modelView.model ? `${modelKey(modelView.model)} · ${modelView.thinkingLevel ?? "off"}` : "no model picked"}.`
        : "";
    const reason = canEdit ? "" : modelDisableReason({ bot, source, modelView });
    const selectDisabled = disabled || !canEdit;
    const selectedModel =
        draft.model === null ? null : models.find((item) => modelKey(item) === draft.model);

    return html`<div class="field" data-part="bot-model">
        <div class="label label-info">
            <span>Model and thinking</span>
            <${InfoTip} label="Model and thinking">
                ${originalPick ? `${originalPick} ` : ""}${
                    reason || "Applies to new chats. Use /reload to update an open chat."
                }
            <//>
            ${note}
        </div>
        <div class="bot-model-fields">
            <div class="field">
                <span class="label">Model</span>
                <button
                    type="button"
                    class="bot-model-trigger"
                    aria-label="Model"
                    disabled=${selectDisabled}
                    ref=${triggerRef}
                    onClick=${() => setPickerOpen(true)}
                >
                    ${
                        draft.model === null
                            ? html`<span class="bot-model-trigger-text muted">
                                  Use default model
                              </span>`
                            : selectedModel
                              ? html`<span class="bot-model-trigger-text">
                                    <span class="bot-model-trigger-name">
                                        ${selectedModel.name}
                                    </span>
                                    <span class="bot-model-trigger-id mono">${draft.model}</span>
                                </span>`
                              : html`<span class="bot-model-trigger-text mono">
                                    ${draft.model} (unavailable)
                                </span>`
                    }
                    <${Icon} name="chevron" size=${14} />
                </button>
            </div>
            <${ProfileControls}
                ...${{ bot, draft, validation, canEdit, disabled, speed, setSpeed, onChange }}
                onOpen=${() => setPickerOpen(true)}
            />
        </div>
        ${
            canEdit &&
            (!validation.available || !validation.supported) &&
            html`<p class="warn small">
                ${
                    !validation.available
                        ? "The chosen model is unavailable or not signed in."
                        : "The chosen thinking level is not supported by this model."
                }
            </p>`
        }
        ${
            pickerOpen &&
            html`<${BotModelPickerModal}
                models=${models}
                current=${draft.model}
                returnFocusTo=${triggerRef}
                onPick=${(model) => onChange(pickProfileModel(model, draft, modelView, models))}
                onClose=${() => setPickerOpen(false)}
            />`
        }
    </div>`;
}
