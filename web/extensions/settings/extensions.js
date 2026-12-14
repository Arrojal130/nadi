// Extensions: the modules the owner can turn on and off, and Lancet Guard.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { browserModuleState, leaveSafeMode, safeMode } from "../extension-ui.js";
import {
    api,
    attempt,
    closeSheet,
    openSettings,
    openSheet,
    store,
} from "../../sessions/stream/store.js";
import { isUnrestrictedOwner } from "../../onboarding/state.js";
import { html, Icon, Loader, Sheet, shortPath, Switch } from "../../shell/ui.js";
import { ACCESS_WORDS, galleryApi, galleryAvailable } from "./gallery.js";

/** The guide for people who write extensions: its first page, on the docs site, which describes the latest release. */
const GUIDE =
    "https://github.com/Heeervas/nadi/blob/main/docs/extensions/writing/first-extension.md";

/** What Lancet Guard does here, given the module's switch and Pi's own setting. */
function guardNote(module, guard) {
    if (!guard.available) {
        return { warn: true, text: guard.detail };
    }

    if (!guard.enabled) {
        return {
            warn: true,
            text: "Off in Pi's own settings (~/.pi/lancet-guard.json), so it does not run here either.",
        };
    }

    if (!module.enabled) {
        return {
            warn: true,
            text: "Off in Nadi: bash, write, and edit calls run unchecked here. Pi itself still uses it.",
        };
    }

    return {
        warn: false,
        text: "Checks bash, write, and edit calls. Risky ones wait for someone in the session to allow them.",
    };
}

/** Quiet note shown under a module row: Lancet Guard status, or which exclusive engine turning it on replaces. */
function extensionNote(module, data) {
    if (module.file === "guard.ts") {
        const note = guardNote(module, data.guard);

        return { tone: note.warn ? "warn" : "ok", text: note.text };
    }

    if (module.enabled || !module.exclusiveGroup) {
        return null;
    }

    const replaced = data.modules
        .filter(
            (other) =>
                other.file !== module.file &&
                other.enabled &&
                other.exclusiveGroup === module.exclusiveGroup,
        )
        .map((other) => other.title);

    return replaced.length > 0
        ? { tone: "muted", text: `Turning on replaces ${replaced.join(", ")}.` }
        : null;
}

function GuardConfirmDialog({ busy, guardCancel, onCancel, onConfirm }) {
    return html`<div
        class="guard-confirm"
        role="alertdialog"
        aria-label="Turn off Lancet Guard?"
        aria-describedby="guard-confirm-warning"
        onKeyDown=${(event) => {
            if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                event.stopPropagation();
                onCancel();
            }
        }}
    >
        <span id="guard-confirm-warning">bash, write, and edit calls will run without checks in every session here. Pi's own setting stays as it is.</span>
        <div class="sheet-actions">
            <button class="button small" ref=${guardCancel} onClick=${onCancel}>Keep it on</button>
            <button class="button small primary" disabled=${busy} onClick=${onConfirm}>
                Turn off
            </button>
        </div>
    </div>`;
}

function ExtensionModuleExtras({
    module,
    busy,
    confirmGuard,
    guardCancel,
    setConfirmGuard,
    change,
}) {
    if (!module.enabled) {
        return null;
    }

    if (module.file === "session-tools.ts" && isUnrestrictedOwner()) {
        return html`<div class="setting wrap">
            <div class="grow small">Compact the main bot's context</div>
            <button class="button small" type="button" onClick=${() => openSettings("limits")}>
                Open Limits
            </button>
        </div>`;
    }

    if (module.file !== "guard.ts") {
        return null;
    }

    return (
        confirmGuard &&
        html`<${GuardConfirmDialog}
            busy=${busy !== null}
            guardCancel=${guardCancel}
            onCancel=${() => setConfirmGuard(false)}
            onConfirm=${() => {
                setConfirmGuard(false);
                change(module, "", { enabled: false });
            }}
        />`
    );
}

function extensionFooter(module) {
    const tools = module.extensions.flatMap((extension) => extension.tools);
    const parts = [
        module.source === "drop-in"
            ? `drop-in${module.path ? ` · ${shortPath(module.path, store.state.server?.home)}` : ""}`
            : module.file,
        tools.length > 0 ? `tools: ${tools.join(", ")}` : null,
        module.required ? "required" : null,
    ];

    return parts.filter(Boolean).join(" · ");
}

