// Group creation and management sub-sheets (NewGroup, MembersSheet, ModelsSheet).
import { useRef, useState } from "preact/hooks";
import { Face, faceOf } from "../../faces/face.js";
import { ModelSelectionControls } from "../../models/model.js";
import { adjustedThinking, ModelChip, modelKey } from "../../models/model-picker.js";
import { api, attempt, notify, store } from "../../sessions/stream/store.js";
import { SubSheet } from "../../shell/controls.js";
import { html } from "../../shell/ui.js";
import { BotModelPickerModal } from "./bot-model.js";

const MIN_MEMBERS = 2;
const MAX_MEMBERS = 8;
const JOIN_MODES = [
    ["from_here", "Join from here"],
    ["with_summary", "Join with summary"],
];

/** The active bots by id, even if their original chat is archived. */
export function botsById() {
    return new Map(
        store.state.sessions
            .filter((session) => session.bot !== undefined && !session.botRetired)
            .map((session) => [session.bot.id, session.bot]),
    );
}

export function NewGroup({ onMade, onCancel }) {
    const bots = [...botsById().values()];
    const [name, setName] = useState("");
    const [members, setMembers] = useState([]);
    // A second activation can arrive before Preact has disabled the button.
    const submitting = useRef(false);
    const [busy, setBusy] = useState(false);
    const flip = (id) =>
        setMembers(members.includes(id) ? members.filter((each) => each !== id) : [...members, id]);

    const make = () => {
        if (submitting.current) {
            return;
        }

        submitting.current = true;
        setBusy(true);
        attempt(async () => {
            const group = await api("groups", { name, members });

            await onMade(group);
        }).finally(() => {
            submitting.current = false;
            setBusy(false);
        });
    };

    return html`<div class="group-new">
        <h3>New group</h3>
        <label class="field">
            <span class="label">Name</span>
            <input
                autofocus
                placeholder="Launch, Research, Trip…"
                value=${name}
                onInput=${(event) => setName(event.currentTarget.value)}
            />
        </label>
        <div class="field">
            <span class="label">Bots (2+, answer in order)</span>
            <div class="group-picks">
                ${bots.map((bot) => {
                    const at = members.indexOf(bot.id);

                    return html`<button
                        type="button"
                        class=${`group-pick ${at >= 0 ? "on" : ""}`}
                        key=${bot.id}
                        aria-pressed=${at >= 0 ? "true" : "false"}
                        onClick=${() => flip(bot.id)}
                    >
                        <${Face} ...${faceOf(bot)} size=${36} label=${bot.name} />
                        <span>${bot.name}</span>
                        ${at >= 0 && html`<span class="group-pick-order">${at + 1}</span>`}
                    </button>`;
                })}
            </div>
            ${
                bots.length < 2 &&
                html`<p class="muted small">Make another bot first (2+ needed).</p>`
            }
        </div>
        <div class="row">
            <button class="button ghost" onClick=${onCancel}>Cancel</button>
            <button
                class="button primary"
                disabled=${busy || name.trim() === "" || members.length < 2}
                onClick=${make}
            >
                Make the group
            </button>
        </div>
    </div>`;
}

function AddMemberForm({ available, botId, history, busy, onSelect, onHistory, onAdd }) {
    return html`<form id="group-add-member" class="field" onSubmit=${onAdd}>
        <div class="field">
            <span class="label">Add a bot</span>
            <select
                class="group-add-select-sync"
                aria-label="Add a bot"
                tabindex="-1"
                value=${botId}
                disabled=${busy}
                onChange=${(event) => onSelect(event.currentTarget.value)}
            >
                <option value="">Choose a bot…</option>
                ${available.map(
                    (bot) => html`<option key=${bot.id} value=${bot.id}>${bot.name}</option>`,
                )}
            </select>
            <div class="group-add-picks" role="radiogroup" aria-label="Choose a bot to add">
                ${available.map((bot) => {
                    const picked = botId === bot.id;

                    return html`<button
                        key=${bot.id}
                        type="button"
                        role="radio"
                        class=${`group-member-pick ${picked ? "on" : ""}`}
                        aria-checked=${picked ? "true" : "false"}
                        disabled=${busy}
                        onClick=${() => onSelect(picked ? "" : bot.id)}
                    >
                        <${Face} ...${faceOf(bot)} size=${24} label=${bot.name} />
                        <span class="group-member-pick-name">${bot.name}</span>
                    </button>`;
                })}
            </div>
        </div>
        <div class="segmented" role="group" aria-label="Join history">
            ${JOIN_MODES.map(
                ([mode, label]) => html`<button
                    key=${mode}
                    type="button"
                    class=${history === mode ? "on" : ""}
                    aria-pressed=${history === mode}
                    disabled=${busy}
                    onClick=${() => onHistory(mode)}
                >
                    ${label}
                </button>`,
            )}
        </div>
        ${
            history === "with_summary" &&
            html`<span class="muted small">Gets a short summary of earlier dialogue.</span>`
        }
    </form>`;
}

