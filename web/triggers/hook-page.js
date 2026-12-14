// A webhook's page, in the conversation's place: the bot it posts to, its name and what Pi does with each post, with one
// Save; its address and secret; and what came of its posts. With no id it is a new webhook's page: the same, and Make.
import { useEffect, useRef, useState } from "preact/hooks";
import {
    GateOutcomeList,
    GateSelect,
    isUnscopedOwner,
    notifyRoutinesChanged,
} from "../access/gate-ui.js";
import { BotChips, botOfSession } from "../bots/bot-chip.js";
import { RoutinePage, useAutomationClose } from "./routine-page/page.js";
import { mainBotWatches } from "../extensions/nadi.js";
import { useScheduleData } from "./settings/schedules.js";
import { ChipPick, InfoTip, SwitchLine } from "../shell/controls.js";
import {
    actions,
    api,
    attempt,
    closeTool,
    navigate,
    notify,
    openHookPage,
    store,
} from "../sessions/stream/store.js";
import { copyText, formatWhen, html } from "../shell/ui.js";
import {
    AutomationEmpty,
    AutomationHead,
    AutomationPage,
    Section,
    useNarrow,
} from "./automation-page.js";

/** A hook's full address: the server's public one when it has one, else the one this browser uses. */
const addressOf = (base, hook) => `${(base ?? location.origin).replace(/\/$/, "")}${hook.path}`;

function copy(text, what) {
    copyText(text).then(
        () => notify("info", what),
        () => notify("error", "Could not copy."),
    );
}

/** The bots a hook can post to: each one's main chat; the main bot only when it can act on posts. */
function hookBots(sessions) {
    return sessions
        .filter(
            (each) =>
                each.bot !== undefined && !each.botRetired && (!each.bot.main || mainBotWatches()),
        )
        .map((each) => each.bot)
        .sort(
            (a, b) =>
                Number(b.main === true) - Number(a.main === true) || a.name.localeCompare(b.name),
        );
}

/** Where a draft points: a bot's id, or `chat:<id>` for a chat that is no bot's main one. */
function targetOf(sessions, bots, target) {
    const session = sessions.find((each) => each.id === target);
    const bot = session?.bot;

    return bot && bots.some((each) => each.id === bot.id) ? bot.id : `chat:${target}`;
}

/** What the server reads for a target: `main`, `{ bot }`, or a chat's number. */
function wireTarget(bots, value) {
    if (value.startsWith("chat:")) {
        return Number(value.slice(5));
    }

    return bots.find((each) => each.id === value)?.main ? "main" : { bot: value };
}

// Preserve the original chat chip while another bot is selected in the draft.
function chatChoice(sessions, draft, saved, hook, here) {
    const target = [draft.target, saved?.target].find((value) => value?.startsWith("chat:"));

    if (!target) {
        return !hook && !here?.bot ? here : undefined;
    }

    const id = Number(target.slice(5));
    const title = sessions.find((session) => session.id === id)?.title;

    return { id, title: title ?? (hook?.target === id ? hook.targetTitle : undefined) };
}

function draftOf(hook, sessions, bots) {
    return {
        name: hook.name,
        instructions: hook.instructions ?? "",
        target: targetOf(sessions, bots, hook.target),
        gate: hook.gate ?? "",
    };
}

