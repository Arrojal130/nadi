// Camofox runtime installer and settings, shown in Settings → Extensions and reusable standalone.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { botSessions } from "../../sessions/list/bot-list.js";
import { api, scoped, store } from "../../sessions/stream/store.js";
import { ChipPick, SwitchLine } from "../../shell/controls.js";
import { formatBytes, html, Loader } from "../../shell/ui.js";

const POLL_MS = 1000;
const POLL_RETRY_MS = 2000;
const BYTE_PHASES = new Set(["browser", "ublock", "sqlite"]);

export const CAMOFOX_PHASE_LABELS = {
    preparing: "Preparing…",
    browser: "Downloading browser…",
    ublock: "Downloading uBlock Origin…",
    packages: "Installing packages…",
    sqlite: "Downloading SQLite…",
    activating: "Activating…",
    cancelling: "Cancelling…",
};

let confirmIds = 0;

export function formatCamofoxSize(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) {
        return null;
    }

    if (bytes >= 1024 * 1024 * 1024) {
        return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
    }

    return formatBytes(bytes);
}

/** Progress metrics derived directly from `/api/camofox` phase and byte counts. */
export function camofoxProgress(status) {
    const phaseLabel = CAMOFOX_PHASE_LABELS[status?.phase] ?? "Installing…";
    const hasBytes =
        BYTE_PHASES.has(status?.phase) &&
        typeof status?.downloadBytes === "number" &&
        status.downloadBytes > 0 &&
        typeof status?.downloadedBytes === "number";
    const ratio = hasBytes
        ? Math.max(0, Math.min(1, status.downloadedBytes / status.downloadBytes))
        : 0;
    const percent = Math.round(ratio * 100);
    const bytesText = hasBytes
        ? `${formatCamofoxSize(status.downloadedBytes)} / ${formatCamofoxSize(status.downloadBytes)}`
        : null;

    return { phaseLabel, hasBytes, ratio, percent, bytesText };
}

/** Active bots in sidebar order, plus any retired or missing IDs saved in `isolateBots`. */
function listedBots(isolateBots) {
    const active = new Map();

    for (const session of botSessions(store.state.sessions)) {
        if (!active.has(session.bot.id)) {
            active.set(session.bot.id, { id: session.bot.id, name: session.bot.name });
        }
    }

    const retiredById = new Map(
        store.state.sessions
            .filter((session) => session.bot !== undefined && session.botRetired)
            .map((session) => [session.bot.id, session.bot]),
    );
    const items = [...active.values()];

    for (const id of isolateBots) {
        if (active.has(id)) {
            continue;
        }

        const retired = retiredById.get(id);

        items.push({
            id,
            name: retired?.name ?? id,
            tone: "warn",
            note: retired ? "retired" : "missing",
        });
    }

    return items;
}

function RemoveConfirm({ id, busy, cancelRef, onCancel, onConfirm }) {
    return html`<div
        class="guard-confirm"
        role="alertdialog"
        aria-label="Remove Host Camofox?"
        aria-describedby=${id}
        onKeyDown=${(event) => {
            if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                event.stopPropagation();
                onCancel();
            }
        }}
    >
        <span id=${id}>Removes the Host runtime and turns off Camofox for bots. Saved logins and the Computer Desktop launcher are kept.</span>
        <div class="sheet-actions">
            <button
                type="button"
                class="button small"
                ref=${cancelRef}
                disabled=${busy}
                onClick=${onCancel}
            >
                Cancel
            </button>
            <button
                type="button"
                class="button small danger"
                disabled=${busy}
                onClick=${onConfirm}
            >
                ${busy ? "Removing…" : "Remove"}
            </button>
        </div>
    </div>`;
}