function MemberList({ members, bots, disabled, onRemove }) {
    return html`<div class="sheet-list">
        ${members.map((id) => {
            const bot = bots.get(id);
            const name = bot?.name ?? "Unavailable bot";

            return html`<div class="row group-member" key=${id}>
                ${bot && html`<${Face} ...${faceOf(bot)} size=${24} label=${name} />`}
                <span class="grow group-member-name">${name}</span>
                <button
                    type="button"
                    class="button small danger"
                    aria-label=${`Remove ${name}`}
                    disabled=${disabled}
                    onClick=${() => onRemove(id)}
                >
                    Remove
                </button>
            </div>`;
        })}
    </div>`;
}

export function MembersSheet({ group, bots, path, refresh, trigger, onClose }) {
    const [botId, setBotId] = useState("");
    const [history, setHistory] = useState("from_here");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const available = [...bots.values()].filter((bot) => !group.members.includes(bot.id));
    const atMax = group.members.length >= MAX_MEMBERS;
    const atMin = group.members.length <= MIN_MEMBERS;
    const canAdd = !atMax && available.length > 0;
    const selected = available.some((bot) => bot.id === botId) ? botId : "";

    const change = async (action) => {
        setBusy(true);
        setError("");

        try {
            await action();
            await refresh();
        } catch (failure) {
            setError(failure.message ?? String(failure));
        } finally {
            setBusy(false);
        }
    };

    const add = (event) => {
        event.preventDefault();

        if (!busy && canAdd && selected) {
            void change(async () => {
                await api(path, { botId: selected, history });
                setBotId("");
            });
        }
    };

    const remove = (id) =>
        change(() => api(`${path}/${encodeURIComponent(id)}`, undefined, { method: "DELETE" }));

    return html`<${SubSheet}
        title="Members"
        subtitle=${group.name}
        onClose=${onClose}
        returnFocusTo=${trigger}
        footer=${
            canAdd &&
            html`<div class="sheet-actions">
                <button
                    class="button primary"
                    type="submit"
                    form="group-add-member"
                    disabled=${busy || !selected}
                >
                    Add bot
                </button>
            </div>`
        }
    >
        <div class="group-members-body" aria-busy=${busy ? "true" : undefined}>
            <${MemberList}
                members=${group.members}
                bots=${bots}
                disabled=${busy || atMin}
                onRemove=${remove}
            />
            ${
                canAdd
                    ? html`<${AddMemberForm}
                          available=${available}
                          botId=${selected}
                          history=${history}
                          busy=${busy}
                          onSelect=${setBotId}
                          onHistory=${setHistory}
                          onAdd=${add}
                      />`
                    : html`<span class="muted small">${
                          atMax ? "Max 8 bots" : "No other bots to add."
                      }</span>`
            }
            ${error && html`<p class="error small" role="alert">${error}</p>`}
        </div>
    <//>`;
}

function memberAgent(entry, models) {
    const key = modelKey(entry?.model);
    const model = models.find((item) => modelKey(item) === key);
    const fastSupported = model?.fastSupported === true;

    return {
        ...entry,
        modelName: model?.name,
        available: key === null || (model != null && !model.signIn),
        reasoning: model?.reasoning,
        levels: model?.levels,
        fastSupported,
        effectiveSpeed: fastSupported && entry?.speed === "fast" ? entry.effectiveSpeed : "normal",
    };
}