function ExtensionRow({
    module,
    data,
    owner,
    busy,
    confirmGuard,
    guardCancel,
    fromGallery,
    setConfirmGuard,
    toggle,
    change,
}) {
    const note = extensionNote(module, data);

    return html`<div class=${`extension ${module.enabled ? "" : "off"}`}>
        <div class="extension-main">
            <div class="extension-title">
                ${module.title}
                ${module.error && html` <span class="warn small">· failed to load</span>`}
            </div>
            ${module.summary && html`<div class="muted small">${module.summary}</div>`}
            ${note && html`<div class=${`small ${note.tone}`}>${note.text}</div>`}
            <${ExtensionModuleExtras}
                module=${module}
                busy=${busy}
                confirmGuard=${confirmGuard}
                guardCancel=${guardCancel}
                setConfirmGuard=${setConfirmGuard}
                change=${change}
            />
            ${module.error && html`<div class="error-box small">${module.error}</div>`}
            <${WebPart} module=${module} />
            <${GalleryPart}
                module=${module}
                installed=${fromGallery.get(module.file)}
                busy=${busy !== null}
                turnOff=${() => change(module, "", { enabled: false })}
            />
            <div class="muted small mono">${extensionFooter(module)}</div>
        </div>
        <div class="extension-actions">
            <${Switch}
                on=${module.enabled}
                disabled=${!owner || module.required || busy !== null}
                label=${`${module.title}: ${module.enabled ? "on" : "off"}`}
                onChange=${(event) => toggle(module, event.currentTarget)}
            />
            ${
                owner &&
                module.enabled &&
                html`<button
                    class="link small"
                    disabled=${busy !== null}
                    onClick=${() => change(module, "/reload", {})}
                >
                    Reload
                </button>`
            }
        </div>
    </div>`;
}

/** What a module adds to the app: its routes, commands, and browser module with how it stands in this browser. */
function WebPart({ module }) {
    const web = module.web;

    if (!web || !module.enabled) {
        return null;
    }

    const here = browserModuleState(module.file.replace(/\.ts$/, ""));
    const parts = [
        web.routes.length > 0 && `routes: ${web.routes.join(", ")}`,
        web.commands?.length > 0 && `commands: ${web.commands.join(", ")}`,
        web.client && `browser module for ${ACCESS_WORDS[web.client] ?? web.client}`,
        here?.status === "loading" && "loading here",
        here?.status === "off" && "off in this tab",
    ].filter(Boolean);

    return html`${parts.length > 0 && html`<div class="muted small mono">${parts.join(" · ")}</div>`}
    ${
        here?.status === "failed" &&
        html`<div class="error-box small">
            In this browser: ${here.error}. An edit to it, or reloading the page, tries again.
        </div>`
    }`;
}

/**
 * Safe mode (`?noext=1`): this tab loads no browser parts of extensions, so one that breaks the app can be turned off
 * here. The button loads them again.
 */
function SafeMode() {
    if (!safeMode()) {
        return null;
    }

    return html`<div class="setting wrap safe-mode">
        <div class="grow small">Extensions' browser parts are off in this tab, and so is the theme.</div>
        <button class="button" onClick=${leaveSafeMode}>Turn them back on</button>
    </div>`;
}

/**
 * How a drop-in the gallery installed stands (`installed`: the gallery's word on it), or, for one of the owner's own, a
 * way to share it. Nothing for the rest.
 */
function GalleryPart({ module, installed, busy, turnOff }) {
    if (!galleryAvailable() || module.source !== "drop-in") {
        return null;
    }

    if (!installed) {
        return html`<div class="extension-gallery">
            <button
                class="link small"
                onClick=${() => openSheet({ type: "gallery-share", id: module.file })}
            >
                Share…
            </button>
        </div>`;
    }

    return html`${
        installed.revoked !== null &&
        html`<div class="error-box small">
            The gallery revoked this version: ${installed.revoked}
            ${
                module.enabled &&
                html`<div class="sheet-actions">
                    <button class="button small primary" disabled=${busy} onClick=${turnOff}>
                        Turn it off
                    </button>
                </div>`
            }
        </div>`
    }
    <div class="extension-gallery">
        <span class="pi-tag gallery-plain">from the gallery · ${installed.version}</span>
        ${installed.update && html`<span class="pi-tag behind">update available</span>`}
        <button
            class="link small"
            onClick=${() => openSheet({ type: "gallery-entry", id: installed.name })}
        >
            Details
        </button>
    </div>`;
}

