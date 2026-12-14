import { copyText } from "/shell/ui.js";
import { LifecycleActions } from "./lifecycle.js";
import { ConcurrencyPicker } from "./settings-sheet.js";
import {
    formatLimitsLine,
    parseSuitePreview,
    runsForSuite,
    shortHash,
    suiteRunSummary,
} from "./model.js";
import { RunRow } from "./runs-view.js";

function suiteSubtitle(parsed, suite) {
    if (!parsed) {
        return `rev ${shortHash(suite.revision)}`;
    }

    const arms = `${parsed.arms.length} ${parsed.arms.length === 1 ? "arm" : "arms"}`;
    const cases = `${parsed.cases.length} ${parsed.cases.length === 1 ? "case" : "cases"}`;

    return parsed.isEv1b ? `EV1b · ${arms} · ${cases}` : `${arms} · ${cases}`;
}

function NewSuiteForm({ html, draft, error, busy, onChange, onCancel, onSave }) {
    return html`<form
        class="ev-detail flat"
        onSubmit=${(e) => {
            e.preventDefault();
            onSave();
        }}
    >
        <h3 class="ev-detail-title">New suite</h3>
        ${error && html`<div class="error-box" role="alert">${error}</div>`}
        <label class="field">
            <span class="label">Suite name</span>
            <input
                required
                maxlength="48"
                value=${draft.name}
                placeholder="e.g. skill-text-ab"
                autocapitalize="off"
                spellcheck="false"
                onInput=${(e) => onChange("name", e.currentTarget.value)}
            />
        </label>
        <label class="field">
            <span class="label">Source (Markdown with one nadi-eval JSON block)</span>
            <span class="muted small"
                >Set <code>base.model</code> to a provider/model ID before previewing.</span
            >
            <textarea
                required
                class="ev-textarea"
                data-no-swipe=""
                spellcheck="false"
                value=${draft.markdown}
                onInput=${(e) => onChange("markdown", e.currentTarget.value)}
            />
        </label>
        <div class="ev-inline">
            <button type="submit" class="button small primary" disabled=${busy}>Save suite</button>
            <button type="button" class="button small" disabled=${busy} onClick=${onCancel}>
                Cancel
            </button>
        </div>
    </form>`;
}

function SuiteSourceFold({ html, nadi, suite, error, busy, onSave }) {
    const [open, setOpen] = nadi.useState(false);
    const [name, setName] = nadi.useState(suite.name);
    const [markdown, setMarkdown] = nadi.useState(suite.markdown ?? "");

    const dirty = name.trim() !== suite.name || markdown !== (suite.markdown ?? "");

    return html`<div class="ev-fold-item ev-suite-source">
        <button
            type="button"
            class="ev-fold-btn"
            aria-expanded=${open}
            onClick=${() => setOpen((v) => !v)}
        >
            <${nadi.Icon} name="chevron" size=${14} class="ev-chev" />
            <span>Source (JSON)</span>
            <span class="ev-mono ev-muted">rev ${shortHash(suite.revision)}</span>
        </button>
        ${
            open &&
            html`<form
                class="ev-source-form"
                onSubmit=${(e) => {
                    e.preventDefault();
                    onSave({ name: name.trim(), markdown, expectedRevision: suite.revision });
                }}
            >
                ${error && html`<div class="error-box" role="alert">${error}</div>`}
                <label class="field">
                    <span class="label">Suite name</span>
                    <input
                        required
                        maxlength="48"
                        value=${name}
                        autocapitalize="off"
                        spellcheck="false"
                        disabled=${busy}
                        onInput=${(e) => setName(e.currentTarget.value)}
                    />
                </label>
                <label class="field">
                    <span class="label">Markdown & nadi-eval JSON</span>
                    <textarea
                        required
                        class="ev-textarea"
                        data-no-swipe=""
                        spellcheck="false"
                        value=${markdown}
                        disabled=${busy}
                        onInput=${(e) => setMarkdown(e.currentTarget.value)}
                    />
                </label>
                <div class="ev-inline">
                    <button type="submit" class="button small" disabled=${busy || !dirty}>
                        Save suite
                    </button>
                    <button
                        type="button"
                        class="button small"
                        disabled=${busy || !dirty}
                        onClick=${() => {
                            setName(suite.name);
                            setMarkdown(suite.markdown ?? "");
                        }}
                    >
                        Reset
                    </button>
                </div>
            </form>`
        }
    </div>`;
}

