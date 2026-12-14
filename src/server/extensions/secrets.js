// Settings → Secrets (owner only): manage vault secrets, bot grants, workspace env allow-list, and view server env names.
export const nadiApi = 1;

const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const MIN_SECRET_LENGTH = 8;
let nextFormId = 0;
const BLOCKED_ENV_NAMES = new Set([
    "PATH",
    "BASH_ENV",
    "ENV",
    "SHELL",
    "HOME",
    "IFS",
    "PS4",
    "PROMPT_COMMAND",
    "NODE_OPTIONS",
    "RUBYOPT",
]);
const BLOCKED_ENV_PREFIX = /^(LD_|DYLD_|PYTHON|PERL5|GIT_|SSH_)/;

function validateEnvName(name) {
    if (!ENV_NAME_RE.test(name)) {
        return "Use uppercase letters, digits, and _, starting with a letter or _ (max 64).";
    }

    if (BLOCKED_ENV_NAMES.has(name) || BLOCKED_ENV_PREFIX.test(name)) {
        return `${name} is on the security denylist and cannot be injected by bots.`;
    }

    return "";
}

function formatUpdated(iso) {
    if (typeof iso !== "string" || iso === "") {
        return "";
    }

    const parsed = new Date(iso);

    if (Number.isNaN(parsed.getTime())) {
        return iso.slice(0, 10);
    }

    return parsed.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function useVaultData(nadi) {
    const { useCallback, useEffect, useState } = nadi;
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");

    const reload = useCallback(async () => {
        setError("");

        try {
            const next = await nadi.api("list");

            setData(next);
        } catch (caught) {
            setError(caught.message ?? "Could not load secrets.");
        } finally {
            setLoading(false);
        }
    }, [nadi]);

    useEffect(() => {
        void reload();
    }, [reload]);

    return { data, loading, error, reload };
}

function botGrantItems(allBots, entryBots, ticked) {
    const activeBots = allBots.filter((each) => !each.retired);
    const activeIds = new Set(activeBots.map((each) => each.id));
    const botById = new Map(allBots.map((each) => [each.id, each]));
    const staleIds = [...new Set([...(entryBots ?? []), ...ticked])].filter(
        (id) => !activeIds.has(id),
    );

    const items = activeBots.map((bot) => ({
        key: bot.id,
        label: bot.name,
        on: ticked.includes(bot.id),
    }));

    for (const id of staleIds) {
        const known = botById.get(id);

        items.push({
            key: id,
            label: known ? known.name : id,
            on: ticked.includes(id),
            tone: "warn",
            note: known?.retired ? "Retired" : "Unknown",
            skipAll: true,
        });
    }

    return { items, activeIds };
}

function SecretFormSheet({ nadi, entry, bots, returnFocusTo, onSaved, onClose }) {
    const { html, useEffect, useMemo, useRef, useState, ChipSet, SubSheet } = nadi;
    const isEdit = entry !== null;
    const [formId] = useState(() => `sec-form-${++nextFormId}`);
    const nameInputRef = useRef(null);
    const valueInputRef = useRef(null);
    const [name, setName] = useState(entry?.name ?? "");
    // Ephemeral password state only: never saved to drafts/storage, cleared on submit, cancel, and unmount.
    const [value, setValue] = useState("");
    const [note, setNote] = useState(entry?.note ?? "");
    const [ticked, setTicked] = useState(() => (entry ? [...entry.bots] : []));
    const [busy, setBusy] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const [confirmDelete, setConfirmDelete] = useState(false);
    const [nameError, setNameError] = useState("");
    const [problem, setProblem] = useState("");

    useEffect(() => {
        return () => setValue("");
    }, []);

    const closeSafely = () => {
        setValue("");
        onClose();
    };

    const { items: botItems, activeIds } = useMemo(
        () => botGrantItems(bots, entry?.bots, ticked),
        [bots, entry, ticked],
    );
    const hasStaleTick = ticked.some((id) => !activeIds.has(id));
    const trimmedName = name.trim();
    const writeBusy = busy || deleting;
    const valueReady = value.length >= MIN_SECRET_LENGTH || (isEdit && value === "");
    const ready = trimmedName !== "" && ticked.length > 0 && !hasStaleTick && valueReady;

    const NAME_VALIDATION_ERROR =
        "Secret name must use uppercase letters, digits, and _, starting with a letter or _.";

    const handleNameInput = (event) => {
        const input = event.currentTarget;
        const start = input.selectionStart;
        const end = input.selectionEnd;
        const next = input.value.toUpperCase();

        if (input.value !== next) {
            input.value = next;

            if (start !== null && end !== null) {
                input.setSelectionRange(start, end);
            }
        }

        setName(next);
        setProblem("");

        const candidate = next.trim();

        setNameError(candidate !== "" && !ENV_NAME_RE.test(candidate) ? NAME_VALIDATION_ERROR : "");
    };

    const handlePaste = (event) => {
        if (/[\r\n]/.test(event.clipboardData?.getData("text") ?? "")) {
            event.preventDefault();
            setProblem("A secret is one line: this paste has line breaks.");
        }
    };

    const handleSubmit = async (event) => {
        event.preventDefault();

        if (writeBusy || hasStaleTick) {
            return;
        }

        if (!ENV_NAME_RE.test(trimmedName)) {
            setNameError(NAME_VALIDATION_ERROR);
            nameInputRef.current?.focus();

            return;
        }

        if (ticked.length === 0) {
            setProblem("Tick at least one bot that may use it.");

            return;
        }

        if ((!isEdit || value !== "") && value.length < MIN_SECRET_LENGTH) {
            setProblem(`A secret has at least ${MIN_SECRET_LENGTH} characters.`);

            return;
        }

        // Capture and clear the password field synchronously before the request leaves the browser.
        const sentValue = value;

        setValue("");
        setBusy(true);
        setProblem("");

        try {
            const payload = {
                ...(sentValue === "" ? {} : { value: sentValue }),
                bots: ticked,
                note: note.trim(),
            };

            const path = `entry/${encodeURIComponent(trimmedName)}`;

            await nadi.api(path, payload, { method: isEdit ? "PUT" : "POST" });
            nadi.notify("info", isEdit ? `Saved ${trimmedName}.` : `Added ${trimmedName}.`);
            await onSaved();
            onClose();
        } catch (caught) {
            setProblem(
                caught.status === undefined
                    ? "It may have been stored: reload Secrets before pasting it again."
                    : caught.message,
            );
        } finally {
            setBusy(false);
        }
    };

    const handleDelete = async () => {
        if (!isEdit || writeBusy) {
            return;
        }

        setValue("");
        setDeleting(true);
        setProblem("");

        try {
            await nadi.api(`entry/${encodeURIComponent(entry.name)}`, undefined, {
                method: "DELETE",
            });
            nadi.notify("info", `Deleted ${entry.name}.`);
            await onSaved();
            onClose();
        } catch (caught) {
            setProblem(caught.message ?? "Could not delete secret.");
        } finally {
            setDeleting(false);
        }
    };

    const footer = html`<div class="bot-sheet-footer">
        <div class="sheet-actions">
            <button type="button" class="button" disabled=${writeBusy} onClick=${closeSafely}>
                Cancel
            </button>
            <button
                type="submit"
                form=${formId}
                class="button primary"
                disabled=${writeBusy || !ready}
            >
                ${busy ? "Saving…" : "Save"}
            </button>
        </div>
        ${
            isEdit &&
            html`<div class="sheet-danger">
                ${
                    confirmDelete
                        ? html`<div class="sec-confirm-row">
                              <button
                                  type="button"
                                  class="button"
                                  disabled=${writeBusy}
                                  onClick=${() => setConfirmDelete(false)}
                              >
                                  Keep
                              </button>
                              <button
                                  type="button"
                                  class="button danger"
                                  disabled=${writeBusy}
                                  onClick=${handleDelete}
                              >
                                  ${deleting ? "Deleting…" : "Confirm delete"}
                              </button>
                          </div>`
                        : html`<button
                              type="button"
                              class="button danger"
                              disabled=${writeBusy}
                              onClick=${() => setConfirmDelete(true)}
                          >
                              Delete secret
                          </button>`
                }
            </div>`
        }
    </div>`;

    return html`<${SubSheet}
        title=${isEdit ? "Edit secret" : "Add secret"}
        subtitle=${isEdit ? entry.name : undefined}
        sheetClass="sec-subsheet"
        footer=${footer}
        focusRef=${isEdit ? valueInputRef : nameInputRef}
        returnFocusTo=${returnFocusTo}
        onClose=${closeSafely}
    >
        <form id=${formId} class="tg-form" onSubmit=${handleSubmit}>
            <fieldset class="tg-form" disabled=${writeBusy}>
                ${
                    !isEdit &&
                    html`<div class="field">
                        <label class="label" for=${`${formId}-name`}>
                            Secret name (env variable)
                        </label>
                        <input
                            id=${`${formId}-name`}
                            ref=${nameInputRef}
                            class="mono"
                            type="text"
                            autocomplete="off"
                            autocapitalize="characters"
                            spellcheck="false"
                            maxlength="64"
                            placeholder="OPENAI_API_KEY"
                            aria-invalid=${nameError !== "" ? "true" : undefined}
                            aria-describedby=${nameError !== "" ? `${formId}-name-error` : undefined}
                            value=${name}
                            onInput=${handleNameInput}
                        />
                        <span class="muted small">
                            Uppercase letters, digits, and _ (used as an environment variable name).
                        </span>
                        ${
                            nameError &&
                            html`<div id=${`${formId}-name-error`} class="error small" role="alert">
                                ${nameError}
                            </div>`
                        }
                    </div>`
                }
                <div class="field">
                    <label class="label" for=${`${formId}-value`}>
                        ${isEdit ? "Replace value" : "Value"}
                    </label>
                    <input
                        id=${`${formId}-value`}
                        ref=${valueInputRef}
                        type="password"
                        autocomplete="new-password"
                        spellcheck="false"
                        value=${value}
                        onPaste=${handlePaste}
                        onInput=${(event) => {
                            setValue(event.currentTarget.value);
                            setProblem("");
                        }}
                    />
                    <span class="muted small">
                        ${
                            isEdit
                                ? "Leave blank to keep current value. At least 8 characters when replacing."
                                : "At least 8 characters, one line. Never stored in browser drafts or shown again."
                        }
                    </span>
                </div>
                <div class="field">
                    <label class="label" for=${`${formId}-note`}>Note (optional)</label>
                    <input
                        id=${`${formId}-note`}
                        type="text"
                        maxlength="400"
                        placeholder="Where it is used"
                        value=${note}
                        onInput=${(event) => {
                            setNote(event.currentTarget.value);
                            setProblem("");
                        }}
                    />
                </div>
                <${ChipSet}
                    title="Bots that may use it"
                    items=${botItems}
                    onChange=${(keys, on) => {
                        setProblem("");
                        setTicked((prev) =>
                            on
                                ? [...new Set([...prev, ...keys])]
                                : prev.filter((id) => !keys.includes(id)),
                        );
                    }}
                />
                ${
                    hasStaleTick &&
                    html`<div class="warn small sec-hint">
                        Untick retired or unknown bots before saving.
                    </div>`
                }
                ${problem && html`<div class="error" role="alert">${problem}</div>`}
            </fieldset>
        </form>
    <//>`;
}

function SecretGrantSummary({ nadi, botIds, bots }) {
    const { html } = nadi;
    const byId = new Map(bots.map((each) => [each.id, each]));

    return html`<div class="sec-row-bots">
        ${botIds.map((id) => {
            const bot = byId.get(id);

            if (!bot) {
                return html`<span key=${id} class="sec-bot-tag warn mono">Unknown · ${id}</span>`;
            }

            if (bot.retired) {
                return html`<span key=${id} class="sec-bot-tag warn">Retired · ${bot.name}</span>`;
            }

            return html`<span key=${id} class="sec-bot-tag">${bot.name}</span>`;
        })}
    </div>`;
}

function ServerEnvRow({ nadi, names }) {
    const { html, useState, Icon } = nadi;
    const [open, setOpen] = useState(false);

    return html`<div class="sec-server-env">
        <button
            type="button"
            class="sec-fold-btn"
            aria-expanded=${open ? "true" : "false"}
            onClick=${() => setOpen(!open)}
        >
            <${Icon} name="chevron" size=${14} />
            <span class="sec-fold-title">Host server env</span>
            <span class="mono muted small">${names.length}</span>
            <span class="muted small sec-fold-sub"
                >Visible to every Host bot (set in service.env)</span
            >
        </button>
        ${
            open &&
            html`<div class="sec-server-env-body">
                ${
                    names.length === 0
                        ? html`<span class="muted small">
                              No *_KEY, *_TOKEN, or *_SECRET variables in server environment.
                          </span>`
                        : html`<div class="sec-env-names">
                              ${names.map(
                                  (name) =>
                                      html`<span key=${name} class="sec-bot-tag mono"
                                          >${name}</span
                                      >`,
                              )}
                          </div>`
                }
                <p class="muted small">
                    Edit service.env and run systemctl --user restart nadi.service to change these
                    (Settings → Restart keeps them).
                </p>
            </div>`
        }
    </div>`;
}

function SecretsTab({ nadi }) {
    const { html, useRef, useState, Icon, Loader } = nadi;
    const { data, loading, error, reload } = useVaultData(nadi);
    const [editing, setEditing] = useState(null);
    const addBtnRef = useRef(null);
    const returnFocusRef = useRef(null);

    if (loading) {
        return html`<${Loader} label="Loading secrets" />`;
    }

    if (error && !data) {
        return html`<div class="error-box" role="alert">${error}</div>`;
    }

    const secretRows = (data?.secrets ?? []).filter((each) => each.kind === "secret");
    const bots = data?.bots ?? [];
    const serverEnvNames = data?.serverEnvNames ?? [];

    return html`<div class="sec-page" data-part="secrets-page">
        <div class="sec-bar">
            <span class="mono muted small">
                ${`${secretRows.length} ${secretRows.length === 1 ? "secret" : "secrets"}`}
            </span>
            <button
                ref=${addBtnRef}
                type="button"
                class="button primary"
                onClick=${() => {
                    returnFocusRef.current = addBtnRef.current;
                    setEditing({ entry: null });
                }}
            >
                <${Icon} name="plus" size=${15} />
                <span>Add secret</span>
            </button>
        </div>
        ${
            secretRows.length === 0
                ? html`<div class="sheet-list">
                      <div class="sec-empty muted small">
                          No secrets stored yet. Add one here or ask a bot to open a Secret box.
                      </div>
                  </div>`
                : html`<div class="sheet-list">
                      ${secretRows.map(
                          (entry) =>
                              html`<button
                                  key=${entry.name}
                                  type="button"
                                  class="list-item sec-row"
                                  data-secret-name=${entry.name}
                                  onClick=${(event) => {
                                      returnFocusRef.current = event.currentTarget;
                                      setEditing({ entry });
                                  }}
                              >
                                  <div class="sec-row-main">
                                      <div class="sec-row-top">
                                          <span class="sec-row-name mono">${entry.name}</span>
                                          <span class="muted small mono sec-row-meta">
                                              ${formatUpdated(entry.updated)}
                                          </span>
                                      </div>
                                      ${
                                          entry.note &&
                                          html`<div class="muted small sec-row-note">
                                              ${entry.note}
                                          </div>`
                                      }
                                      <${SecretGrantSummary}
                                          nadi=${nadi}
                                          botIds=${entry.bots}
                                          bots=${bots}
                                      />
                                  </div>
                                  <${Icon} name="chevron" size=${15} class="sec-row-chevron" />
                              </button>`,
                      )}
                  </div>`
        }
        <${ServerEnvRow} nadi=${nadi} names=${serverEnvNames} />
        ${
            editing &&
            html`<${SecretFormSheet}
                nadi=${nadi}
                entry=${editing.entry}
                bots=${bots}
                returnFocusTo=${returnFocusRef}
                onSaved=${reload}
                onClose=${() => setEditing(null)}
            />`
        }
    </div>`;
}

function WorkspaceEnvTab({ nadi }) {
    const { html, useState, Icon, InfoTip, Loader } = nadi;
    const { data, loading, error, reload } = useVaultData(nadi);
    const [draftName, setDraftName] = useState("");
    const [savingNames, setSavingNames] = useState(false);
    const [deletingName, setDeletingName] = useState("");
    const [nameError, setNameError] = useState("");
    const [envError, setEnvError] = useState("");

    if (loading) {
        return html`<${Loader} label="Loading workspace env" />`;
    }

    if (!data) {
        return html`<div class="error-box" role="alert">${error}</div>`;
    }

    const botEnvNames = data.botEnvNames ?? [];
    const envRows = (data.secrets ?? []).filter((each) => each.kind === "env");

    const saveAllowList = async (delta) => {
        setSavingNames(true);
        setNameError("");

        try {
            await nadi.api("env-names", delta, { method: "PUT" });
            await reload();

            return true;
        } catch (caught) {
            setNameError(caught.message ?? "Could not save allowed env names.");

            return false;
        } finally {
            setSavingNames(false);
        }
    };

    const handleAddEnvName = async (event) => {
        event.preventDefault();

        if (savingNames) {
            return;
        }

        const candidate = draftName.trim();
        const invalid = validateEnvName(candidate);

        if (invalid !== "") {
            setNameError(invalid);

            return;
        }

        if (await saveAllowList({ add: candidate })) {
            setDraftName("");
            nadi.notify("info", `Allowed ${candidate} for set_env.`);
        }
    };

    const handleDeleteEnvEntry = async (name) => {
        if (deletingName !== "") {
            return;
        }

        setDeletingName(name);
        setEnvError("");

        try {
            await nadi.api(`entry/${encodeURIComponent(name)}`, undefined, { method: "DELETE" });
            nadi.notify("info", `Deleted ${name}.`);
            await reload();
        } catch (caught) {
            setEnvError(caught.message ?? "Could not delete workspace env entry.");
        } finally {
            setDeletingName("");
        }
    };

    return html`<div class="sec-page" data-part="secrets-env-page">
        ${
            error &&
            html`<div class="error-box" role="alert">
                Could not refresh Workspace env. Showing the last loaded list.
            </div>`
        }
        <section class="sec-section">
            <div class="sec-section-head">
                <span class="label label-info">
                    <span>Bot-settable env names</span>
                    <${InfoTip} label="Bot-settable env names">
                        Non-secret variables bots may store per Host workspace with set_env.
                        Security-sensitive names like PATH, LD_*, GIT_*, and SSH_* are always
                        blocked.
                    <//>
                </span>
                <span class="mono muted small">${botEnvNames.length}</span>
            </div>
            <form class="sec-env-add" onSubmit=${handleAddEnvName}>
                <input
                    class="mono"
                    type="text"
                    aria-label="Allowed env variable name"
                    aria-invalid=${nameError !== "" ? "true" : undefined}
                    autocomplete="off"
                    autocapitalize="off"
                    spellcheck="false"
                    maxlength="64"
                    placeholder="DEBUG_MODE"
                    value=${draftName}
                    disabled=${savingNames}
                    onInput=${(event) => {
                        setDraftName(event.currentTarget.value);
                        setNameError("");
                    }}
                />
                <button
                    type="submit"
                    class="button primary small"
                    disabled=${savingNames || draftName.trim() === ""}
                >
                    ${savingNames ? "Adding…" : "Add"}
                </button>
            </form>
            ${nameError && html`<div class="error" role="alert">${nameError}</div>`}
            ${
                botEnvNames.length === 0
                    ? html`<div class="sheet-list">
                          <div class="sec-empty muted small">
                              No env names allowed yet. Bots cannot use set_env until you add one.
                          </div>
                      </div>`
                    : html`<div class="sheet-list">
                          ${botEnvNames.map(
                              (name) =>
                                  html`<div key=${name} class="sec-env-row" data-env-allow=${name}>
                                      <span class="mono sec-row-name">${name}</span>
                                      <button
                                          type="button"
                                          class="icon-button sec-row-trash"
                                          aria-label=${`Remove ${name} from allow-list`}
                                          disabled=${savingNames}
                                          onClick=${() => void saveAllowList({ remove: name })}
                                      >
                                          <${Icon} name="trash" size=${15} />
                                      </button>
                                  </div>`,
                          )}
                      </div>`
            }
        </section>
        <section class="sec-section">
            <div class="sec-section-head">
                <span class="label">Stored workspace env</span>
                <span class="mono muted small">${envRows.length}</span>
            </div>
            ${envError && html`<div class="error" role="alert">${envError}</div>`}
            ${
                envRows.length === 0
                    ? html`<div class="sheet-list">
                          <div class="sec-empty muted small">
                              No workspace env entries stored yet.
                          </div>
                      </div>`
                    : html`<div class="sheet-list">
                          ${envRows.map(
                              (entry) =>
                                  html`<div
                                      key=${entry.name}
                                      class="sec-env-row"
                                      data-env-entry=${entry.name}
                                  >
                                      <div class="sec-row-main">
                                          <div class="sec-row-top">
                                              <span class="mono sec-row-name">${entry.name}</span>
                                              <span class="muted small mono sec-row-meta">
                                                  ${formatUpdated(entry.updated)}
                                              </span>
                                          </div>
                                          ${
                                              entry.workspace &&
                                              html`<div class="mono muted small sec-env-ws">
                                                  ${entry.workspace}
                                              </div>`
                                          }
                                          ${
                                              entry.note &&
                                              html`<div class="muted small sec-row-note">
                                                  ${entry.note}
                                              </div>`
                                          }
                                      </div>
                                      <button
                                          type="button"
                                          class="icon-button sec-row-trash"
                                          aria-label=${`Delete ${entry.name}`}
                                          disabled=${deletingName !== ""}
                                          onClick=${() => void handleDeleteEnvEntry(entry.name)}
                                      >
                                          <${Icon} name="trash" size=${15} />
                                      </button>
                                  </div>`,
                          )}
                      </div>`
            }
        </section>
    </div>`;
}

export default function (nadi) {
    nadi.settingsPage({
        id: "secrets",
        label: "Secrets",
        icon: "shield",
        tabs: [
            {
                id: "secrets",
                label: "Secrets",
                info: "Named secrets bots inject into bash by name. Values stay write-only and never return to the browser.",
                component: SecretsTab,
            },
            {
                id: "env",
                label: "Workspace env",
                info: "Non-secret variables bots set per Host workspace via set_env, governed by your allow-list.",
                component: WorkspaceEnvTab,
            },
        ],
    });
}