export function ExtensionsSheet() {
    const { me } = store.state;
    const owner = me?.role === "owner";
    const [data, setData] = useState(null);
    const [problem, setProblem] = useState(null);
    const [busy, setBusy] = useState(null);
    const [confirmGuard, setConfirmGuard] = useState(false);
    const guardCancel = useRef(null);
    const guardSwitch = useRef(null);
    // What the gallery installed, by module file: read after the list, and never in the way of it.
    const [fromGallery, setFromGallery] = useState(new Map());
    const load = () =>
        api("extensions").then(
            (result) => {
                setData(result);
                setProblem(null);

                if (
                    galleryAvailable() &&
                    result.modules.some((each) => each.source === "drop-in")
                ) {
                    galleryApi("installed").then(
                        ({ items }) =>
                            setFromGallery(new Map(items.map((each) => [each.file, each]))),
                        () => {},
                    );
                }
            },
            (error) =>
                setProblem(
                    error.status === 404
                        ? "Restart the server (Settings → Restart server) to manage extensions from here."
                        : error.message,
                ),
        );

    useEffect(() => {
        load();
    }, []);
    useLayoutEffect(() => {
        if (confirmGuard) {
            guardCancel.current?.focus();
        } else if (busy === null) {
            // Accepting disables switches until the request ends; restore focus only once it can take it.
            guardSwitch.current?.focus({ preventScroll: true });
            guardSwitch.current = null;
        }
    }, [confirmGuard, busy]);

    const change = (module, path, body) => {
        setBusy(module.file);
        attempt(async () =>
            setData(await api(`extensions/${encodeURIComponent(module.file)}${path}`, body)),
        ).finally(() => {
            setBusy(null);
            load();
        });
    };

    const toggle = (module, button) => {
        if (module.file === "guard.ts" && module.enabled) {
            guardSwitch.current = button;
            guardCancel.current?.focus();
            setConfirmGuard(true);

            return;
        }

        if (
            module.source === "drop-in" &&
            !module.enabled &&
            !confirm(
                `Turn on ${module.title}?\n\nA drop-in extension runs inside the server with your rights, in every session.`,
            )
        ) {
            return;
        }

        setConfirmGuard(false);
        change(module, "", { enabled: !module.enabled });
    };

    return html`<${Sheet} title="Extensions" onClose=${closeSheet} wide=${true}>
        <p class="muted small">
            Extensions give Pi its tools and checks in Nadi, and can add pages and buttons to the app. A change applies to every session right away and stays after restarts.${owner ? "" : " Only the owner can change them."}
        </p>
        <${SafeMode} />
        ${
            owner &&
            html`<div class="sheet-list">
                ${
                    galleryAvailable() &&
                    html`<button class="list-item" onClick=${() => openSheet({ type: "gallery" })}>
                        <span><${Icon} name="search" size=${16} /> Find extensions</span>
                        <span class="muted small">extensions and themes other people made</span>
                    </button>`
                }
                <a class="list-item" href=${GUIDE} target="_blank" rel="noopener noreferrer">
                    <span><${Icon} name="external" size=${16} /> How to write one</span>
                    <span class="muted small">the guide (latest release)</span>
                </a>
            </div>`
        }
        ${problem && html`<div class="error-box">${problem}</div>`}
        ${!data && !problem && html`<${Loader} label="Loading extensions" />`}
        ${
            data &&
            [
                ["Built in", data.modules.filter((module) => module.source !== "drop-in")],
                ["Yours", data.modules.filter((module) => module.source === "drop-in")],
            ]
                .filter(([, modules]) => modules.length > 0)
                .map(
                    ([title, modules]) => html`<div class="group">
                        <div class="group-title">${title}</div>
                        <div class="sheet-list">
                            ${modules.map(
                                (module) => html`<${ExtensionRow}
                                    module=${module}
                                    data=${data}
                                    owner=${owner}
                                    busy=${busy}
                                    confirmGuard=${confirmGuard}
                                    guardCancel=${guardCancel}
                                    fromGallery=${fromGallery}
                                    setConfirmGuard=${setConfirmGuard}
                                    toggle=${toggle}
                                    change=${change}
                                />`,
                            )}
                        </div>
                    </div>`,
                )
        }
        ${
            data?.dropIns &&
            html`<p class="muted small">
                Add your own: put a <span class="mono">.ts</span> extension module in <span class="mono">${shortPath(data.dropIns, store.state.server?.home)}</span>. Drop-ins stay off until the owner turns them on, and run inside the server with the owner's rights.
            </p>`
        }
    <//>`;
}
