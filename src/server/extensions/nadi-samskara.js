// Samskara memory's panel in Settings → Memory and the conversation ⋯ → Memory sheet.
export const nadiApi = 1;

const DEFAULT_CARD_LIMIT = 80;

function estimateTokens(rule) {
    return Math.ceil((typeof rule === "string" ? rule.length : 0) / 4);
}

function cardTokens(card) {
    return Number.isInteger(card?.tokens) && card.tokens >= 0
        ? card.tokens
        : estimateTokens(card?.rule ?? card?.title);
}

function cardTokenState(tokens, limit) {
    const cap = limit || DEFAULT_CARD_LIMIT;

    if (tokens > Math.round(cap * 1.75)) {
        return { cls: "err", tag: "oversized" };
    }

    if (tokens > cap) {
        return { cls: "warn", tag: "long" };
    }

    return null;
}

function budgetHealth(tokens, budget, omitted = 0) {
    const pct = budget > 0 ? Math.round((tokens / budget) * 100) : 0;

    if (omitted > 0 || pct > 90) {
        return {
            cls: "err",
            pct,
            word: omitted > 0 ? `Over · ${omitted} omitted` : "Over",
        };
    }

    if (pct > 70) {
        return { cls: "warn", pct, word: "Tight" };
    }

    return { cls: "ok", pct, word: "Healthy" };
}

function validateWholeRange(draft, min, max, label) {
    const trimmed = String(draft ?? "").trim();
    const parsed = Number(trimmed);

    if (trimmed === "" || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
        return { error: `${label}: use a whole number from ${min} to ${max}.` };
    }

    return { value: parsed };
}

function cardScopeLabel(card) {
    return card.target ? `${card.scope}:${card.target}` : card.scope;
}

function healthScopesLine(data) {
    if (!data?.placement) {
        return "";
    }

    const scopes = [
        data?.privacyTier === "shareable_only" ? null : "global",
        data?.profile ? `profile:${data.profile}` : null,
        data?.project ? `project:${data.project}` : null,
    ].filter(Boolean);

    if (scopes.length === 0) {
        return "";
    }

    return `${data?.botName ? `${data.botName} · ` : ""}${scopes.join(" → ")}`;
}

function SamskaraHealthStrip({ nadi, data, onRefresh, onPrompts }) {
    const { html, Icon, InfoTip } = nadi;
    const loaded = data?.status === "loaded";
    const health = loaded ? budgetHealth(data.tokens, data.budget, data.omitted) : null;
    const scopeLine = healthScopesLine(data);
    const tipText =
        data?.privacyTier === "shareable_only"
            ? "Shared chat: only profile cards marked shareable are injected each turn."
            : "Injected per request without saving to chat history. Always cards load first, then project → profile → global.";

    return html`<div class="samskara-health">
        <div class="samskara-health-head">
            <div class="samskara-health-text mono small">
                ${
                    loaded
                        ? html`<span>${`${data.tokens} / ${data.budget} tok`}</span>
                              <span class=${health.cls}>${`${health.pct}% · ${health.word}`}</span>`
                        : html`<span class="muted"> ${`Budget ${data?.budget ?? 8000} tok`} </span>`
                }
            </div>
            <div class="samskara-health-actions">
                <${InfoTip} label="Samskara memory">${tipText}<//>
                ${
                    onPrompts &&
                    html`<button
                        type="button"
                        class="icon-button"
                        aria-label="Memory prompts"
                        title="Memory prompts"
                        onClick=${onPrompts}
                    >
                        <${Icon} name="sparkle" size=${15} />
                    </button>`
                }
                ${
                    onRefresh &&
                    html`<button
                        type="button"
                        class="icon-button"
                        aria-label="Refresh snapshot"
                        title="Refresh snapshot"
                        onClick=${onRefresh}
                    >
                        <${Icon} name="reload" size=${15} />
                    </button>`
                }
            </div>
        </div>
        ${
            loaded &&
            html`<div
                class=${`meter ${health.cls} samskara-meter`}
                role="progressbar"
                aria-label="Samskara token budget usage"
                aria-valuenow=${health.pct}
                aria-valuemin="0"
                aria-valuemax="100"
            >
                <span style=${`width: ${Math.min(100, health.pct)}%`}></span>
            </div>`
        }
        ${scopeLine !== "" && html`<div class="mono small muted">${scopeLine}</div>`}
    </div>`;
}

function SamskaraCardRow({ nadi, card, cardLimit, onSelect }) {
    const { html, Icon } = nadi;
    const archived = card.status && card.status !== "active";
    const tokens = cardTokens(card);
    const state = cardTokenState(tokens, cardLimit);

    return html`<button
        type="button"
        class=${`list-item samskara-row ${archived ? "archived" : ""}`}
        onClick=${() => onSelect(card)}
    >
        <div class="samskara-row-main">
            <div class="samskara-row-rule">${card.title || card.rule}</div>
            <div class="samskara-row-meta mono muted">
                <span>${cardScopeLabel(card)}</span>
                <span>·</span>
                <span>${card.kind}</span>
                <span>·</span>
                <span class=${state ? state.cls : ""}>
                    ${`~${tokens} tok${state ? ` · ${state.tag}` : ""}`}
                </span>
                ${card.always && html`<span>·</span><span class="samskara-flag">always</span>`}
                ${card.shareable && html`<span>·</span><span class="samskara-flag">shareable</span>`}
                ${archived && html`<span>·</span><span>${card.status}</span>`}
            </div>
        </div>
        <${Icon} name="chevron" size=${15} />
    </button>`;
}

