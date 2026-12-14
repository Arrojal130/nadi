// Settings pages that are plain settings outside Models, each one form on the page draft (`useSettingsDraft`) with
// one Save bar: Chats & sidebar, Bots & permissions and Experimental. Also the Default model page's prompt-cache
// row and the Memory page's engine choice.
import { useEffect, useState } from "preact/hooks";
import { BOT_RECENT_COUNTS, prefs, savePrefs } from "../../appearance/theme.js";
import { sheetBody } from "../../extensions/sheets.js";
import { api, store } from "../../sessions/stream/store.js";
import { SwitchLine } from "../controls.js";
import { html, Loader } from "../ui.js";
import { SaveBar, useSettingsDraft } from "./settings-form.js";
import { SegmentedRow, SwitchRow } from "./settings-rows.js";

// Key hints are for people with a keyboard: a touch screen has none.
const touch = matchMedia("(pointer: coarse)").matches;

/** Chats & sidebar: how chats and the sidebar behave for the person using them. */
export function ChatsSidebarPage() {
    const owner = store.state.me?.role === "owner";
    const now = prefs();
    const form = useSettingsDraft(
        {
            omOpensDraft: now.omOpensDraft === true,
            botRecentCount: now.botRecentCount,
            botDelegations: now.botDelegations === true,
            peeks: now.peeks === true,
            showThinking: now.showThinking === true,
            speed: now.speed === true,
            inlineFiles: now.inlineFiles === true,
        },
        { send: savePrefs },
    );

    return html`<div class="settings-rows">
        <h3 class="label">Sidebar</h3>
        ${
            owner &&
            html`<${SegmentedRow}
                    form=${form}
                    field="omOpensDraft"
                    title="When I open Om"
                    about="Go straight to the chat, or to a new-chat screen first."
                    choices=${[
                        [false, "Chat"],
                        [true, "New chat"],
                    ]}
                />
                <${SegmentedRow}
                    form=${form}
                    field="botRecentCount"
                    title="Recent chats per bot"
                    about="Older chats also show while they’re running."
                    choices=${BOT_RECENT_COUNTS.map((count) => [count, String(count)])}
                />
                <${SwitchRow}
                    form=${form}
                    field="botDelegations"
                    title="Include delegated chats"
                    about="Show the chats bots started for each other in the bot lists."
                />`
        }
        <${SwitchRow}
            form=${form}
            field="peeks"
            title="Show other active sessions"
            about=${`Live tiles for other sessions beside the open one${touch ? "" : " (Alt+P)"}. This device only.`}
        />
        <h3 class="label">Conversation</h3>
        <${SwitchRow}
            form=${form}
            field="showThinking"
            title="Show reasoning"
            about=${`Show the model’s reasoning above replies${touch ? "" : " (Alt+T)"}.`}
        />
        <${SwitchRow}
            form=${form}
            field="speed"
            title="Reply speed"
            about="Show tokens per second and latency below the message box."
        />
        <${SwitchRow}
            form=${form}
            field="inlineFiles"
            title="Mentioned files"
            about="Send the files you mention with the message, instead of letting the bot read them."
        />
        <${SaveBar} form=${form} />
    </div>`;
}

const BOT_CREATE_NOTES = {
    off: "Read-only MCPs create directly; write MCPs or elevated permissions show an inline approval card.",
    standard:
        "Auto-approves bot_create with tools and read/write MCPs; privileged capabilities still ask.",
    full: "Auto-approves bot_create including write MCPs, full templates, and privileged system capabilities. Antigravity and Background still ask.",
};
const BOT_CREATE_MODES = [
    ["off", "Off"],
    ["standard", "Tools + MCP"],
    ["full", "Full"],
];
const PROMPT_CACHE_ABOUT =
    "New chats of the same bot start cheaper. Changes the order of the bot's prompt.";

/**
 * The experimental settings as the server has them (`GET /api/settings/experimental`), with the draft of the page that
 * shows them. `extra` is what the page also keeps in its draft that the server's hello already carries.
 */
function useExperimental(extra = {}, toPatch) {
    const [loaded, setLoaded] = useState(null);
    const [loadError, setLoadError] = useState(null);
    const [retry, setRetry] = useState(0);
    const form = useSettingsDraft(loaded === null ? {} : { ...loaded, ...extra }, {
        toPatch,
        onSaved: (reply, patch) => setLoaded({ ...loaded, ...patch }),
    });

    useEffect(() => {
        const controller = new AbortController();

        setLoadError(null);
        api("settings/experimental", undefined, { signal: controller.signal }).then(
            (data) => {
                setLoaded({
                    sharedPromptCache: Boolean(data.sharedPromptCache),
                    autoApproveBotCreate: data.autoApproveBotCreate ?? "standard",
                });
            },
            (caught) => {
                if (!controller.signal.aborted) {
                    setLoadError(caught.message);
                }
            },
        );

        return () => controller.abort();
    }, [retry]);

    return { form, loaded, loadError, retry: () => setRetry(retry + 1) };
}

