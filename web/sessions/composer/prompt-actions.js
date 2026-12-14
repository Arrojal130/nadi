/**
 * Reusable predefined-prompt picker (`PromptActions`): fetches owner-only prompts from
 * `/api/prompt-actions`, lets the owner choose a target bot (defaulting to each prompt's `bot`
 * frontmatter), starts a fresh session, and prefills the composer draft without sending.
 */
import { useEffect, useState } from "preact/hooks";
import { InfoTip, SubSheet } from "../../shell/controls.js";
import {
    actions,
    api,
    closeSettings,
    closeSheet,
    drafts,
    navigate,
    notify,
    store,
    uid,
} from "../stream/store.js";
import { html, Icon } from "../../shell/ui.js";

/** Replace `${key:-default}` and `${key}` once without re-interpolating substituted values. */
export function interpolatePrompt(template, vars = {}) {
    return String(template ?? "").replace(
        /\$\{([a-zA-Z0-9_]+)(?::-([^}]*))?\}/g,
        (_match, key, fallback) => {
            const value = vars?.[key];

            if (value !== undefined && value !== null && String(value) !== "") {
                return String(value);
            }

            return fallback ?? "";
        },
    );
}

function activeBots() {
    return (store.state.sessions ?? []).filter(
        (session) => session.bot !== undefined && !session.botRetired,
    );
}

function findBotSession(bots, hint) {
    if (!hint) {
        return bots.find((session) => session.bot.main === true) ?? null;
    }

    const want = String(hint).trim().toLowerCase();

    if (want === "main" || want === "noid") {
        return bots.find((session) => session.bot.main === true) ?? null;
    }

    return (
        bots.find(
            (session) =>
                session.bot.name.trim().toLowerCase() === want ||
                String(session.bot.id ?? "").toLowerCase() === want ||
                String(session.bot.agentSlug ?? "").toLowerCase() === want,
        ) ?? null
    );
}

function resolveTargetBot(bots, pickerValue, promptBot, defaultBot) {
    if (pickerValue === "plain") {
        return null;
    }

    if (pickerValue !== "auto") {
        return bots.find((session) => String(session.id) === pickerValue);
    }

    const hint = promptBot ?? defaultBot;
    const target = findBotSession(bots, hint);

    return target ?? (hint ? undefined : null);
}

function usePredefinedPrompts() {
    const [prompts, setPrompts] = useState(null);
    const [error, setError] = useState(null);

    useEffect(() => {
        let live = true;

        api("prompt-actions").then(
            (res) => {
                if (live) {
                    setPrompts(Array.isArray(res?.prompts) ? res.prompts : []);
                }
            },
            (failure) => {
                if (live) {
                    setError(failure.message || "Could not load prompts.");
                }
            },
        );

        return () => {
            live = false;
        };
    }, []);

    return { prompts, error };
}

function PromptActionList({ prompts, surface, bots, pickerValue, defaultBot, busy, onLaunch }) {
    if (prompts.length === 0) {
        return html`<p class="muted small">
            No prompts found. Add Markdown files in <span class="mono">~/.agents/prompts/</span>.
        </p>`;
    }

    return html`<div class="sheet-list prompt-action-list">
        ${prompts.map((prompt) => {
            const target = resolveTargetBot(bots, pickerValue, prompt.bot, defaultBot);
            let targetName = target?.bot.name ?? "Plain chat";

            if (target === undefined) {
                targetName = "Bot unavailable";
            }

            const surfaceNote =
                !surface && prompt.surfaces.length > 0 ? ` · ${prompt.surfaces.join(", ")}` : "";
            const meta = `${targetName} · ${prompt.source === "user" ? "custom" : "built-in"}${surfaceNote}`;

            return html`<button
                key=${prompt.id}
                type="button"
                class="sheet-row prompt-action-row"
                disabled=${busy}
                onClick=${() => onLaunch(prompt)}
            >
                <span class="prompt-action-copy">
                    <span class="prompt-action-title">${prompt.label}</span>
                    ${
                        prompt.description &&
                        html`<span class="prompt-action-desc muted small">
                            ${prompt.description}
                        </span>`
                    }
                    <span class="mono small muted">${meta}</span>
                </span>
                <span class="samskara-row-chev" aria-hidden="true">
                    <${Icon} name="chevron" size=${16} />
                </span>
            </button>`;
        })}
    </div>`;
}