function SamskaraCardList({ nadi, cards, cardLimit, emptyText, onSelect }) {
    const { html } = nadi;

    if (!cards || cards.length === 0) {
        return html`<p class="muted small">${emptyText}</p>`;
    }

    return html`<div class="sheet-list">
        ${cards.map(
            (card) =>
                html`<${SamskaraCardRow}
                    key=${card.id}
                    nadi=${nadi}
                    card=${card}
                    cardLimit=${cardLimit}
                    onSelect=${onSelect}
                />`,
        )}
    </div>`;
}

function SamskaraNewCardFields({ nadi, kind, scope, profile, busy, onKind, onScope, onProfile }) {
    const { html } = nadi;

    return html`<div class="field">
            <label class="label" for="samskara-new-kind">Kind</label>
            <select
                id="samskara-new-kind"
                value=${kind}
                disabled=${busy}
                onChange=${(event) => onKind(event.target.value)}
            >
                <option value="lesson">lesson</option>
                <option value="fact">fact</option>
                <option value="decision">decision</option>
                <option value="trait">trait</option>
            </select>
        </div>
        <div class="field">
            <span class="label">Scope</span>
            <div class="segmented" role="radiogroup" aria-label="Card scope">
                <button
                    type="button"
                    role="radio"
                    aria-checked=${scope === "global" ? "true" : "false"}
                    class=${scope === "global" ? "on" : ""}
                    disabled=${busy}
                    onClick=${() => onScope("global")}
                >
                    Global
                </button>
                <button
                    type="button"
                    role="radio"
                    aria-checked=${scope === "profile" ? "true" : "false"}
                    class=${scope === "profile" ? "on" : ""}
                    disabled=${busy}
                    onClick=${() => onScope("profile")}
                >
                    Profile
                </button>
            </div>
        </div>
        ${
            scope === "profile" &&
            html`<div class="field">
                <label class="label" for="samskara-new-profile">Profile slug</label>
                <input
                    id="samskara-new-profile"
                    type="text"
                    class="mono"
                    placeholder="e.g. builder"
                    value=${profile}
                    disabled=${busy}
                    onInput=${(event) => onProfile(event.target.value)}
                />
            </div>`
        }`;
}

function SamskaraEditorFooter({
    nadi,
    isNew,
    readOnly,
    archived,
    busy,
    confirmDelete,
    onClose,
    onSave,
    onArchive,
    onDelete,
    onCancelDelete,
}) {
    const { html } = nadi;

    return html`<div class="samskara-subsheet-foot">
        <div class="sheet-actions">
            <button type="button" class="button" disabled=${busy} onClick=${onClose}>
                ${readOnly ? "Close" : "Cancel"}
            </button>
            ${
                !readOnly &&
                html`<button
                    type="button"
                    class="button primary"
                    disabled=${busy}
                    onClick=${onSave}
                >
                    ${busy ? "Saving…" : isNew ? "Add card" : "Save"}
                </button>`
            }
        </div>
        ${
            !isNew &&
            !readOnly &&
            html`<div class="samskara-editor-danger">
                ${
                    confirmDelete
                        ? html`<button
                                  type="button"
                                  class="button small danger"
                                  disabled=${busy}
                                  onClick=${onDelete}
                              >
                                  Delete permanently
                              </button>
                              <button
                                  type="button"
                                  class="button small"
                                  disabled=${busy}
                                  onClick=${onCancelDelete}
                              >
                                  Cancel
                              </button>`
                        : html`<button
                                  type="button"
                                  class="button small"
                                  disabled=${busy}
                                  onClick=${onArchive}
                              >
                                  ${archived ? "Restore" : "Archive"}
                              </button>
                              <button
                                  type="button"
                                  class="button small danger"
                                  disabled=${busy}
                                  onClick=${onDelete}
                              >
                                  Delete
                              </button>`
                }
            </div>`
        }
    </div>`;
}

async function fetchLiveCard(nadi, card) {
    const params = new URLSearchParams({ scope: card.scope });

    if (card.scope === "profile" && card.target) {
        params.set("profile", card.target);
    }

    try {
        const res = await nadi.api(`cards/${encodeURIComponent(card.id)}?${params.toString()}`);

        return res?.id ? res : null;
    } catch (error) {
        if (error?.status === 404) {
            return null;
        }

        throw error;
    }
}

function cardsEqual(a, b) {
    return (
        (a.rule ?? "") === (b.rule ?? "") &&
        (a.title ?? "") === (b.title ?? "") &&
        Boolean(a.always) === Boolean(b.always) &&
        Boolean(a.shareable) === Boolean(b.shareable) &&
        (a.status ?? "active") === (b.status ?? "active")
    );
}

function buildCardPatch(base, { cardTitle, rule, always, shareable }) {
    const patch = {};

    if (rule !== (base.rule ?? "")) {
        patch.rule = rule;
    }

    if (cardTitle !== "" && cardTitle !== (base.title ?? "")) {
        patch.title = cardTitle;
    }

    if (always !== Boolean(base.always)) {
        patch.always = always;
    }

    if (base.scope === "profile" && shareable !== Boolean(base.shareable)) {
        patch.shareable = shareable;
    }

    return patch;
}