function InstallingState({ status, busy, onCancel }) {
    const { phaseLabel, hasBytes, ratio, percent, bytesText } = camofoxProgress(status);
    const cancelling = status.phase === "cancelling" || busy === "cancel";

    return html`<div class="setting wrap">
            <div class="grow small">
                <span>${phaseLabel}</span>
                ${bytesText && html` <span class="muted mono">${bytesText}</span>`}
            </div>
            ${
                status.managed !== false &&
                html`<button
                    type="button"
                    class="button small"
                    disabled=${cancelling || busy !== null}
                    onClick=${onCancel}
                >
                    ${cancelling ? "Cancelling…" : "Cancel"}
                </button>`
            }
        </div>
        <div
            class=${`meter camofox-progress ${hasBytes ? "" : "indeterminate"}`}
            role="progressbar"
            aria-label=${phaseLabel}
            aria-valuemin=${hasBytes ? 0 : undefined}
            aria-valuemax=${hasBytes ? 100 : undefined}
            aria-valuenow=${hasBytes ? percent : undefined}
        >
            <span style=${hasBytes ? `transform:scaleX(${ratio})` : undefined}></span>
        </div>`;
}

function InstalledSettings({ settings, error, onUpdate, setup = false }) {
    const bots = setup ? [] : listedBots(settings.isolateBots);

    const toggleBot = (id, picked) => {
        onUpdate((prev) => ({
            ...prev,
            isolateBots: picked
                ? [...new Set([...prev.isolateBots, id])]
                : prev.isolateBots.filter((each) => each !== id),
        }));
    };

    return html`<${SwitchLine}
            label=${setup ? "uBlock in Camofox" : "uBlock Origin"}
            on=${!settings.disableDefaultAddons}
            onChange=${(on) => onUpdate((prev) => ({ ...prev, disableDefaultAddons: !on }))}
        />
        ${
            bots.length > 0 &&
            html`<div class="camofox-logins">
                <div class="settings-row-title">Logins</div>
                <div class="muted small">
                    Bots share the same sign-ins. Select the ones that keep their own.
                </div>
                <div class="chips" role="group" aria-label="Bots with their own logins">
                    ${bots.map((bot) => {
                        const on = settings.isolateBots.includes(bot.id);

                        return html`<${ChipPick}
                            key=${bot.id}
                            dataKey=${bot.id}
                            label=${bot.name}
                            on=${on}
                            tone=${bot.tone}
                            onToggle=${(picked) => toggleBot(bot.id, picked)}
                            >${bot.note && html`<span class="chip-note">${bot.note}</span>`}<//
                        >`;
                    })}
                </div>
            </div>`
        }
        ${error && html`<div class="error-box small" role="alert">${error}</div>`}`;
}