function editSuiteWithOm(nadi, suite, defaultConvId) {
    const prompt = `Edit the eval suite "${suite.name}" (rev ${shortHash(suite.revision)}) using eval_draft. What should we adjust?`;

    void copyText(prompt).then(
        () => {
            nadi.notify("info", "Prompt copied for Om");

            if (defaultConvId) {
                nadi.openConversation(defaultConvId);
            }
        },
        (err) => nadi.notify("error", err?.message ?? "Could not copy prompt."),
    );
}

function SuiteHeader({ html, nadi, suite, parsed, state, actions }) {
    const { ev1bByRevision, previewConcurrency, defaultConvId, errors, busy } = state;
    const requirements = ev1bByRevision[suite.revision] ?? suite.requiresEV1b ?? [];
    const armNames = parsed?.arms.map((a) => a.name).join(" → ") || "Unparsed arms";
    const coverage = parsed
        ? `${parsed.cases.length} cases · ${parsed.checkedCount} checks · ${parsed.reviewCount} owner review`
        : "Open Source below to inspect cases.";

    return html`<div class="ev-suite-head">
        <div class="ev-head-top">
            <h3 class="ev-detail-title">${suite.name}</h3>
            <span class="ev-mono ev-muted">${parsed?.isEv1b ? "EV1b Docker" : "Prompt-only"}</span>
        </div>
        ${parsed?.subject && html`<p class="ev-suite-subject">${parsed.subject}</p>`}
        <div class="ev-coverage">
            <span>${armNames}</span>
            <span class="ev-mono">${coverage}</span>
        </div>
        ${
            parsed &&
            html`<div class="ev-coverage ev-mono">
                ${parsed.model && html`<span>${parsed.model}</span>`}
                <span>${parsed.runs} ${parsed.runs === 1 ? "repeat" : "repeats"}</span>
                <span>${formatLimitsLine(parsed.limits)}</span>
                <span>net: ${parsed.network}</span>
            </div>`
        }
        ${
            requirements.length > 0 &&
            html`<div class="ev-notice warn">EV1b requirements: ${requirements.join(", ")}</div>`
        }
        ${errors.preview && html`<div class="error-box" role="alert">${errors.preview}</div>`}
        <div class="ev-suite-actions-bar">
            <div class="ev-inline">
                <button
                    type="button"
                    class="button small primary"
                    disabled=${busy}
                    onClick=${() => actions.previewSuite(suite)}
                >
                    Preview run
                </button>
                <button
                    type="button"
                    class="button small"
                    disabled=${busy}
                    onClick=${() => editSuiteWithOm(nadi, suite, defaultConvId)}
                >
                    Edit with Om
                </button>
                <button
                    type="button"
                    class="button small"
                    disabled=${busy}
                    onClick=${() => actions.newSuite(suite)}
                >
                    Duplicate
                </button>
            </div>
            <div class="ev-inline">
                <span class="ev-muted">Parallel</span>
                <${ConcurrencyPicker}
                    html=${html}
                    value=${previewConcurrency}
                    disabled=${busy}
                    label="Preview concurrency"
                    onChange=${actions.setPreviewConcurrency}
                />
            </div>
        </div>
    </div>`;
}

function SuiteCases({ html, parsed }) {
    if (!parsed?.cases.length) {
        return null;
    }

    return html`<div class="ev-subblock">
        <span class="ev-faint">Cases (${parsed.cases.length})</span>
        <div class="ev-plain-list">
            ${parsed.cases.map(
                (c, i) =>
                    html`<div key=${i} class="ev-plain-row">
                        <div class="ev-row-main">
                            <span class="ev-row-title">${c.name}</span>
                            <span class="ev-row-sub">${c.task}</span>
                        </div>
                        <span class=${`ev-mono ${c.hasChecks ? "t-fixed" : "t-unjudged"}`}>
                            ${c.hasChecks ? "Checks" : "Owner review"}
                        </span>
                    </div>`,
            )}
        </div>
    </div>`;
}