function saveEditorCard(
    nadi,
    { isNew, card, kind, scope, profile, cardTitle, rule, always, shareable },
) {
    if (isNew) {
        return nadi.api("cards", {
            kind,
            scope,
            ...(scope === "profile" ? { profile: profile.trim() } : {}),
            ...(cardTitle !== "" ? { title: cardTitle } : {}),
            rule,
            always,
            ...(scope === "profile" && shareable ? { shareable: true } : {}),
        });
    }

    const patch = buildCardPatch(card, { cardTitle, rule, always, shareable });

    if (Object.keys(patch).length === 0) {
        return null;
    }

    return nadi.api(
        `cards/${encodeURIComponent(card.id)}`,
        {
            scope: card.scope,
            ...(card.scope === "profile" ? { profile: card.target } : {}),
            ...patch,
        },
        { method: "PATCH" },
    );
}

function saveNotice(isNew, card, result) {
    if (!isNew) {
        return `Saved ${card.id}.`;
    }

    return result.duplicate
        ? "Matching active card already exists."
        : `Added ${result.card?.id ?? "card"}.`;
}

function validateEditorInput({ isNew, card, scope, profile, cardTitle, rule }) {
    const trimmed = rule.trim();
    const trimmedTitle = (cardTitle ?? "").trim();

    if (trimmed === "") {
        return { error: "Enter a rule before saving." };
    }

    if (trimmedTitle !== "") {
        if (
            [...trimmedTitle].length > 80 ||
            trimmedTitle.includes("|") ||
            trimmedTitle.includes("-->") ||
            /[\r\n]/.test(trimmedTitle)
        ) {
            return {
                error: "Title must be one line up to 80 characters without | or -->.",
            };
        }
    } else if (!isNew && (card?.title ?? "") !== "") {
        return { error: "Title cannot be cleared once set; edit it instead." };
    }

    if (isNew && scope === "profile" && profile.trim() === "") {
        return { error: "Enter a profile slug for profile cards." };
    }

    return { rule: trimmed, cardTitle: trimmedTitle };
}

function useEditorActions(nadi, state, onSaved, onClose, onLiveDrift) {
    const { isNew, card, scope, archived } = state;
    const [busy, setBusy] = nadi.useState(false);
    const [error, setError] = nadi.useState(null);
    const [confirmDelete, setConfirmDelete] = nadi.useState(false);

    const runAction = (request, notice) => {
        setBusy(true);
        setError(null);
        request
            .then(
                (result) => {
                    nadi.notify("info", typeof notice === "function" ? notice(result) : notice);
                    onSaved();
                    onClose();
                },
                (failure) => setError(failure.message),
            )
            .finally(() => setBusy(false));
    };

    const handleSave = () => {
        const checked = validateEditorInput(state);

        if (checked.error) {
            setError(checked.error);

            return;
        }

        const request = saveEditorCard(nadi, {
            ...state,
            rule: checked.rule,
            cardTitle: checked.cardTitle,
        });

        if (request === null) {
            onClose();

            return;
        }

        runAction(request, (result) => saveNotice(isNew, card, result));
    };

    const scopeBody = () => ({
        scope: card.scope,
        ...(card.scope === "profile" ? { profile: card.target } : {}),
    });

    const handleArchive = () =>
        runAction(
            nadi.api(
                `cards/${encodeURIComponent(card.id)}`,
                { ...scopeBody(), status: archived ? "active" : "archived" },
                { method: "PATCH" },
            ),
            archived ? `Restored ${card.id}.` : `Archived ${card.id}.`,
        );

    const handleDelete = () => {
        if (!confirmDelete) {
            setConfirmDelete(true);

            return;
        }

        setBusy(true);
        setError(null);
        fetchLiveCard(nadi, card)
            .then((live) => {
                if (live === null || !cardsEqual(live, card)) {
                    setConfirmDelete(false);
                    onLiveDrift(live);
                    setError(
                        live === null
                            ? "This card was already removed elsewhere."
                            : "Card changed elsewhere — review the latest version before deleting.",
                    );

                    return null;
                }

                const params = new URLSearchParams({ scope: card.scope });

                if (card.scope === "profile" && card.target) {
                    params.set("profile", card.target);
                }

                return nadi.api(
                    `cards/${encodeURIComponent(card.id)}?${params.toString()}`,
                    undefined,
                    { method: "DELETE" },
                );
            })
            .then(
                (deleted) => {
                    if (deleted !== null) {
                        nadi.notify("info", `Deleted ${card.id}.`);
                        onSaved();
                        onClose();
                    }
                },
                (failure) => setError(failure.message),
            )
            .finally(() => setBusy(false));
    };

    return {
        busy,
        error,
        setError,
        confirmDelete,
        setConfirmDelete,
        handleSave,
        handleArchive,
        handleDelete,
        scope,
    };
}

function SamskaraTitleField({ nadi, cardTitle, disabled, onTitle }) {
    const { html, InfoTip } = nadi;
    const count = [...cardTitle.trim()].length;

    return html`<div class="field">
        <label class="label samskara-field-head" for="samskara-title-input">
            <span>Title</span>
            <${InfoTip} label="Title">
                ${"Optional short index title (max 80 chars, no | or -->). Defaults to the rule when it fits."}
            <//>
        </label>
        <input
            id="samskara-title-input"
            type="text"
            maxlength="80"
            placeholder="Short index title (optional)…"
            value=${cardTitle}
            disabled=${disabled}
            onInput=${(event) => onTitle(event.target.value)}
        />
        <div class="mono small muted">${`${count}/80 chars`}</div>
    </div>`;
}