/** Camofox install status, progress, and settings block (owner only). */
export function CamofoxSettings({
    owner,
    onExtensionChange,
    onStatus,
    onInstallStart,
    setup = false,
} = {}) {
    const allowed = (owner ?? store.state.me?.role === "owner") && !scoped();
    const [status, setStatus] = useState(null);
    const [error, setError] = useState(null);
    const [busy, setBusy] = useState(null);
    const [retryKey, setRetryKey] = useState(0);
    const [confirmRemove, setConfirmRemove] = useState(false);
    const [settings, setSettings] = useState(null);
    const [settingsError, setSettingsError] = useState(null);
    const [confirmId] = useState(() => `camofox-remove-${++confirmIds}`);

    const rootRef = useRef(null);
    const mountedRef = useRef(true);
    const startedHereRef = useRef(false);
    const removeButtonRef = useRef(null);
    const removeCancelRef = useRef(null);
    const wasConfirmingRef = useRef(false);
    const committedRef = useRef(null);
    const draftRef = useRef(null);
    const saveSeqRef = useRef(0);
    const saveChainRef = useRef(Promise.resolve());
    const callbacksRef = useRef({ onExtensionChange, onStatus, onInstallStart });

    callbacksRef.current = { onExtensionChange, onStatus, onInstallStart };

    useEffect(() => {
        mountedRef.current = true;

        return () => {
            mountedRef.current = false;
        };
    }, []);

    const enableAfterInstall = async () => {
        try {
            await api("extensions/camofox.ts", { enabled: true });

            if (mountedRef.current) {
                setStatus((prev) => {
                    const updated = prev ? { ...prev, enabled: true } : prev;

                    if (updated) {
                        callbacksRef.current.onStatus?.(updated);
                    }

                    return updated;
                });
                callbacksRef.current.onExtensionChange?.();
            }
        } catch (caught) {
            if (mountedRef.current) {
                setError(caught?.message ?? String(caught));
            }
        }
    };

    const applyStatus = (next) => {
        if (!mountedRef.current) {
            return;
        }

        setStatus(next);
        callbacksRef.current.onStatus?.(next);

        if (next.state !== "installed") {
            setConfirmRemove(false);
        }

        if (next.state === "installed" && startedHereRef.current) {
            startedHereRef.current = false;

            if (!next.enabled) {
                void enableAfterInstall();
            } else {
                callbacksRef.current.onExtensionChange?.();
            }
        } else if (next.state !== "installing") {
            startedHereRef.current = false;
        }
    };

    useEffect(() => {
        if (!allowed) {
            return;
        }

        const controller = new AbortController();

        api("camofox", undefined, { signal: controller.signal }).then(
            (next) => {
                if (!controller.signal.aborted) {
                    setError(null);
                    applyStatus(next);
                }
            },
            (caught) => {
                if (!controller.signal.aborted && caught?.name !== "AbortError") {
                    setError(caught?.message ?? String(caught));
                }
            },
        );

        return () => controller.abort();
    }, [allowed, retryKey]);

    const installing = status?.state === "installing";

    useEffect(() => {
        if (!allowed || !installing) {
            return;
        }

        let stopped = false;
        let inView = true;
        let timer = 0;
        let controller = null;

        const pause = () => {
            clearTimeout(timer);
            timer = 0;
            controller?.abort();
            controller = null;
        };

        const schedule = (delay) => {
            clearTimeout(timer);
            timer = 0;

            if (!stopped && inView && !document.hidden) {
                timer = setTimeout(tick, delay);
            }
        };

        const tick = async () => {
            timer = 0;

            if (stopped || !inView || document.hidden) {
                return;
            }

            const current = new AbortController();

            controller = current;

            try {
                const next = await api("camofox", undefined, { signal: current.signal });

                if (stopped) {
                    return;
                }

                setError(null);
                applyStatus(next);

                if (next.state === "installing") {
                    schedule(POLL_MS);
                }
            } catch (caught) {
                if (stopped || caught?.name === "AbortError") {
                    return;
                }

                setError(caught?.message ?? String(caught));
                schedule(POLL_RETRY_MS);
            } finally {
                if (controller === current) {
                    controller = null;
                }
            }
        };

        const onVisibility = () => {
            if (document.hidden) {
                pause();
            } else if (inView && !controller && !timer) {
                schedule(0);
            }
        };

        let observer = null;

        if (typeof IntersectionObserver === "function" && rootRef.current) {
            observer = new IntersectionObserver((entries) => {
                const visible = entries.some((entry) => entry.isIntersecting);

                if (visible === inView) {
                    return;
                }

                inView = visible;

                if (!inView) {
                    pause();
                } else if (!document.hidden && !controller && !timer) {
                    schedule(0);
                }
            });
            observer.observe(rootRef.current);
        }

        document.addEventListener("visibilitychange", onVisibility);
        schedule(POLL_MS);

        return () => {
            stopped = true;
            pause();
            observer?.disconnect();
            document.removeEventListener("visibilitychange", onVisibility);
        };
    }, [allowed, installing]);

    const loadSettings = status !== null && (!setup || status.state !== "unavailable");

    useEffect(() => {
        if (!allowed || !loadSettings) {
            committedRef.current = null;
            draftRef.current = null;
            setSettings(null);
            setSettingsError(null);

            return;
        }

        const controller = new AbortController();

        api("camofox/settings", undefined, { signal: controller.signal }).then(
            (loaded) => {
                if (!controller.signal.aborted) {
                    committedRef.current = loaded;
                    draftRef.current = loaded;
                    setSettings(loaded);
                    setSettingsError(null);
                }
            },
            (caught) => {
                if (!controller.signal.aborted && caught?.name !== "AbortError") {
                    setSettingsError(caught?.message ?? String(caught));
                }
            },
        );

        return () => controller.abort();
    }, [allowed, loadSettings]);

    useLayoutEffect(() => {
        if (confirmRemove) {
            wasConfirmingRef.current = true;
            removeCancelRef.current?.focus();
        } else if (wasConfirmingRef.current) {
            wasConfirmingRef.current = false;
            removeButtonRef.current?.focus({ preventScroll: true });
        }
    }, [confirmRemove]);

    if (!allowed) {
        return null;
    }

    const startInstall = async () => {
        if (busy !== null) {
            return;
        }

        setBusy("install");
        setError(null);
        startedHereRef.current = true;
        callbacksRef.current.onInstallStart?.();

        try {
            const next = await api("camofox/install", {});

            applyStatus(next);
        } catch (caught) {
            startedHereRef.current = false;

            if (mountedRef.current) {
                setError(caught?.message ?? String(caught));
            }
        } finally {
            if (mountedRef.current) {
                setBusy(null);
            }
        }
    };

    const enableRuntime = async () => {
        if (busy !== null) {
            return;
        }

        setBusy("enable");
        setError(null);

        try {
            await enableAfterInstall();
        } finally {
            if (mountedRef.current) {
                setBusy(null);
            }
        }
    };

    const cancelInstall = async () => {
        if (busy !== null) {
            return;
        }

        setBusy("cancel");
        setError(null);
        startedHereRef.current = false;

        try {
            applyStatus(await api("camofox/cancel", {}));
        } catch (caught) {
            if (mountedRef.current) {
                setError(caught?.message ?? String(caught));
            }
        } finally {
            if (mountedRef.current) {
                setBusy(null);
            }
        }
    };

    const removeRuntime = async () => {
        if (busy !== null) {
            return;
        }

        setBusy("remove");
        setError(null);

        try {
            const next = await api("camofox", undefined, { method: "DELETE" });

            setConfirmRemove(false);
            applyStatus(next);
            callbacksRef.current.onExtensionChange?.();
        } catch (caught) {
            if (mountedRef.current) {
                setConfirmRemove(false);
                setError(caught?.message ?? String(caught));
            }
        } finally {
            if (mountedRef.current) {
                setBusy(null);
            }
        }
    };

    const updateSettings = (update) => {
        const base = draftRef.current;

        if (!base) {
            return;
        }

        const next = update(base);
        const payload = {
            disableDefaultAddons: Boolean(next.disableDefaultAddons),
            isolateBots: [...new Set(next.isolateBots)],
        };

        draftRef.current = payload;
        setSettings(payload);
        setSettingsError(null);
        const seq = ++saveSeqRef.current;

        saveChainRef.current = saveChainRef.current.then(async () => {
            if (seq !== saveSeqRef.current) {
                return;
            }

            try {
                const saved = await api("camofox/settings", payload, { method: "PUT" });

                committedRef.current = saved;

                if (mountedRef.current && seq === saveSeqRef.current) {
                    draftRef.current = saved;
                    setSettings(saved);
                }
            } catch (caught) {
                if (mountedRef.current && seq === saveSeqRef.current) {
                    draftRef.current = committedRef.current;
                    setSettings(committedRef.current);
                    setSettingsError(caught?.message ?? String(caught));
                }
            }
        });
    };

    if (status === null) {
        return html`<div class="camofox" ref=${rootRef}>
            ${
                error
                    ? html`<div class="error-box small" role="alert">
                          <div class="setting wrap">
                              <span class="grow">${error}</span>
                              <button
                                  type="button"
                                  class="button small"
                                  onClick=${() => {
                                      setError(null);
                                      setRetryKey((n) => n + 1);
                                  }}
                              >
                                  Retry
                              </button>
                          </div>
                      </div>`
                    : html`<${Loader} label="Loading Camofox" />`
            }
        </div>`;
    }

    const managed = status.managed !== false;
    const estimatedDownload = formatCamofoxSize(status.estimatedDownloadBytes);
    const estimatedDisk = formatCamofoxSize(status.estimatedDiskBytes);
    const diskSize = formatCamofoxSize(status.diskBytes);
    const actionBtn = setup ? "button small" : "button small primary";

    const settingsBlock = settings
        ? html`<${InstalledSettings}
              settings=${settings}
              error=${settingsError}
              onUpdate=${updateSettings}
              setup=${setup}
          />`
        : settingsError
          ? html`<div class="error-box small" role="alert">${settingsError}</div>`
          : loadSettings
            ? html`<${Loader} label="Loading settings" />`
            : null;

    return html`<div class="camofox" ref=${rootRef}>
        ${!setup && html`<p class="muted small">Install the Host runtime for Host bots. The Computer uses its own bundled Camofox on new images.</p>${settingsBlock}`}
        ${
            status.state === "not-installed" &&
            (managed
                ? html`<div class="setting wrap">
                      ${
                          (estimatedDownload || estimatedDisk) &&
                          html`<span class="grow muted small">
                              ${
                                  estimatedDownload &&
                                  html`<span class="mono">${estimatedDownload}</span> download`
                              }${estimatedDownload && estimatedDisk && " · "}${
                                  estimatedDisk &&
                                  html`<span class="mono">${estimatedDisk}</span> on disk`
                              }
                          </span>`
                      }
                      <button
                          type="button"
                          class=${actionBtn}
                          disabled=${busy !== null}
                          onClick=${startInstall}
                      >
                          ${busy === "install" ? "Starting…" : "Install"}
                      </button>
                  </div>`
                : html`<div class="muted small">Not installed · external</div>`)
        }
        ${
            status.state === "installing" &&
            html`<${InstallingState} status=${status} busy=${busy} onCancel=${cancelInstall} />
            ${setup && html`<div class="muted small">Runs while you go on.</div>`}`
        }
        ${
            status.state === "installed" &&
            html`${
                setup
                    ? html`<div class="setting wrap">
                          <span class=${`grow small ${status.enabled ? "ok" : "warn"}`}>
                              ${
                                  status.enabled
                                      ? diskSize
                                          ? html`Installed · enabled · <span class="mono">${diskSize}</span>`
                                          : "Installed · enabled"
                                      : "Installed · not enabled"
                              }
                          </span>
                          ${
                              !status.enabled &&
                              html`<button
                                  type="button"
                                  class="button small"
                                  disabled=${busy !== null}
                                  onClick=${enableRuntime}
                              >
                                  ${busy === "enable" ? "Enabling…" : "Enable"}
                              </button>`
                          }
                      </div>`
                    : html`<div class="setting wrap">
                          ${
                              managed
                                  ? html`<span class="grow muted small">
                                            ${
                                                diskSize
                                                    ? html`<span class="mono">${diskSize}</span> on disk`
                                                    : "Installed"
                                            }
                                        </span>
                                        <button
                                            type="button"
                                            class="button small danger"
                                            ref=${removeButtonRef}
                                            disabled=${busy !== null}
                                            onClick=${() => {
                                                setError(null);
                                                setConfirmRemove(true);
                                            }}
                                        >
                                            Remove
                                        </button>`
                                  : html`<span class="grow muted small">
                                        ${
                                            diskSize
                                                ? html`Installed · external · <span class="mono">${diskSize}</span>`
                                                : "Installed · external"
                                        }
                                    </span>`
                          }
                      </div>
                      ${
                          confirmRemove &&
                          managed &&
                          html`<${RemoveConfirm}
                              id=${confirmId}
                              busy=${busy === "remove"}
                              cancelRef=${removeCancelRef}
                              onCancel=${() => setConfirmRemove(false)}
                              onConfirm=${removeRuntime}
                          />`
                      }`
            }
            ${
                status.reason &&
                html`<div class="error-box small" role="alert">${status.reason}</div>`
            }`
        }
        ${
            status.state === "broken" &&
            html`${
                managed
                    ? html`<div class="setting wrap">
                          <span class="grow warn small">Broken</span>
                          <button
                              type="button"
                              class=${actionBtn}
                              disabled=${busy !== null}
                              onClick=${startInstall}
                          >
                              ${busy === "install" ? "Starting…" : "Repair"}
                          </button>
                      </div>`
                    : html`<div class="warn small">Broken · external</div>`
            }
            <div class="error-box small" role="alert">
                ${status.reason || "Runtime is damaged."}
            </div>`
        }
        ${
            status.state === "unavailable" &&
            html`<div class="muted small">${status.reason || "Unavailable"}</div>`
        }
        ${setup && status.state !== "unavailable" && settingsBlock}
        ${error && html`<div class="error-box small" role="alert">${error}</div>`}
    </div>`;
}
