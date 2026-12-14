import { Fragment } from "preact";
import { useState } from "preact/hooks";
import { BotModelPickerModal } from "../../bots/settings/bot-model.js";
import { ModelSelectionControls } from "../../models/model.js";
import { adjustedThinking, ModelChip, modelKey } from "../../models/model-picker.js";
import { store } from "../../sessions/stream/store.js";
import { html } from "../../shell/ui.js";
import { ChatField } from "../routine-fields.js";

export function RoutineDestination({ state, set, saving, target: { row, saved } }) {
    const retainedModel = state.runIn === saved?.runIn ? row?.retainedModel : undefined;

    return html`<${Fragment}>
        <${ChatField}
            state=${state}
            set=${{ runIn: set("runIn") }}
            saving=${saving}
            home=${row?.sessionId ?? null}
            botId=${row?.program ? (row.botId ?? null) : undefined}
        />
        ${
            !state.script &&
            (state.runIn === "fresh"
                ? html`<${RoutineModelField} choice=${state.modelChoice} onChange=${set("modelChoice")} saving=${saving} />`
                : html`<div class="field">
                <span class="label">Model</span>
                <span class="mono">${retainedModel ?? "Uses the selected chat’s model"}</span>
                <span class="muted small">Choose New chat each run to set a routine model.</span>
                ${
                    state.modelChoice &&
                    html`<button
                        type="button"
                        class="text-action"
                        disabled=${saving}
                        onClick=${() => set("modelChoice")(null)}
                    >Reset routine model</button>`
                }
            </div>`)
        }
    <//>`;
}

function routineAgent(choice, models) {
    if (!choice) {
        return { model: { modelId: "default" }, modelName: "Use default model" };
    }

    const found = models.find((entry) => modelKey(entry) === choice.model);
    const available = !!found && !found.signIn;
    const fastSupported = available && found.fastSupported === true;

    return {
        model: { modelId: choice.model.slice(choice.model.indexOf("/") + 1) },
        modelName: found?.name,
        available,
        reasoning: found?.reasoning,
        levels: found?.levels,
        thinkingLevel: choice.thinking,
        speed: choice.speed,
        effectiveSpeed: fastSupported ? choice.speed : "normal",
        fastSupported,
    };
}

export function RoutineModelField({ choice, onChange, saving }) {
    const [trigger, setTrigger] = useState(null);
    const models = store.state.models ?? [];
    const agent = routineAgent(choice, models);

    const configure = ({ speed, thinkingLevel }) => {
        onChange({
            model: choice.model,
            thinking: thinkingLevel ?? choice.thinking,
            speed: speed ?? choice.speed,
        });
    };

    const pick = (key) => {
        if (key === null) {
            onChange(null);

            return;
        }

        const model = models.find((entry) => modelKey(entry) === key);

        if (!model || model.signIn) {
            return false;
        }

        onChange({
            model: key,
            thinking: adjustedThinking(model.levels, choice?.thinking),
            speed: choice?.speed ?? "normal",
        });
    };

    return html`<fieldset class="field" disabled=${saving}>
        <span class="label">Model</span>
        <${ModelChip} agent=${agent} disabled=${saving} onOpen=${(event) => setTrigger({ current: event.currentTarget })} />
        ${
            choice &&
            html`<${ModelSelectionControls}
        agent=${agent}
        speedId="routine"
        speedAllowed=${true}
        configure=${configure}
        thinking=${{
            reasoning: agent.reasoning,
            levels: agent.levels,
            value: agent.thinkingLevel,
            onChange: (thinkingLevel) => configure({ thinkingLevel }),
        }}
    />`
        }
        ${
            trigger &&
            html`<${BotModelPickerModal}
            models=${models}
            current=${choice?.model ?? null}
            onPick=${pick}
            onClose=${() => setTrigger(null)}
            returnFocusTo=${trigger}
        />`
        }
    </fieldset>`;
}