function SamskaraRuleField({ nadi, rule, ruleRef, cardLimit, isIndexPreview, disabled, onRule }) {
    const { html, InfoTip } = nadi;
    const draftTokens = estimateTokens(rule);
    const tokenState = cardTokenState(draftTokens, cardLimit);

    return html`<div class="field">
        <label class="label samskara-field-head" for="samskara-rule-input">
            <span>${isIndexPreview ? "Title (index preview)" : "Rule"}</span>
            <${InfoTip} label=${isIndexPreview ? "Title (index preview)" : "Rule"}>
                ${
                    isIndexPreview
                        ? "Index preview only; the full rule is not included in this snapshot."
                        : `One line, max 600 chars, no | character. Keep under ${cardLimit} tokens.`
                }
            <//>
        </label>
        <textarea
            id="samskara-rule-input"
            ref=${ruleRef}
            rows="5"
            maxlength="600"
            placeholder="Concise durable rule…"
            value=${rule}
            disabled=${disabled}
            onInput=${(event) => onRule(event.target.value)}
        ></textarea>
        ${
            !isIndexPreview &&
            html`<div class="mono small muted">
                <span>${`${rule.length}/600 chars · `}</span>
                <span class=${tokenState ? tokenState.cls : ""}>
                    ${`~${draftTokens} / ${cardLimit} tok${tokenState ? ` · ${tokenState.tag}` : ""}`}
                </span>
            </div>`
        }
    </div>`;
}

function SamskaraEditorSwitches({ nadi, scope, always, shareable, busy, onAlways, onShareable }) {
    const { html, SwitchLine } = nadi;

    return html`<${SwitchLine}
            label="Pin always"
            info="Loaded ahead of non-always cards within the budget."
            on=${always}
            disabled=${busy}
            onChange=${onAlways}
        />
        ${
            scope === "profile" &&
            html`<${SwitchLine}
                label="Shareable"
                info="Visible in shared or invited chats (private cards stay hidden)."
                on=${shareable}
                disabled=${busy}
                onChange=${onShareable}
            />`
        }`;
}

function initialEditorState(card, defaultProfile) {
    if (card === null) {
        return {
            isNew: true,
            readOnly: false,
            isIndexPreview: false,
            archived: false,
            kind: "lesson",
            scope: defaultProfile ? "profile" : "global",
            profile: defaultProfile ?? "",
            cardTitle: "",
            rule: "",
            always: false,
            shareable: false,
            title: "New Samskara card",
            subtitle: undefined,
        };
    }

    const readOnly = card.scope !== "global" && card.scope !== "profile";
    const isIndexPreview = readOnly && card.rule === undefined && card.title !== undefined;

    return {
        isNew: false,
        readOnly,
        isIndexPreview,
        archived: card.status === "archived" || card.status === "retracted",
        kind: card.kind ?? "lesson",
        scope: card.scope,
        profile: card.target ?? defaultProfile ?? "",
        cardTitle: card.title ?? "",
        rule: card.rule ?? (readOnly ? (card.title ?? "") : ""),
        always: Boolean(card.always),
        shareable: Boolean(card.shareable),
        title: readOnly ? "Project card" : "Edit card",
        subtitle: `${card.id} · ${cardScopeLabel(card)} · ${card.kind}`,
    };
}

function useLiveCardHydration(nadi, card, readOnly, applyLive) {
    const { useEffect, useState } = nadi;
    const shouldFetch = card !== null && !readOnly;
    const [loading, setLoading] = useState(shouldFetch);
    const [missing, setMissing] = useState(false);
    const [loadError, setLoadError] = useState(null);

    useEffect(() => {
        if (!shouldFetch) {
            return undefined;
        }

        let live = true;

        fetchLiveCard(nadi, card).then(
            (fetched) => {
                if (!live) {
                    return;
                }

                if (fetched === null) {
                    setMissing(true);
                } else {
                    applyLive(fetched);
                }

                setLoading(false);
            },
            (failure) => {
                if (live) {
                    setLoadError(failure.message || "Could not load the latest card.");
                    setLoading(false);
                }
            },
        );

        return () => {
            live = false;
        };
    }, [card?.id, card?.scope, card?.target]);

    return { loading, missing, setMissing, loadError };
}

