// The fields a routine's page edits that are not its time: how it runs, its script or gate, its chat, its spend cap and
// how many times it runs; and what a new routine sends.
import { useCallback, useEffect, useState } from "preact/hooks";
import { GateSelect, RunChatSelect } from "../access/gate-ui.js";
import { InfoTip } from "../shell/controls.js";
import { actions, store } from "../sessions/stream/store.js";
import { html } from "../shell/ui.js";

export const newAttemptId = () =>
    typeof crypto?.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** Bots a routine can belong to: every one but the main bot, with their faces. */
export function routineBots(sessions) {
    return sessions
        .filter((each) => each.bot !== undefined && !each.bot.main && !each.botRetired)
        .map((each) => each.bot)
        .sort((a, b) => a.name.localeCompare(b.name));
}

/** What POST /api/routines gets for a new routine. */
export function buildRoutinePayload(fields) {
    const {
        attemptId,
        bot,
        title,
        text,
        when,
        gate,
        capUnit,
        capLimit,
        script,
        runIn,
        times,
        drop,
    } = fields;
    const payload = {
        attemptId,
        bot,
        when: when.trim(),
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...(script ? { script: true } : { text: text.trim() }),
        ...(typeof runIn === "number" ? { runIn } : {}),
        ...(runIn === null ? { keepHome: true } : {}),
        ...(times !== null && times !== undefined ? { times, drop } : {}),
    };

    if (title.trim() !== "") {
        payload.title = title.trim();
    }

    if (gate !== "") {
        payload.gate = gate;
    }

    if (!script && capUnit !== "none") {
        const limit = Number(capLimit);

        if (!Number.isFinite(limit) || limit <= 0) {
            throw new Error(
                capUnit === "tokens"
                    ? "Enter a positive token cap, or choose No cap."
                    : "Enter a positive dollar cap, or choose No cap.",
            );
        }

        payload.budget = {
            unit: capUnit,
            limit: capUnit === "tokens" ? Math.round(limit) : limit,
        };
    }

    return payload;
}

export function SpendCapField({ capUnit, capLimit, saving, onUnit, onLimit }) {
    return html`<div class="field">
        <div class="label label-info">
            <span>Spend cap</span>
            <${InfoTip} label="Spend cap">
                Optional ceiling in dollars or tokens on what this routine spends in total, in any chat.
            <//>
        </div>
        <div class="segmented" role="group" aria-label="Spend cap unit">
            ${[
                ["none", "No cap"],
                ["cost", "Cost ($)"],
                ["tokens", "Tokens"],
            ].map(
                ([unit, label]) => html`<button
                    key=${unit}
                    type="button"
                    class=${capUnit === unit ? "on" : ""}
                    aria-pressed=${capUnit === unit}
                    disabled=${saving}
                    onClick=${() => onUnit(unit)}
                >
                    ${label}
                </button>`,
            )}
        </div>
        ${
            capUnit !== "none" &&
            html`<input
                class="mono"
                type="number"
                min=${capUnit === "tokens" ? "1" : "0.01"}
                step=${capUnit === "tokens" ? "1" : "any"}
                aria-label=${capUnit === "tokens" ? "Token cap" : "Dollar cap"}
                placeholder=${capUnit === "tokens" ? "50000" : "2.00"}
                value=${capLimit}
                disabled=${saving}
                onInput=${(event) => onLimit(event.currentTarget.value)}
            />`
        }
    </div>`;
}

export function GateScriptField({ value, onChange, saving, script }) {
    const [lookup, setLookup] = useState({ status: "loading" });
    const loadGates = useCallback(async () => {
        setLookup({ status: "loading" });

        try {
            const res = await actions.gates();

            setLookup({ status: "ready", gates: res.gates ?? [] });
        } catch {
            setLookup({ status: "error" });
        }
    }, []);

    useEffect(() => {
        void loadGates();
    }, [loadGates]);

    return html`<div class="field">
        <div class="label label-info">
            <span>${script ? "Script" : "Gate script"}</span>
            <${InfoTip} label=${script ? "Script" : "Gate script"}>
                ${
                    script
                        ? "An executable in the server's gates/ folder. Its context is the message; wake false or an empty context stays silent. Ask a bot to write one with the gate tool."
                        : "Optional executable in the server's gates/ folder that decides whether to wake the bot before spending model tokens."
                }
            <//>
        </div>
        <${GateSelect}
            gates=${lookup.gates}
            value=${value}
            required=${script}
            disabled=${saving || lookup.status !== "ready"}
            label=${script ? "Script" : "Gate script"}
            onChange=${onChange}
        />
        ${lookup.status === "loading" && html`<span class="muted small" role="status">Loading gate scripts…</span>`}
        ${
            lookup.status === "error" &&
            html`<div class="error-box small">
                <div role="alert">Could not load gate scripts.</div>
                <button class="button small" type="button" onClick=${loadGates}>Retry</button>
            </div>`
        }
        ${
            lookup.status === "ready" &&
            lookup.gates.length === 0 &&
            html`<span class="muted small">
                No scripts in the server's <code class="mono">gates/</code> folder yet.
            </span>`
        }
    </div>`;
}

export function RunsField({ script, saving, onChange }) {
    return html`<div class="field">
        <span class="label">Runs</span>
        <div class="segmented" role="group" aria-label="Runs">
            ${[
                [false, "With the bot"],
                [true, "Script only"],
            ].map(
                ([value, label]) => html`<button
                    key=${label}
                    type="button"
                    class=${script === value ? "on" : ""}
                    aria-pressed=${script === value}
                    disabled=${saving}
                    onClick=${() => onChange(value)}
                >
                    ${label}
                </button>`,
            )}
        </div>
        ${script && html`<span class="muted small">No model: the script's output is the message.</span>`}
    </div>`;
}

export function ChatField({ state, set, saving, home = null, botId }) {
    return html`<label class="field">
        <span class="label">Chat</span>
        <${RunChatSelect}
            sessions=${store.state.sessions}
            home=${home}
            botId=${botId}
            value=${state.runIn}
            fresh=${true}
            disabled=${saving}
            label="Chat"
            onChange=${set.runIn}
        />
        ${
            !state.script &&
            typeof state.runIn === "number" &&
            state.capUnit !== "none" &&
            html`<span class="muted small">
                The spend cap counts what this routine spends in any chat. That chat's own limits apply too.
            </span>`
        }
    </label>`;
}

/** What each way of running needs: a script, or a prompt and a complete spend cap. */
export function isFilled({ script, gate, text, capUnit, capLimit }) {
    if (script) {
        return gate !== "";
    }

    return text.trim() !== "" && (capUnit === "none" || capLimit.trim() !== "");
}