function SuiteRecentRuns({ html, nadi, suite, onOpenRun, onBrowseRuns }) {
    const runs = suite.recentRuns;

    return html`<div class="ev-subblock">
        <div class="ev-inline">
            <span class="ev-faint">Recent runs (${runs.length})</span>
            ${
                runs.length > 0 &&
                html`<button
                    class="button small text-action"
                    type="button"
                    onClick=${() => onBrowseRuns(suite.id)}
                >
                    View all in Runs
                </button>`
            }
        </div>
        ${runs.length === 0 && html`<span class="ev-muted">Never run</span>`}
        <div class="ev-plain-list">
            ${runs
                .slice(0, 8)
                .map(
                    (run) =>
                        html`<${RunRow}
                            key=${run.id}
                            html=${html}
                            nadi=${nadi}
                            run=${run}
                            onOpen=${onOpenRun}
                        />`,
                )}
        </div>
    </div>`;
}

function SuitePlainDetail({ html, nadi, suite, state, actions, onOpenRun, onBrowseRuns }) {
    return html`<div class="ev-detail flat">
        <${SuiteHeader}
            html=${html}
            nadi=${nadi}
            suite=${suite}
            parsed=${suite.parsed}
            state=${state}
            actions=${actions}
        />
        <div class="ev-inline">
            ${suite.archived && html`<span class="ev-pill">Archived</span>`}
            <${LifecycleActions}
                html=${html}
                nadi=${nadi}
                archived=${suite.archived}
                disabled=${state.busy}
                onArchive=${() => actions.archive(suite.id, suite.archived)}
                onDelete=${() => actions.remove(suite.id)}
            />
        </div>
        <${SuiteRecentRuns}
            html=${html}
            nadi=${nadi}
            suite=${suite}
            onOpenRun=${onOpenRun}
            onBrowseRuns=${onBrowseRuns}
        />
        <${SuiteCases} html=${html} parsed=${suite.parsed} />
        <${SuiteSourceFold}
            html=${html}
            nadi=${nadi}
            key=${suite.revision}
            suite=${suite}
            error=${state.errors.save}
            busy=${state.busy}
            onSave=${actions.saveSuiteInline}
        />
    </div>`;
}

function SuiteList({ html, Icon, suites, selected, busy, onNew, onSelect, filters }) {
    const { query, setQuery, showArchived, setShowArchived, archivedCount } = filters;

    return html`<div class="ev-split-list" aria-label="Suites">
        <div class="ev-list-head">
            <span class="ev-faint">Suites (${suites.length})</span>
            <button type="button" class="button small" disabled=${busy} onClick=${onNew}>
                <${Icon} name="plus" size=${13} /><span>New suite</span>
            </button>
        </div>
        <div class="ev-inline ev-suite-filters">
            <input
                type="search"
                aria-label="Search suites"
                placeholder="Search suites"
                value=${query}
                onInput=${(e) => setQuery(e.currentTarget.value)}
            />
            ${
                archivedCount > 0 &&
                html`<button
                    type="button"
                    class="button small text-action"
                    aria-pressed=${showArchived}
                    onClick=${() => setShowArchived(!showArchived)}
                >
                    ${showArchived ? "Hide archived" : `Show archived (${archivedCount})`}
                </button>`
            }
        </div>
        ${!suites.length && html`<p class="ev-empty ev-muted">No matching suites</p>`}
        ${suites.map((suite) => {
            const current = suite === selected;

            return html`<div key=${suite.key} class="ev-row-wrap">
                <button
                    type="button"
                    class="ev-row"
                    data-selected=${current}
                    aria-current=${current ? "true" : undefined}
                    onClick=${() => onSelect(suite.key)}
                >
                    <span class="ev-row-main">
                        <span class="ev-row-title">${suite.name}</span>
                        <span class="ev-row-sub">${suiteSubtitle(suite.parsed, suite)}</span>
                        <span class="ev-row-sub">${suiteRunSummary(suite.recentRuns)}</span>
                    </span>
                    ${suite.archived && html`<span class="ev-pill">Archived</span>`}
                </button>
            </div>`;
        })}
    </div>`;
}