function SamskaraCardEditorSheet({ nadi, card, cardLimit, defaultProfile, onSaved, onClose }) {
    const { html, useRef, useState, SubSheet } = nadi;
    const initial = initialEditorState(card, defaultProfile);
    const { isNew, readOnly, isIndexPreview, title, subtitle } = initial;
    const [baseCard, setBaseCard] = useState(card);
    const [kind, setKind] = useState(initial.kind);
    const [scope, setScope] = useState(initial.scope);
    const [profile, setProfile] = useState(initial.profile);
    const [cardTitle, setCardTitle] = useState(initial.cardTitle);
    const [rule, setRule] = useState(initial.rule);
    const [always, setAlways] = useState(initial.always);
    const [shareable, setShareable] = useState(initial.shareable);
    const ruleRef = useRef(null);
    const archived =
        !isNew && (baseCard?.status === "archived" || baseCard?.status === "retracted");

    const applyLive = (fetched) => {
        setBaseCard(fetched);
        setCardTitle(fetched.title ?? "");
        setRule(fetched.rule ?? "");
        setAlways(Boolean(fetched.always));
        setShareable(Boolean(fetched.shareable));
    };

    const { loading, missing, setMissing, loadError } = useLiveCardHydration(
        nadi,
        card,
        readOnly,
        applyLive,
    );
    const actions = useEditorActions(
        nadi,
        {
            isNew,
            card: baseCard,
            kind,
            scope,
            profile,
            cardTitle,
            rule,
            always,
            shareable,
            archived,
        },
        onSaved,
        onClose,
        (live) => {
            if (live === null) {
                setMissing(true);
            } else {
                applyLive(live);
            }
        },
    );
    const locked = readOnly || missing || loadError !== null;
    const disabled = actions.busy || loading || locked;

    const handleScope = (next) => {
        setScope(next);

        if (next !== "profile") {
            setShareable(false);
        }
    };

    return html`<${SubSheet}
        title=${title}
        subtitle=${subtitle}
        focusRef=${ruleRef}
        onClose=${onClose}
        footer=${html`<${SamskaraEditorFooter}
            nadi=${nadi}
            isNew=${isNew}
            readOnly=${locked}
            archived=${archived}
            busy=${disabled}
            confirmDelete=${actions.confirmDelete}
            onClose=${onClose}
            onSave=${actions.handleSave}
            onArchive=${actions.handleArchive}
            onDelete=${actions.handleDelete}
            onCancelDelete=${() => actions.setConfirmDelete(false)}
        />`}
    >
        <div class="samskara-editor-form">
            ${
                missing &&
                html`<div class="error-box small" role="alert">
                    This card was removed elsewhere.
                </div>`
            }
            ${loadError && html`<div class="error-box small" role="alert">${loadError}</div>`}
            ${
                actions.error &&
                html`<div class="error-box small" role="alert">${actions.error}</div>`
            }
            ${
                isNew &&
                html`<${SamskaraNewCardFields}
                    nadi=${nadi}
                    kind=${kind}
                    scope=${scope}
                    profile=${profile}
                    busy=${disabled}
                    onKind=${setKind}
                    onScope=${handleScope}
                    onProfile=${setProfile}
                />`
            }
            ${
                !readOnly &&
                html`<${SamskaraTitleField}
                    nadi=${nadi}
                    cardTitle=${cardTitle}
                    disabled=${disabled || readOnly}
                    onTitle=${(value) => {
                        setCardTitle(value);
                        actions.setError(null);
                    }}
                />`
            }
            <${SamskaraRuleField}
                nadi=${nadi}
                rule=${rule}
                ruleRef=${ruleRef}
                cardLimit=${cardLimit}
                isIndexPreview=${isIndexPreview}
                disabled=${disabled || readOnly}
                onRule=${(value) => {
                    setRule(value);
                    actions.setError(null);
                }}
            />
            ${
                !readOnly &&
                !missing &&
                html`<${SamskaraEditorSwitches}
                    nadi=${nadi}
                    scope=${scope}
                    always=${always}
                    shareable=${shareable}
                    busy=${disabled}
                    onAlways=${setAlways}
                    onShareable=${setShareable}
                />`
            }
        </div>
    <//>`;
}

function buildSearchPath(query, scope, profile, includeAll) {
    const params = new URLSearchParams();

    if (query.trim() !== "") {
        params.set("q", query.trim());
    }

    if (scope !== "all") {
        params.set("scope", scope);
    }

    if (profile) {
        params.set("profile", profile);
    }

    if (includeAll) {
        params.set("all", "1");
    }

    return `search?${params.toString()}`;
}

function useSamskaraCards(nadi, query, scope, profile, includeAll, tick) {
    const { useEffect, useState } = nadi;
    const [cards, setCards] = useState(null);
    const [error, setError] = useState(null);

    useEffect(() => {
        let live = true;

        setError(null);
        nadi.api(buildSearchPath(query, scope, profile, includeAll)).then(
            (fetched) => {
                if (live) {
                    setCards(Array.isArray(fetched.results) ? fetched.results : []);
                }
            },
            (failure) => {
                if (live) {
                    setError(failure.message);
                }
            },
        );

        return () => {
            live = false;
        };
    }, [query, scope, profile, includeAll, tick]);

    return { cards, error };
}

function SamskaraCardsTab({ nadi, defaultProfile, cardLimit, tick, onSelect, onAdd }) {
    const { html, useState, ChipPick, Icon } = nadi;
    const [query, setQuery] = useState("");
    const [scope, setScope] = useState("all");
    const [profileFilter, setProfileFilter] = useState("");
    const [includeAll, setIncludeAll] = useState(false);
    const activeProfile = defaultProfile || profileFilter.trim() || null;
    const { cards, error } = useSamskaraCards(nadi, query, scope, activeProfile, includeAll, tick);

    return html`<div class="samskara-manager">
        <div class="samskara-toolbar">
            <input
                type="search"
                aria-label="Search Samskara cards"
                placeholder="Search cards…"
                value=${query}
                onInput=${(event) => setQuery(event.target.value)}
            />
            <button type="button" class="button primary" onClick=${onAdd}>
                <${Icon} name="plus" size=${15} />
                <span>New card</span>
            </button>
        </div>
        <div class="samskara-filters">
            <${ChipPick}
                label="Global"
                on=${scope === "global"}
                onToggle=${(on) => setScope(on ? "global" : "all")}
            />
            <${ChipPick}
                label=${defaultProfile ? "This bot" : "Profile"}
                on=${scope === "profile"}
                onToggle=${(on) => setScope(on ? "profile" : "all")}
            />
            <${ChipPick} label="Archived" on=${includeAll} onToggle=${setIncludeAll} />
            ${
                !defaultProfile &&
                scope === "profile" &&
                html`<input
                    type="text"
                    class="mono samskara-slug-filter"
                    aria-label="Filter profile slug"
                    placeholder="Profile slug…"
                    value=${profileFilter}
                    onInput=${(event) => setProfileFilter(event.target.value)}
                />`
            }
        </div>
        ${error && html`<div class="error-box small" role="alert">${error}</div>`}
        ${!cards && !error && html`<p class="muted small">Loading…</p>`}
        ${
            cards &&
            html`<${SamskaraCardList}
                nadi=${nadi}
                cards=${cards}
                cardLimit=${cardLimit}
                emptyText="No cards matched."
                onSelect=${onSelect}
            />`
        }
    </div>`;
}