/** The new hook's draft: to the open chat when it is no bot's main one, else the first bot (the main bot first). */
function newDraftOf(sessions, bots, here) {
    const chat = here && !here.bot ? `chat:${here.id}` : undefined;

    return {
        name: "",
        instructions: "",
        target:
            chat ??
            (here?.bot && bots.some((each) => each.id === here.bot.id)
                ? here.bot.id
                : (bots[0]?.id ?? "")),
        gate: "",
        github: true,
        anyone: false,
    };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function Fields({ draft, set, bots, chat, isOwner, gates, saving, isNew, canGate }) {
    const chatValue = chat ? `chat:${chat.id}` : undefined;

    return html`<fieldset class="routine-page-col" disabled=${saving}>
        <${Section} label="Sends to">
            <${BotChips}
                bots=${bots}
                value=${draft.target}
                onPick=${set("target")}
                disabled=${saving}
                label="Sends to"
                extra=${
                    chat &&
                    html`<${ChipPick}
                        dataKey=${chatValue}
                        label=${chat.title || "This chat"}
                        on=${draft.target === chatValue}
                        onToggle=${() => set("target")(chatValue)}
                        disabled=${saving}
                    />`
                }
            />
            ${
                !isNew &&
                html`<span class="muted small">A new place gets the posts from now on; earlier ones stay where they went.</span>`
            }
        <//>
        <${Section} label="What it does">
            <label class="field">
                <span class="label">Name</span>
                <input
                    aria-label="Name"
                    placeholder="Deploys"
                    maxlength="60"
                    value=${draft.name}
                    onInput=${(event) => set("name")(event.currentTarget.value)}
                />
            </label>
            <label class="field">
                <span class="label">What Pi should do with each post</span>
                <textarea
                    aria-label="What Pi should do with each post"
                    rows="4"
                    placeholder="When a deploy fails, find out why and fix it. Ignore the ones that pass."
                    value=${draft.instructions}
                    onInput=${(event) => set("instructions")(event.currentTarget.value)}
                ></textarea>
            </label>
            ${
                isNew &&
                html`<div class="field">
                    <div class="label label-info">
                        <span>Posted by</span>
                        <${InfoTip} label="Posted by">
                            ${draft.github ? "Signed: GitHub gets the address and a separate secret; the address alone lets nothing in." : "The secret is in the address: anyone who has it can message Pi as you."}
                        <//>
                    </div>
                    <div class="segmented" role="group" aria-label="Posted by">
                        ${[
                            [true, "GitHub"],
                            [false, "Another service"],
                        ].map(
                            ([value, label]) => html`<button
                                key=${label}
                                type="button"
                                class=${draft.github === value ? "on" : ""}
                                aria-pressed=${draft.github === value}
                                onClick=${() => set("github")(value)}
                            >
                                ${label}
                            </button>`,
                        )}
                    </div>
                </div>`
            }
            ${
                isNew &&
                draft.github &&
                html`<${SwitchLine}
                    label="From anyone"
                    info="Off: posts by people without write access to the repository are dropped (gh must be able to push there). On: strangers' words reach Pi fenced as data."
                    on=${draft.anyone}
                    onChange=${set("anyone")}
                />`
            }
            ${
                isOwner &&
                canGate &&
                html`<div class="field">
                    <div class="label label-info">
                        <span>Gate script</span>
                        <${InfoTip} label="Gate script">
                            Optional script in the server's <code>gates/</code> folder that decides whether incoming posts wake the bot.
                        <//>
                    </div>
                    <${GateSelect}
                        gates=${gates}
                        value=${draft.gate}
                        disabled=${saving}
                        label="Webhook gate script"
                        onChange=${set("gate")}
                    />
                </div>`
            }
        <//>
    </fieldset>`;
}

/** Its address and secret, to give to what posts to it, and a new secret. */
function Address({ hook, base, fresh, onRotate }) {
    return html`<${Section} label="Address">
        ${
            fresh &&
            html`<div class="mono small hook-address">${addressOf(base, hook)}</div>
                ${hook.signed && html`<div class="mono small hook-address">Secret: ${hook.secret}</div>`}`
        }
        <span class="muted small">
            ${hook.signed ? "GitHub, signed" : "Secret in the address"}${hook.anyone ? " · from anyone" : ""}
        </span>
        <div class="hook-actions">
            <button
                class="button small"
                type="button"
                onClick=${() => copy(addressOf(base, hook), hook.signed ? "Address copied: GitHub's Payload URL." : "Address copied. Keep it secret: anyone with it can message Pi.")}
            >
                Copy address
            </button>
            ${
                hook.signed &&
                html`<button
                    class="button small"
                    type="button"
                    onClick=${() => copy(hook.secret, "Secret copied: GitHub's Secret.")}
                >
                    Copy secret
                </button>`
            }
            <button class="button small" type="button" onClick=${onRotate}>New secret</button>
        </div>
    <//>`;
}

function Posts({ hook, isOwner }) {
    const used =
        hook.count === 0
            ? "No posts yet."
            : `${hook.count} post${hook.count === 1 ? "" : "s"}, last ${formatWhen(hook.lastAt)}`;

    return html`<${Section} label="Posts">
        <span class="muted small">${used}</span>
        ${isOwner && html`<${GateOutcomeList} entries=${hook.gateLog} />`}
    <//>`;
}

function useHookGates({ id, hook, me, draft, isOwner }) {
    const [{ gates }, refresh, error] = useScheduleData(actions.gates, "gate scripts");
    const required =
        isOwner && (id === null ? !draft.github : hook && !hook.signed && hook.by === me?.id);

    useEffect(() => {
        if (required) {
            void refresh();
        }
    }, [id, required]);

    return {
        gates,
        problem: required && error,
        canGate: required && !!gates,
        blocked: required && !gates,
    };
}

/** `id` null: a new webhook. */
export function HookPage({ id, fresh: freshFromTool }) {
    const box = useRef(null);
    const { me, sessions, view } = store.state;
    const isOwner = isUnscopedOwner(me);
    const here = view.conversation?.kind === "session" ? view.conversation : null;
    const hereSession = here ? (sessions.find((each) => each.id === here.id) ?? here) : null;
    const bots = hookBots(sessions);
    const [list, setList] = useState(null);
    const [saved, setSaved] = useState(null);
    const [draft, setDraft] = useState(() =>
        id === null ? newDraftOf(sessions, bots, hereSession) : null,
    );
    const [fresh, setFresh] = useState(freshFromTool === true);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState("");
    const narrow = useNarrow(box, list !== null);
    const [tab, setTab] = useState("settings");
    const savingNow = useRef(false);
    const hook = id === null ? null : list?.hooks.find((each) => each.id === id);

    const close = () => {
        closeTool();

        if (narrow) {
            store.set({ drawer: true });
        }
    };

    const { requestClose, prompt, dirty } = useAutomationClose(close, draft, saving, {
        open: !hook?.program,
        saved,
        label: "this webhook",
    });
    const { gates, problem, canGate, blocked } = useHookGates({ id, hook, me, draft, isOwner });

    const load = async (keepDraft = false) => {
        const next = await api("hooks");
        const found = id === null ? null : next.hooks.find((each) => each.id === id);

        setList(next);

        if (found) {
            const loaded = draftOf(found, store.state.sessions, bots);

            setSaved(loaded);
            setDraft((current) => (keepDraft && current ? current : loaded));
        }
    };

    useEffect(() => {
        attempt(() => load());
    }, [id]);

    if (list === null || (id !== null && hook && !draft)) {
        return html`<${AutomationEmpty} box=${box} part="hook-page" text="Loading…" />`;
    }

    if (id !== null && !hook) {
        return html`<${AutomationEmpty}
            box=${box}
            part="hook-page"
            title="Webhook"
            text="This webhook is gone."
            onClose=${close}
        />`;
    }

    const isNew = id === null;
    const set = (field) => (value) => setDraft((current) => ({ ...current, [field]: value }));
    const chat = chatChoice(sessions, draft, saved, hook, hereSession);
    const bot = draft.target.startsWith("chat:")
        ? botOfSession(sessions, chat.id)
        : bots.find((each) => each.id === draft.target);
    const ready = draft.name.trim() !== "" && draft.target !== "" && dirty && !blocked;

    const make = async () => {
        const made = await api("hooks", {
            target: wireTarget(bots, draft.target),
            name: draft.name.trim(),
            instructions: draft.instructions.trim(),
            signed: draft.github,
            anyone: draft.github && draft.anyone,
            ...(!draft.github && isOwner && draft.gate !== "" ? { gate: draft.gate } : {}),
        });

        notifyRoutinesChanged();
        openHookPage(made.id, { fresh: true });
    };

    const edit = async () => {
        const body = {};

        if (draft.name.trim() !== saved.name.trim()) {
            body.name = draft.name.trim();
        }

        if (draft.instructions.trim() !== saved.instructions.trim()) {
            body.instructions = draft.instructions.trim();
        }

        // Only a new pick moves it: a name or instructions edit never retargets.
        if (draft.target !== saved.target) {
            body.target = wireTarget(bots, draft.target);
        }

        if (Object.keys(body).length > 0) {
            await actions.editHook(hook.id, body);
        }

        if (draft.gate !== saved.gate) {
            await actions.setHookGate(hook.id, draft.gate === "" ? null : draft.gate);
        }

        notifyRoutinesChanged();
        await load(false);
    };

    // One webhook per tap: a second tap while the first is on its way would make another, with its own secret.
    const save = async (event) => {
        event?.preventDefault();

        if (savingNow.current || !ready) {
            return;
        }

        savingNow.current = true;
        setSaving(true);
        setError("");

        try {
            await (isNew ? make() : edit());

            return !isNew;
        } catch (err) {
            setError(err?.message ?? "Could not save.");
        } finally {
            savingNow.current = false;
            setSaving(false);
        }
    };

    const remove = () =>
        attempt(async () => {
            if (
                !confirm(
                    `Remove the webhook “${hook.name}”? Posts to its address stop reaching Pi.`,
                )
            ) {
                return;
            }

            await api(`hooks/${encodeURIComponent(hook.id)}/remove`, {});
            notifyRoutinesChanged();
            close();
        });

    const rotate = () =>
        attempt(async () => {
            const where = hook.signed
                ? "Paste the new one into GitHub's Secret for it."
                : "Give the new address to whatever posts to it.";

            if (
                !confirm(
                    `A new secret for “${hook.name}”: posts with the old one stop getting in. ${where}`,
                )
            ) {
                return;
            }

            await api(`hooks/${encodeURIComponent(hook.id)}/rotate`, {});
            setFresh(true);
            await load(true);
        });

    const address =
        !isNew &&
        html`<${Address} hook=${hook} base=${list.base} fresh=${fresh} onRotate=${rotate} />`;

    if (hook?.program) {
        return html`<${RoutinePage} home=${hook.target} scheduleId=${hook.program} address=${address} />`;
    }

    const head = html`<${AutomationHead}
        bot=${bot}
        title=${isNew ? draft.name.trim() || "New webhook" : hook.name}
        line=${html`${
            isNew
                ? html`<span>${bot?.name ?? chat?.title ?? ""}</span>`
                : html`<a
                      class="routine-page-moved"
                      href=${`/s/${hook.target}`}
                      onClick=${(event) => {
                          if (
                              !event.metaKey &&
                              !event.ctrlKey &&
                              !event.shiftKey &&
                              !event.altKey
                          ) {
                              event.preventDefault();
                              navigate(hook.target);
                          }
                      }}
                      >${hook.targetTitle}</a
                  >`
        }
            ${
                !isNew &&
                html`<span class="routine-page-sep" aria-hidden="true">·</span>
                    <span>${hook.signed ? "GitHub" : "generic"}</span>`
            }`}
        narrow=${narrow}
        onClose=${requestClose}
    />`;
    const settings = html`<form class="routine-page-form hook-form" onSubmit=${save}>
        <div class="routine-page-scroll">
            <${Fields}
                draft=${draft}
                set=${set}
                bots=${bots}
                chat=${chat}
                isOwner=${isOwner}
                gates=${gates}
                saving=${saving}
                isNew=${isNew}
                canGate=${canGate}
            />
            ${problem}
            ${
                !isNew &&
                html`<div class="routine-page-col routine-page-end">
                    <div class="sheet-danger">
                        <button class="button danger" type="button" onClick=${remove}>
                            Remove webhook
                        </button>
                    </div>
                </div>`
            }
        </div>
        <div class="sheet-actions routine-page-foot">
            ${error && html`<span class="error small" role="alert">${error}</span>`}
            <button
                class="button"
                type="button"
                disabled=${saving || (!isNew && !dirty)}
                onClick=${() => (isNew ? requestClose() : (setDraft(saved), setError("")))}
            >
                Cancel
            </button>
            <button class="button primary" type="submit" disabled=${saving || !ready}>
                ${isNew ? (saving ? "Making…" : "Make webhook") : saving ? "Saving…" : "Save"}
            </button>
        </div>
    </form>`;
    const side =
        !isNew &&
        html`${address}
            <${Posts} hook=${hook} isOwner=${isOwner} />
            ${!list.base && html`<p class="muted small">Services post to ${location.origin}.</p>`}`;

    return html`<${AutomationPage}
        box=${box}
        part="hook-page"
        narrow=${narrow}
        head=${head}
        settings=${settings}
        side=${side}
        views=${
            isNew
                ? undefined
                : [
                      ["settings", "Settings", settings],
                      [
                          "activity",
                          "Address and posts",
                          html`<div class="routine-page-scroll"><div class="routine-page-col">${side}</div></div>`,
                      ],
                  ]
        }
        tab=${tab}
        onTab=${setTab}
    />${prompt(save, ready)}`;
}