async function openPromptTarget(target, text) {
    const created = target
        ? await actions.startBotSession(target.id, uid())
        : await actions.createSession(store.state.view.conversation?.cwd);

    drafts.set(created.id, text);

    return created.id;
}

function usePromptLauncher(pickerValue, defaultBot, vars, onClose) {
    const [busy, setBusy] = useState(false);
    const [launchError, setLaunchError] = useState(null);

    const launch = async (prompt) => {
        if (busy) {
            return;
        }

        setBusy(true);
        setLaunchError(null);

        try {
            const target = resolveTargetBot(activeBots(), pickerValue, prompt.bot, defaultBot);

            if (target === undefined) {
                throw new Error("Target bot not found. Choose another bot or Plain chat.");
            }

            const text = interpolatePrompt(prompt.template, vars);
            const id = await openPromptTarget(target, text);

            onClose?.();
            closeSheet();
            closeSettings();
            navigate(id);

            notify("info", "Prompt ready in composer — review and send.");
        } catch (failure) {
            setLaunchError(failure.message || "Could not start prompt session.");
        } finally {
            setBusy(false);
        }
    };

    return { busy, launchError, launch };
}

function PromptActionsBar({
    bots,
    pickerValue,
    busy,
    surface,
    canToggleAll,
    showAll,
    onPick,
    onToggleAll,
}) {
    return html`<div class="prompt-actions-bar">
        <div class="field prompt-actions-bot-field">
            <label class="label samskara-field-head" for="prompt-actions-bot">
                <span>Target bot</span>
                <${InfoTip} label="Target bot">
                    Starts a fresh chat and fills the composer without sending.
                <//>
            </label>
            <select
                id="prompt-actions-bot"
                value=${pickerValue}
                disabled=${busy}
                onChange=${(event) => onPick(event.currentTarget.value)}
            >
                <option value="auto">Recommended (prompt default)</option>
                ${bots.map(
                    (session) => html`<option key=${session.id} value=${String(session.id)}>
                        ${session.bot.name}${session.bot.main ? " (Host)" : ""}
                    </option>`,
                )}
                <option value="plain">Plain chat (no bot)</option>
            </select>
        </div>
        ${
            canToggleAll &&
            html`<button type="button" class="button small" onClick=${onToggleAll}>
                ${showAll ? `Only ${surface}` : "Show all"}
            </button>`
        }
    </div>`;
}

function filterPrompts(prompts, surface, showAll) {
    if (prompts === null) {
        return null;
    }

    if (surface && !showAll) {
        return prompts.filter((each) => each.surfaces.includes(surface));
    }

    return prompts;
}

/**
 * Stacked SubSheet listing predefined prompts. Clicking a prompt opens a fresh session with the
 * selected bot and prefills the composer draft without auto-sending.
 */
export function PromptActions({ surface, vars, defaultBot, title = "Prompts", onClose }) {
    const bots = activeBots();
    const { prompts, error } = usePredefinedPrompts();
    const [pickerValue, setPickerValue] = useState("auto");
    const [showAll, setShowAll] = useState(!surface);
    const { busy, launchError, launch } = usePromptLauncher(pickerValue, defaultBot, vars, onClose);
    const visible = filterPrompts(prompts, surface, showAll);
    const canToggleAll = Boolean(surface && prompts && prompts.length > visible.length);
    const alertText = error || launchError;
    const subtitle =
        surface && !showAll
            ? `Starters for ${surface} · prefills a new draft`
            : "Prefills a new session draft without sending";

    return html`<${SubSheet} title=${title} subtitle=${subtitle} onClose=${onClose}>
        <div class="prompt-actions-body">
            ${alertText && html`<div class="error-box small" role="alert">${alertText}</div>`}
            <${PromptActionsBar}
                bots=${bots}
                pickerValue=${pickerValue}
                busy=${busy}
                surface=${surface}
                canToggleAll=${canToggleAll}
                showAll=${showAll}
                onPick=${setPickerValue}
                onToggleAll=${() => setShowAll((prev) => !prev)}
            />
            ${
                visible === null
                    ? html`<p class="muted small">Loading…</p>`
                    : html`<${PromptActionList}
                          prompts=${visible}
                          surface=${showAll ? undefined : surface}
                          bots=${bots}
                          pickerValue=${pickerValue}
                          defaultBot=${defaultBot}
                          busy=${busy}
                          onLaunch=${launch}
                      />`
            }
        </div>
    <//>`;
}