function useSamskaraConfig(nadi) {
    const { useEffect, useState } = nadi;
    const [config, setConfig] = useState(null);
    const [error, setError] = useState(null);

    useEffect(() => {
        let live = true;

        nadi.api("config").then(
            (data) => {
                if (live) {
                    setConfig(data);
                }
            },
            (failure) => {
                if (live) {
                    setError(failure.message);
                }
            },
        );

        return () => {
            live = false;
        };
    }, []);

    return { config, setConfig, error, setError };
}

function useSamskaraSession(nadi, conversationId, reloadTick) {
    const { useEffect, useState } = nadi;
    const [data, setData] = useState(null);
    const [error, setError] = useState(null);

    useEffect(() => {
        let live = true;

        setData(null);
        setError(null);

        if (conversationId === null || conversationId === undefined) {
            return undefined;
        }

        nadi.api(`session/${encodeURIComponent(String(conversationId))}`).then(
            (fetched) => {
                if (live) {
                    setData(fetched);
                }
            },
            (failure) => {
                if (live) {
                    setError(failure.message);
                }
            },
        );

        return () => {
            live = false;
        };
    }, [conversationId, reloadTick]);

    return { data, error };
}

function SamskaraNumberField({ nadi, id, label, info, min, max, value, disabled, onInput }) {
    const { html, InfoTip } = nadi;

    return html`<div class="field">
        <label class="label samskara-field-head" for=${id}>
            <span>${label}</span>
            <${InfoTip} label=${label}>${info}<//>
        </label>
        <input
            id=${id}
            class="mono"
            type="number"
            inputmode="numeric"
            min=${min}
            max=${max}
            step="1"
            value=${value}
            disabled=${disabled}
            onInput=${(event) => onInput(event.target.value)}
        />
    </div>`;
}

function SamskaraBudgetTab({ nadi, config, onSaved }) {
    const { html, useEffect, useRef, useState } = nadi;
    const cardLimit = config.cardTokenLimit ?? DEFAULT_CARD_LIMIT;
    const [budgetDraft, setBudgetDraft] = useState(String(config.budgetTokens));
    const [cardDraft, setCardDraft] = useState(String(cardLimit));
    const syncedRef = useRef(`${config.budgetTokens}:${cardLimit}`);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState(null);
    const [saved, setSaved] = useState(false);

    useEffect(() => {
        const key = `${config.budgetTokens}:${cardLimit}`;

        if (syncedRef.current === key) {
            return;
        }

        syncedRef.current = key;
        setBudgetDraft(String(config.budgetTokens));
        setCardDraft(String(cardLimit));
    }, [config.budgetTokens, cardLimit]);

    const onSubmit = (event) => {
        event.preventDefault();

        if (saving) {
            return;
        }

        const checkedBudget = validateWholeRange(budgetDraft, config.min, config.max, "Budget");
        const checkedCard = validateWholeRange(
            cardDraft,
            config.cardLimitMin ?? 20,
            config.cardLimitMax ?? 500,
            "Per-card limit",
        );

        if (checkedBudget.error || checkedCard.error) {
            setError(checkedBudget.error ?? checkedCard.error);
            setSaved(false);

            return;
        }

        setSaving(true);
        setError(null);
        setSaved(false);
        nadi.api(
            "config",
            { budgetTokens: checkedBudget.value, cardTokenLimit: checkedCard.value },
            { method: "PUT" },
        )
            .then(
                (updated) => {
                    onSaved(updated);
                    setSaved(true);
                    nadi.notify(
                        "info",
                        `Saved: ${updated.budgetTokens} tok budget, ${updated.cardTokenLimit} tok/card.`,
                    );
                },
                (failure) => setError(failure.message),
            )
            .finally(() => setSaving(false));
    };

    const clearNotice = (setter) => (value) => {
        setter(value);
        setError(null);
        setSaved(false);
    };

    return html`<form class="samskara-budget-form" novalidate=${true} onSubmit=${onSubmit}>
        ${error && html`<div class="error-box small" role="alert">${error}</div>`}
        <${SamskaraNumberField}
            nadi=${nadi}
            id="samskara-budget-input"
            label="Injection budget (tokens)"
            info=${`Range ${config.min}–${config.max} (default ${config.defaultBudget}). Saving clears warm chat caches so open chats refresh next turn.`}
            min=${config.min}
            max=${config.max}
            value=${budgetDraft}
            disabled=${saving}
            onInput=${clearNotice(setBudgetDraft)}
        />
        <${SamskaraNumberField}
            nadi=${nadi}
            id="samskara-card-limit-input"
            label="Per-card limit (tokens)"
            info=${`Range ${config.cardLimitMin ?? 20}–${config.cardLimitMax ?? 500} (default ${config.defaultCardLimit ?? DEFAULT_CARD_LIMIT}). Cards above this count are flagged in Memory.`}
            min=${config.cardLimitMin ?? 20}
            max=${config.cardLimitMax ?? 500}
            value=${cardDraft}
            disabled=${saving}
            onInput=${clearNotice(setCardDraft)}
        />
        ${
            saved &&
            html`<div class="ok small" role="status">
                Saved: <span class="mono">${config.budgetTokens}</span> tok ·
                <span class="mono">${config.cardTokenLimit ?? DEFAULT_CARD_LIMIT}</span> tok/card.
            </div>`
        }
        <div class="sheet-actions">
            <button class="button primary" type="submit" disabled=${saving}>
                ${saving ? "Saving…" : "Save"}
            </button>
        </div>
    </form>`;
}