/** What stands in for a page while its settings load, or when they could not be. */
function loading(state, label) {
    if (state.loadError) {
        return html`<div class="error" role="alert">${state.loadError}</div>
            <button class="button" type="button" onClick=${state.retry}>Retry</button>`;
    }

    return state.loaded === null ? html`<${Loader} label=${label} />` : null;
}

function PromptCacheRow({ form }) {
    return html`<${SwitchRow}
        form=${form}
        field="sharedPromptCache"
        title="Reuse prompt cache across chats"
        about=${PROMPT_CACHE_ABOUT}
    />`;
}

function BotCreateRow({ form }) {
    return html`<${SegmentedRow}
        form=${form}
        field="autoApproveBotCreate"
        title="Auto-approve bot creation"
        about=${BOT_CREATE_NOTES[form.value("autoApproveBotCreate")]}
        choices=${BOT_CREATE_MODES}
    />`;
}

/** Experimental: the settings still being tried, repeating the ones that also live on their own page. */
export function ExperimentalPage() {
    const state = useExperimental();

    return (
        loading(state, "Loading experimental settings") ??
        html`<div class="settings-rows">
            <${PromptCacheRow} form=${state.form} />
            <${BotCreateRow} form=${state.form} />
            <${SaveBar} form=${state.form} />
        </div>`
    );
}

/** Bots & permissions: what bots may do on their own, and who may approve a risky call. */
export function BotsPermissionsPage() {
    const rule = store.state.server?.approvalRule === "others" ? "others" : "anyone";
    const state = useExperimental({ approvalRule: rule });

    return (
        loading(state, "Loading permissions") ??
        html`<div class="settings-rows">
            <${BotCreateRow} form=${state.form} />
            <div class="settings-row">
                <div data-setting="approvalRule">
                    <${SwitchLine}
                        label="Guests need another person's approval"
                        on=${state.form.value("approvalRule") === "others"}
                        onChange=${(next) => state.form.set("approvalRule", next ? "others" : "anyone")}
                    />
                </div>
                <div class="settings-row-description">
                    When Lancet Guard asks before a risky call, a guest cannot allow one their own message led to.
                    You always can.
                </div>
            </div>
            <${SaveBar} form=${state.form} />
        </div>`
    );
}

/** Default model: the model picker as it is, then the one setting about its prompt, which saves with its own bar. */
export function DefaultModelPage({ sheet }) {
    const state = useExperimental();

    return html`${sheetBody(sheet)}
        ${
            state.loaded !== null &&
            html`<div class="settings-rows">
                <${PromptCacheRow} form=${state.form} />
                <${SaveBar} form=${state.form} />
            </div>`
        }`;
}

const MEMORY_ENGINES = [
    ["off", "Off", undefined],
    ["memory", "Memory", { file: "memory.ts", name: "pocket-memory" }],
    ["samskara", "Samskara", { file: "nadi-samskara.ts", name: "nadi-samskara" }],
];

/** Which memory engine is on, from the extensions the server runs (they swap each other: only one is on). */
const memoryEngineOn = () =>
    MEMORY_ENGINES.find(([, , engine]) =>
        store.state.server?.extensions?.includes(engine?.name),
    )?.[0] ?? "off";

/** One choice for the memory engine; it turns the same two extension switches as Extensions does, at once. */
export function MemoryEngine() {
    const [asked, setAsked] = useState(null);
    const [error, setError] = useState(null);
    const shown = asked ?? memoryEngineOn();

    // The server's own word replaces the one just asked for.
    useEffect(() => setAsked(null), [memoryEngineOn()]);

    if (store.state.me?.role !== "owner") {
        return null;
    }

    const choose = async (choice) => {
        const target = MEMORY_ENGINES.find(([id]) => id === choice)[2];
        const current = MEMORY_ENGINES.find(([id]) => id === memoryEngineOn())[2];

        setAsked(choice);
        setError(null);

        try {
            if (target) {
                await api(`extensions/${encodeURIComponent(target.file)}`, { enabled: true });
            } else if (current) {
                await api(`extensions/${encodeURIComponent(current.file)}`, { enabled: false });
            }
        } catch (caught) {
            setAsked(null);
            setError(caught.message ?? String(caught));
        }
    };

    return html`<div class="settings-rows">
        <div class="settings-row">
            <div class="settings-row-head">
                <span class="settings-row-title">Memory engine</span>
            </div>
            <div class="segmented" role="radiogroup" aria-label="Memory engine">
                ${MEMORY_ENGINES.map(
                    ([id, name]) => html`<button
                        key=${id}
                        type="button"
                        role="radio"
                        class=${shown === id ? "on" : ""}
                        aria-checked=${String(shown === id)}
                        onClick=${() => choose(id)}
                    >
                        ${name}
                    </button>`,
                )}
            </div>
            <div class="settings-row-description">
                Which engine keeps what Pi learns across chats. Turning one on replaces the other.
            </div>
            ${error && html`<div class="error" role="alert">${error}</div>`}
        </div>
    </div>`;
}