function GroupMemberModelRow({ botId, bot, agent, onOpen }) {
    const name = bot?.name ?? "Unavailable bot";

    return html`<div class="group-model-row" data-bot-id=${botId}>
        <div class="group-model-row-head">
            ${bot && html`<${Face} ...${faceOf(bot)} size=${28} label=${name} />`}
            <div class="group-model-bot">
                <strong>${name}</strong>
                ${bot?.role && html`<span class="muted small">${bot.role}</span>`}
            </div>
        </div>
        <${ModelChip}
            agent=${agent}
            label=${`${name} model`}
            disabled=${bot === undefined}
            onOpen=${onOpen}
        />
    </div>`;
}

// Keep writes ordered even if the sheet closes and reopens during a save.
const memberModelSaves = new Map();

function queueMemberModelSave(endpoint, patch, choice) {
    const previous = memberModelSaves.get(endpoint);

    const save = async () => {
        await previous?.result;

        try {
            return { saved: await api(endpoint, patch, { method: "PUT" }) };
        } catch (failure) {
            return { error: failure.message ?? String(failure) };
        }
    };

    const pending = { choice, result: save() };

    memberModelSaves.set(endpoint, pending);

    return pending;
}

function memberModelChoices(path, memberModels, onMemberModelChange) {
    const endpointFor = (botId) => `${path}/members/${encodeURIComponent(botId)}/model`;
    const choiceFor = (botId) =>
        memberModelSaves.get(endpointFor(botId))?.choice ?? memberModels?.[botId];

    const save = async (botId, patch, preview = patch) => {
        const endpoint = endpointFor(botId);
        const pending = queueMemberModelSave(endpoint, patch, { ...choiceFor(botId), ...preview });

        onMemberModelChange(botId);
        const { saved, error } = await pending.result;
        const latest = memberModelSaves.get(endpoint) === pending;

        if (latest) {
            memberModelSaves.delete(endpoint);
        }

        if (latest || saved !== undefined) {
            onMemberModelChange(botId, saved);
        }

        if (error) {
            notify("error", error);
        }

        return error === undefined;
    };

    return { choiceFor, save };
}

function MemberModelPicker({ models, bot, agent, picker, save, onClose }) {
    const current = modelKey(agent.model);
    const configure = (patch, preview) => save(picker.botId, patch, preview);

    return html`<${BotModelPickerModal}
        models=${models}
        current=${current}
        allowDefault=${false}
        subtitle=${bot?.name}
        returnFocusTo=${picker.trigger}
        onPick=${(key) => {
            const picked = models.find((model) => modelKey(model) === key);
            const model = { provider: picked.provider, modelId: picked.id };
            const thinkingLevel = adjustedThinking(picked.levels, agent.thinkingLevel);

            return configure({ model }, { model, thinkingLevel });
        }}
        onClose=${onClose}
        controls=${html`<${ModelSelectionControls}
            agent=${agent}
            speedId=${picker.botId}
            speedAllowed=${true}
            configure=${configure}
            thinking=${{
                reasoning: agent.reasoning,
                levels: agent.levels,
                value: agent.thinkingLevel,
                onChange: (thinkingLevel) => configure({ thinkingLevel }),
            }}
        />`}
    />`;
}

export function ModelsSheet({ group, bots, path, onMemberModelChange, trigger, onClose }) {
    const models = store.state.models ?? [];
    const { choiceFor, save } = memberModelChoices(path, group.memberModels, onMemberModelChange);
    const [picker, setPicker] = useState(null);

    return html`<${SubSheet}
            title="Models"
            subtitle=${group.name}
            sheetClass="group-models-subsheet"
            returnFocusTo=${trigger}
            onClose=${onClose}
            footer=${html`<div class="sheet-actions">
                <button type="button" class="button primary" onClick=${onClose}>Done</button>
            </div>`}
        >
            <div key="models" class="sheet-list group-models-list">
                ${group.members.map(
                    (botId) => html`<${GroupMemberModelRow}
                    key=${botId}
                    botId=${botId}
                    bot=${bots.get(botId)}
                    agent=${memberAgent(choiceFor(botId), models)}
                    onOpen=${(event) => setPicker({ botId, trigger: { current: event.currentTarget } })}
                />`,
                )}
            </div>
        <//>
        ${
            picker &&
            html`<${MemberModelPicker}
            models=${models}
            bot=${bots.get(picker.botId)}
            agent=${memberAgent(choiceFor(picker.botId), models)}
            picker=${picker}
            save=${save}
            onClose=${() => setPicker((open) => (open === picker ? null : open))}
        />`
        }`;
}