function SuiteDetail({ html, nadi, state, actions, selected, onBack, onOpenRun, onBrowseRuns }) {
    const { draft, errors, busy } = state;

    if (!draft && !selected) {
        return null;
    }

    return html`<div class="ev-split-detail">
        <div class="ev-mobile-back">
            <button type="button" class="button small text-action" onClick=${onBack}>
                ← All suites
            </button>
            <span class="ev-muted ev-truncate">${draft ? "New suite" : selected.name}</span>
        </div>
        ${
            draft
                ? html`<${NewSuiteForm}
                      html=${html}
                      draft=${draft}
                      error=${errors.save}
                      busy=${busy}
                      onChange=${actions.changeDraft}
                      onCancel=${onBack}
                      onSave=${actions.saveSuite}
                  />`
                : html`<${SuitePlainDetail}
                      key=${selected.key}
                      html=${html}
                      nadi=${nadi}
                      suite=${selected}
                      state=${state}
                      actions=${actions}
                      onOpenRun=${onOpenRun}
                      onBrowseRuns=${onBrowseRuns}
                  />`
        }
    </div>`;
}

export function SuitesView({
    html,
    nadi,
    state,
    actions,
    onOpenRun,
    onBrowseRuns,
    initialSuiteId,
}) {
    const { templates, runs, draft, busy } = state;
    const [selectedId, setSelectedId] = nadi.useState(initialSuiteId);
    const [mobileView, setMobileView] = nadi.useState(draft || initialSuiteId ? "detail" : "list");
    const [showArchived, setArchivedVisible] = nadi.useState(() =>
        Boolean(templates.find(({ id }) => id === initialSuiteId)?.archived),
    );
    const [query, setQuery] = nadi.useState("");

    const setShowArchived = (next) => {
        setArchivedVisible(next);
        setMobileView("list");
    };

    const suites = nadi.useMemo(
        () =>
            templates.map((suite) => ({
                ...suite,
                key: suite.id ?? suite.name,
                parsed: parseSuitePreview(suite.markdown),
                recentRuns: runsForSuite(runs, suite.id),
            })),
        [templates, runs],
    );
    const visible = suites.filter(
        (suite) =>
            (showArchived || !suite.archived) &&
            suite.name.toLowerCase().includes(query.trim().toLowerCase()),
    );
    const archivedCount = suites.filter(({ archived }) => archived).length;
    const selected = selectedId ? visible.find((suite) => suite.key === selectedId) : visible[0];

    const startNew = () => actions.newSuite();

    const back = () => {
        actions.cancelEdit();
        setMobileView("list");
    };

    const select = (id) => {
        actions.cancelEdit();
        setSelectedId(id);
        setMobileView("detail");
    };

    if (!suites.length && !draft) {
        return html`<div class="ev-empty">
            <strong>No eval suites yet</strong>
            <span class="ev-muted">Create a suite to compare prompts, skills, or models.</span>
            <button type="button" class="button small primary" disabled=${busy} onClick=${startNew}>
                <${nadi.Icon} name="plus" size=${14} /><span>New suite</span>
            </button>
        </div>`;
    }

    const view = selected ? mobileView : "list";

    return html`<div class="ev-split" data-mobile-view=${draft ? "detail" : view}>
        <${SuiteList}
            html=${html}
            Icon=${nadi.Icon}
            suites=${visible}
            filters=${{ query, setQuery, showArchived, setShowArchived, archivedCount }}
            selected=${draft ? null : selected}
            busy=${busy}
            onNew=${startNew}
            onSelect=${select}
        />
        <${SuiteDetail}
            html=${html}
            nadi=${nadi}
            state=${state}
            actions=${actions}
            selected=${selected}
            onBack=${back}
            onOpenRun=${onOpenRun}
            onBrowseRuns=${onBrowseRuns}
        />
    </div>`;
}