function SamskaraOverlays({
    nadi,
    editing,
    promptsOpen,
    cardLimit,
    budget,
    defaultProfile,
    onSaved,
    onCloseEdit,
    onClosePrompts,
}) {
    const { html, PromptActions } = nadi;

    return html`${
        editing !== undefined &&
        html`<${SamskaraCardEditorSheet}
            nadi=${nadi}
            card=${editing}
            cardLimit=${cardLimit}
            defaultProfile=${defaultProfile}
            onSaved=${onSaved}
            onClose=${onCloseEdit}
        />`
    }
    ${
        promptsOpen &&
        html`<${PromptActions}
            surface="memory"
            vars=${{ cardLimit, budget }}
            defaultBot="main"
            title="Memory prompts"
            onClose=${onClosePrompts}
        />`
    }`;
}

function SamskaraConversationReadout({ nadi, data }) {
    const { html, InfoTip } = nadi;
    const off = data.status === "off_profile" || data.status === "off_incognito";
    const granted = off ? "Tools still available" : "Tools available";
    const tools = data.samskaraToolsAvailable ? granted : "No Samskara tools";

    return html`<div class="small muted">
        <div>
            Automatic context: ${data.automaticContext ?? data.label}
            ${data.reason && html`<${InfoTip} label="Why inactive">${data.reason}<//>`}
            ${
                data.samskaraOff &&
                html`<${InfoTip} label="Start without Samskara">
                    This setting does not change chat history or tool grants.
                <//>`
            }
        </div>
        <div>Samskara tools: ${tools}</div>
    </div>`;
}

function SamskaraInjectedCards({ nadi, data, cardLimit, onSelect }) {
    const { html } = nadi;
    const emptyByStatus = {
        loaded: "No cards were included in the last snapshot.",
        off_profile: "No automatic context for this chat.",
        off_incognito: "No automatic context for this chat.",
    };

    return html`<${SamskaraCardList}
        nadi=${nadi}
        cards=${data.status === "loaded" ? data.cards : []}
        cardLimit=${cardLimit}
        emptyText=${emptyByStatus[data.status] ?? "Captures on the next eligible turn."}
        onSelect=${onSelect}
    />`;
}

function SamskaraConversation({ nadi, conversationId }) {
    const { html, useState, Tabs, tabPanelId } = nadi;
    const [tab, setTab] = useState("injected");
    const [tick, setTick] = useState(0);
    const [editing, setEditing] = useState(undefined);
    const [promptsOpen, setPromptsOpen] = useState(false);
    const { data, error } = useSamskaraSession(nadi, conversationId, tick);
    const refresh = () => setTick((count) => count + 1);

    if (conversationId === null || conversationId === undefined) {
        return html`<p class="muted small">Open a conversation to inspect Samskara memory.</p>`;
    }

    if (error) {
        return html`<div class="error-box small" role="alert">${error}</div>`;
    }

    if (!data) {
        return html`<p class="muted small">Loading…</p>`;
    }

    const readout = html`<${SamskaraConversationReadout} nadi=${nadi} data=${data} />`;

    if (data.status === "ineligible") {
        return html`<div class="samskara-panel">${readout}</div>`;
    }

    const cardLimit = data.cardTokenLimit ?? DEFAULT_CARD_LIMIT;
    const budget = data.budget ?? 8000;
    const tabs = [
        { id: "injected", label: "Injected", count: data.status === "loaded" ? data.included : 0 },
        { id: "manage", label: "Manage" },
    ];

    return html`<div class="samskara-panel">
        ${readout}
        <${SamskaraHealthStrip}
            nadi=${nadi}
            data=${data}
            onRefresh=${refresh}
            onPrompts=${() => setPromptsOpen(true)}
        />
        <${Tabs}
            label="Samskara views"
            prefix="samskara-conv"
            tabs=${tabs}
            current=${tab}
            onPick=${setTab}
        />
        <div
            role="tabpanel"
            id=${tabPanelId("samskara-conv")}
            aria-labelledby=${`samskara-conv-tab-${tab}`}
        >
            ${
                tab === "injected"
                    ? html`<${SamskaraInjectedCards}
                          nadi=${nadi}
                          data=${data}
                          cardLimit=${cardLimit}
                          onSelect=${setEditing}
                      />`
                    : html`<${SamskaraCardsTab}
                          nadi=${nadi}
                          defaultProfile=${data.profile}
                          cardLimit=${cardLimit}
                          tick=${tick}
                          onSelect=${(card) => setEditing(card)}
                          onAdd=${() => setEditing(null)}
                      />`
            }
        </div>
        <${SamskaraOverlays}
            nadi=${nadi}
            editing=${editing}
            promptsOpen=${promptsOpen}
            cardLimit=${cardLimit}
            budget=${budget}
            defaultProfile=${data.profile}
            onSaved=${refresh}
            onCloseEdit=${() => setEditing(undefined)}
            onClosePrompts=${() => setPromptsOpen(false)}
        />
    </div>`;
}

function SamskaraSettingsBody({
    nadi,
    tab,
    hasChat,
    cardLimit,
    tick,
    sessionData,
    config,
    onSelect,
    onAdd,
    onConfigSaved,
}) {
    const { html } = nadi;

    if (tab === "cards") {
        return html`<${SamskaraCardsTab}
            nadi=${nadi}
            defaultProfile=${null}
            cardLimit=${cardLimit}
            tick=${tick}
            onSelect=${onSelect}
            onAdd=${onAdd}
        />`;
    }

    if (tab === "snapshot" && hasChat) {
        if (sessionData?.status === "off_profile" || sessionData?.status === "off_incognito") {
            return html`<${SamskaraConversationReadout} nadi=${nadi} data=${sessionData} />`;
        }

        const emptyText =
            sessionData?.status === "ineligible"
                ? sessionData.reason
                : "Captures on the next eligible turn.";

        return html`<${SamskaraCardList}
            nadi=${nadi}
            cards=${sessionData?.status === "loaded" ? sessionData.cards : []}
            cardLimit=${cardLimit}
            emptyText=${emptyText}
            onSelect=${onSelect}
        />`;
    }

    if (!config) {
        return html`<p class="muted small">Loading…</p>`;
    }

    return html`<${SamskaraBudgetTab} nadi=${nadi} config=${config} onSaved=${onConfigSaved} />`;
}

function SamskaraSettingsHeader({ nadi, sessionData, budget, cardLimit, onRefresh, onPrompts }) {
    const { html } = nadi;

    if (sessionData && sessionData.status !== "ineligible") {
        return html`<${SamskaraHealthStrip}
            nadi=${nadi}
            data=${sessionData}
            onRefresh=${onRefresh}
            onPrompts=${onPrompts}
        />`;
    }

    return html`<div class="samskara-health">
        <div class="samskara-health-head">
            <span class="mono small muted">${`Budget ${budget} tok · ${cardLimit} tok/card`}</span>
            <button type="button" class="button small" onClick=${onPrompts}>Prompts</button>
        </div>
    </div>`;
}

function SamskaraSettings({ nadi, conversationId }) {
    const { html, useState, Tabs, tabPanelId } = nadi;
    const hasChat = conversationId !== null && conversationId !== undefined;
    const [tab, setTab] = useState("cards");
    const [tick, setTick] = useState(0);
    const [editing, setEditing] = useState(undefined);
    const [promptsOpen, setPromptsOpen] = useState(false);
    const { config, setConfig, error } = useSamskaraConfig(nadi);
    const { data: sessionData } = useSamskaraSession(nadi, hasChat ? conversationId : null, tick);
    const refresh = () => setTick((count) => count + 1);
    const cardLimit = config?.cardTokenLimit ?? sessionData?.cardTokenLimit ?? DEFAULT_CARD_LIMIT;
    const budget = config?.budgetTokens ?? sessionData?.budget ?? 8000;
    const tabs = [
        { id: "cards", label: "Cards" },
        ...(hasChat ? [{ id: "snapshot", label: "Snapshot" }] : []),
        { id: "budget", label: "Budget" },
    ];

    return html`<div class="samskara-panel">
        ${error && html`<div class="error-box small" role="alert">${error}</div>`}
        <${SamskaraSettingsHeader}
            nadi=${nadi}
            sessionData=${sessionData}
            budget=${budget}
            cardLimit=${cardLimit}
            onRefresh=${refresh}
            onPrompts=${() => setPromptsOpen(true)}
        />
        <${Tabs}
            label="Samskara settings"
            prefix="samskara-settings"
            tabs=${tabs}
            current=${tab}
            onPick=${setTab}
        />
        <div
            role="tabpanel"
            id=${tabPanelId("samskara-settings")}
            aria-labelledby=${`samskara-settings-tab-${tab}`}
        >
            <${SamskaraSettingsBody}
                nadi=${nadi}
                tab=${tab}
                hasChat=${hasChat}
                cardLimit=${cardLimit}
                tick=${tick}
                sessionData=${sessionData}
                config=${config}
                onSelect=${(card) => setEditing(card)}
                onAdd=${() => setEditing(null)}
                onConfigSaved=${(updated) => {
                    setConfig(updated);
                    refresh();
                }}
            />
        </div>
        <${SamskaraOverlays}
            nadi=${nadi}
            editing=${editing}
            promptsOpen=${promptsOpen}
            cardLimit=${cardLimit}
            budget=${budget}
            defaultProfile=${null}
            onSaved=${refresh}
            onCloseEdit=${() => setEditing(undefined)}
            onClosePrompts=${() => setPromptsOpen(false)}
        />
    </div>`;
}

export default function (nadi) {
    const { html } = nadi;

    nadi.memoryPanel({
        id: "samskara",
        label: "Samskara memory",
        summary: "Portable Samskara memory cards injected into eligible bot turns.",
        renderSettings: ({ conversationId }) =>
            html`<${SamskaraSettings} nadi=${nadi} conversationId=${conversationId} />`,
        renderConversation: ({ conversationId }) =>
            html`<${SamskaraConversation} nadi=${nadi} conversationId=${conversationId} />`,
    });
}
