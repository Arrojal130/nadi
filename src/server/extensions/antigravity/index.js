// Antigravity's browser module (owner only, nadiApi = 1): grouped model/thinking picker (via `agy models`),
// custom agents (`agy agents`), `pi-worker` steering, guardrails, live session runs, run viewer sheet, and
// clean transcript tool-call cards.
import { createRunView } from "./run-view.js";

export const nadiApi = 1;

const CUSTOM = "__custom__";
const MODES = [
    { value: "plan", label: "Plan: read and plan, change nothing" },
    { value: "accept-edits", label: "Accept edits: change files without asking" },
    { value: "auto", label: "Auto: Antigravity decides what to allow" },
    { value: "skip-permissions", label: "Skip all permission prompts (dangerous)" },
];
const APPROVALS = [
    { value: "ask", label: "Ask owner before each run" },
    { value: "auto", label: "Auto-start without approval card" },
];
const EFFORTS = [
    { value: "", label: "Antigravity's default" },
    { value: "low", label: "low" },
    { value: "medium", label: "medium" },
    { value: "high", label: "high" },
    { value: "xhigh", label: "xhigh" },
    { value: "max", label: "max" },
];
const VARIANT_ORDER = ["low", "medium", "high", "xhigh", "extra", "max"];
const BAKED_SUFFIX = /-(?:low|medium|high|xhigh|max)$/i;

function isOrchestrator(model, models) {
    const trimmed = String(model ?? "").trim();

    if (trimmed === "") {
        return false;
    }

    const listed = models.find((item) => item.id === trimmed);

    if (listed !== undefined) {
        return listed.orchestrator === true;
    }

    return (
        /^gemini-pro-orchestrator(?:$|[-\s(])/i.test(trimmed) ||
        /^orchestrator(?:$|[-\s(])/i.test(trimmed)
    );
}

function hasBakedEffort(model, models) {
    const trimmed = String(model ?? "").trim();

    if (trimmed === "") {
        return false;
    }

    const listed = models.find((item) => item.id === trimmed);

    if (listed !== undefined) {
        return listed.bakedEffort === true || listed.orchestrator === true;
    }

    return isOrchestrator(trimmed, models) || BAKED_SUFFIX.test(trimmed);
}

/** Group flat `agy models` entries by family (e.g. "Gemini 4 Neon" -> Low/Medium/High/XHigh). */
function groupModels(models) {
    const byFamily = new Map();

    for (const item of models) {
        const family = item.family || item.label || item.id;
        let group = byFamily.get(family);

        if (group === undefined) {
            group = { family, orchestrator: item.orchestrator === true, items: [] };
            byFamily.set(family, group);
        }

        group.items.push(item);
    }

    for (const group of byFamily.values()) {
        const hasThinking = group.items.every((item) =>
            VARIANT_ORDER.includes(String(item.variant ?? "").toLowerCase()),
        );

        if (hasThinking && group.items.length > 1) {
            group.items.sort(
                (a, b) =>
                    VARIANT_ORDER.indexOf(a.variant.toLowerCase()) -
                    VARIANT_ORDER.indexOf(b.variant.toLowerCase()),
            );
        }
    }

    return [...byFamily.values()];
}

function oneLine(value, max = 90) {
    if (typeof value !== "string") {
        return "";
    }

    const clean = value.replace(/\s+/g, " ").trim();

    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function formatAge(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));

    if (seconds < 60) {
        return `${seconds}s`;
    }

    const minutes = Math.floor(seconds / 60);
    const rem = seconds % 60;

    return rem === 0 ? `${minutes}m` : `${minutes}m ${rem}s`;
}

function sameGrant(a, b) {
    return a.mode === b.mode && a.bot === b.bot && a.folder === b.folder;
}

function HostFolders({ html, grants, revoked, setRevoked, saving }) {
    if (!grants?.length) {
        return null;
    }

    return html`<fieldset>
        <legend>Remembered Host folders</legend>
        ${grants.map(
            (grant) =>
                html`<label class="bot-check" key=${JSON.stringify(grant)}>
                    <input
                        type="checkbox"
                        checked=${revoked.some((each) => sameGrant(each, grant))}
                        disabled=${saving}
                        onChange=${(event) =>
                            setRevoked(
                                event.currentTarget.checked
                                    ? [...revoked, grant]
                                    : revoked.filter((each) => !sameGrant(each, grant)),
                            )}
                    />
                    <span
                        >Revoke ${grant.mode} access:
                        <span class="mono">${grant.bot} · ${grant.folder}</span></span
                    >
                </label>`,
        )}
    </fieldset>`;
}

function DelegatedFolders({ html, SwitchLine, delegatedAuto, updateDelegated, saving }) {
    if (!delegatedAuto) {
        return null;
    }

    return html`
        <${SwitchLine}
            label="Autonomous Host delegation"
            info="Only verified work from Om to an allowed Host bot, within an explicitly allowed folder and an idle watchdog or time limit of 1–60 minutes. Groups always ask."
            on=${delegatedAuto.enabled}
            disabled=${saving}
            onChange=${(enabled) => updateDelegated({ enabled })}
        />
        <label class="setting wrap">
            <span class="grow small">Allowed bot IDs or agent file names (comma-separated)</span>
            <input
                value=${delegatedAuto.bots.join(", ")}
                disabled=${saving}
                onChange=${(e) =>
                    updateDelegated({
                        bots: e.currentTarget.value
                            .split(",")
                            .map((id) => id.trim())
                            .filter(Boolean),
                    })}
            />
        </label>
        <label class="setting wrap">
            <span class="grow small">
                Allowed starting folders (absolute paths, one per line)<br />
                Sandbox off? Editing modes can write outside these folders.
            </span>
            <textarea
                rows="3"
                value=${delegatedAuto.allowedFolders.join("\n")}
                disabled=${saving}
                onChange=${(e) =>
                    updateDelegated({
                        allowedFolders: e.currentTarget.value
                            .split("\n")
                            .map((path) => path.trim())
                            .filter(Boolean),
                    })}
            ></textarea>
        </label>
        <label class="setting wrap">
            <span class="grow small"
                >Max autonomous starts, resumes and steers per owner request</span
            >
            <input
                class="agy-number"
                type="number"
                min="1"
                max="10"
                disabled=${saving}
                value=${delegatedAuto.maxRunsPerRoot}
                onChange=${(e) => updateDelegated({ maxRunsPerRoot: Number(e.currentTarget.value) })}
            />
        </label>
    `;
}

function parseMinutesInput(text, max, fallback) {
    const parsed = Number(text);
    const valid = text.trim() !== "" && Number.isFinite(parsed) && parsed >= 0 && parsed <= max;

    return { valid, value: valid ? Math.round(parsed) : fallback };
}

function timeoutValidationError(limit, idle) {
    if (!limit.valid) {
        return "Time limit must be a number between 0 and 1440 minutes.";
    }

    if (!idle.valid) {
        return "Idle watchdog must be a number between 0 and 120 minutes.";
    }

    return null;
}

function timeoutPatch(limit, savedLimit, idle, savedIdle) {
    return {
        ...(limit.valid && limit.value !== savedLimit ? { timeLimitMinutes: limit.value } : {}),
        ...(idle.valid && idle.value !== savedIdle ? { idleTimeoutMinutes: idle.value } : {}),
    };
}

function timeoutStrings(current) {
    return {
        time: String(current?.timeLimitMinutes ?? 0),
        idle: String(current?.idleTimeoutMinutes ?? 20),
    };
}

function TimeoutFields({
    html,
    idleTimeoutMinutes,
    setIdleTimeoutMinutes,
    timeLimitMinutes,
    setTimeLimitMinutes,
    saving,
    onEdit,
}) {
    return html`
        <div class="setting wrap">
            <div class="grow">
                <label class="small" for="agy-idle-input">Idle watchdog (minutes)</label>
                <div class="muted small">
                    Stops a run with no output for this long (1–120; 0 = off).
                </div>
            </div>
            <input
                id="agy-idle-input"
                class="agy-number"
                type="number"
                min="0"
                max="120"
                disabled=${saving}
                value=${idleTimeoutMinutes}
                onInput=${(event) => {
                    setIdleTimeoutMinutes(event.currentTarget.value);
                    onEdit();
                }}
            />
        </div>
        <div class="setting wrap">
            <div class="grow">
                <label class="small" for="agy-limit-input">Time limit (minutes, 0 = none)</label>
                <div class="muted small">
                    Passed to <span class="mono">--print-timeout</span>. 0 means no limit.
                </div>
            </div>
            <input
                id="agy-limit-input"
                class="agy-number"
                type="number"
                min="0"
                max="1440"
                disabled=${saving}
                value=${timeLimitMinutes}
                onInput=${(event) => {
                    setTimeLimitMinutes(event.currentTarget.value);
                    onEdit();
                }}
            />
        </div>
    `;
}

export default function setup(nadi) {
    const { html, useEffect, useState, Loader, SwitchLine } = nadi;

    if (nadi.me()?.role !== "owner") {
        return;
    }

    if (typeof nadi.toolCall === "function") {
        nadi.toolCall({
            tool: "antigravity",
            icon: "pulse",
            label: (args) => {
                if (args.action === "start") {
                    return args.resume ? "continue antigravity" : "antigravity";
                }

                if (args.action === "steer") {
                    return "steer antigravity";
                }

                if (args.action === "output") {
                    return "read antigravity";
                }

                if (args.action === "stop") {
                    return "stop antigravity";
                }

                if (args.action === "list") {
                    return "list antigravity runs";
                }

                return "antigravity";
            },
            subject: (args) => {
                if (args.action === "start") {
                    const task = oneLine(args.task, 100);
                    const prefix = args.folder ? `${oneLine(args.folder, 30)} · ` : "";

                    return `${prefix}${task}`;
                }

                if (args.action === "steer") {
                    const id = oneLine(args.id, 24);
                    const msg = oneLine(args.message, 80);

                    return id && msg ? `${id} · ${msg}` : id || msg;
                }

                if (args.action === "output" || args.action === "stop") {
                    return oneLine(args.id, 24);
                }

                return "";
            },
            summary: (args) => {
                if (args.action === "start") {
                    return {
                        verb: args.resume ? "continued" : "started",
                        noun: "Antigravity run",
                    };
                }

                if (args.action === "steer") {
                    return { verb: "steered", noun: "Antigravity run", by: "id" };
                }

                if (args.action === "output") {
                    return { verb: "read", noun: "Antigravity run", by: "id" };
                }

                if (args.action === "stop") {
                    return { verb: "stopped", noun: "Antigravity run", by: "id" };
                }

                return { verb: "listed Antigravity runs" };
            },
        });
    }

    function AntigravitySettingsPage() {
        const [savedSettings, setSavedSettings] = useState(null);
        const [catalog, setCatalog] = useState(null);
        const [agentCatalog, setAgentCatalog] = useState(null);
        const [loadingCatalog, setLoadingCatalog] = useState(false);

        const [binary, setBinary] = useState("");
        const [mode, setMode] = useState("plan");
        const [sandbox, setSandbox] = useState(true);
        const [approve, setApprove] = useState("ask");
        const [delegatedAuto, setDelegatedAuto] = useState(null);
        const [revoked, setRevoked] = useState([]);

        const updateDelegated = (patch) => {
            setDelegatedAuto((current) => ({ ...current, ...patch }));
            setSaved(false);
        };

        const [familyChoice, setFamilyChoice] = useState("");
        const [variantId, setVariantId] = useState("");
        const [customModel, setCustomModel] = useState("");
        const [effort, setEffort] = useState("");
        const [agentChoice, setAgentChoice] = useState("");
        const [customAgent, setCustomAgent] = useState("");
        const [worker, setWorker] = useState(false);
        const [autoCompact, setAutoCompact] = useState("");
        const [timeLimitMinutes, setTimeLimitMinutes] = useState("0");
        const [idleTimeoutMinutes, setIdleTimeoutMinutes] = useState("20");

        const [saving, setSaving] = useState(false);
        const [saved, setSaved] = useState(false);
        const [error, setError] = useState(null);

        const sessionId = nadi.conversationId();
        const [runs, setRuns] = useState([]);
        const [stoppingId, setStoppingId] = useState(null);

        const syncForm = (current, models, agents) => {
            const currentModel = String(current?.model ?? "").trim();
            const currentAgent = String(current?.agent ?? "").trim();
            const matched = models.find((item) => item.id === currentModel);
            const timeouts = timeoutStrings(current);

            setBinary(String(current?.binary ?? ""));
            setMode(String(current?.mode ?? "plan"));
            setSandbox(current?.sandbox !== false);
            setApprove(current?.approve === "auto" ? "auto" : "ask");
            setDelegatedAuto(current?.delegatedAuto ?? null);
            setRevoked([]);

            if (currentModel === "") {
                setFamilyChoice("");
                setVariantId("");
                setCustomModel("");
            } else if (matched !== undefined) {
                setFamilyChoice(matched.family || matched.label || matched.id);
                setVariantId(matched.id);
                setCustomModel("");
            } else {
                setFamilyChoice(CUSTOM);
                setVariantId("");
                setCustomModel(currentModel);
            }

            setEffort(String(current?.effort ?? ""));

            if (currentAgent === "") {
                setAgentChoice("");
                setCustomAgent("");
            } else if (agents.some((item) => item.id === currentAgent)) {
                setAgentChoice(currentAgent);
                setCustomAgent("");
            } else {
                setAgentChoice(CUSTOM);
                setCustomAgent(currentAgent);
            }

            setWorker(current?.worker === true);
            setAutoCompact(String(current?.autoCompact ?? ""));
            setTimeLimitMinutes(timeouts.time);
            setIdleTimeoutMinutes(timeouts.idle);
        };

        const loadCatalogs = async (refresh, signal) => {
            setLoadingCatalog(true);

            try {
                const suffix = refresh ? "?refresh=1" : "";
                const [nextModels, nextAgents] = await Promise.all([
                    nadi.api(`models${suffix}`, undefined, { signal }).catch((failure) => ({
                        models: [],
                        binary: "",
                        error: failure?.message ?? String(failure),
                    })),
                    nadi.api(`agents${suffix}`, undefined, { signal }).catch((failure) => ({
                        agents: [],
                        binary: "",
                        error: failure?.message ?? String(failure),
                    })),
                ]);

                if (!signal?.aborted) {
                    setCatalog(nextModels);
                    setAgentCatalog(nextAgents);
                }

                return { models: nextModels, agents: nextAgents };
            } finally {
                if (!signal?.aborted) {
                    setLoadingCatalog(false);
                }
            }
        };

        const fetchRuns = async (targetSession, signal) => {
            if (!targetSession) {
                setRuns([]);

                return;
            }

            try {
                const answer = await nadi.api(
                    `runs/${encodeURIComponent(String(targetSession))}`,
                    undefined,
                    { signal },
                );

                if (!signal?.aborted) {
                    setRuns(Array.isArray(answer?.runs) ? answer.runs : []);
                }
            } catch {
                // Off-Host session or server restarting; leave runs empty/unchanged.
            }
        };

        useEffect(() => {
            const stop = new AbortController();

            Promise.all([
                nadi.api("settings", undefined, { signal: stop.signal }),
                loadCatalogs(false, stop.signal),
            ]).then(
                ([shown, loaded]) => {
                    if (stop.signal.aborted) {
                        return;
                    }

                    setSavedSettings(shown);
                    syncForm(shown, loaded.models?.models ?? [], loaded.agents?.agents ?? []);
                },
                (failure) => {
                    if (!stop.signal.aborted) {
                        setError(failure?.message ?? String(failure));
                    }
                },
            );

            return () => stop.abort();
        }, []);

        useEffect(() => {
            if (!sessionId) {
                setRuns([]);

                return undefined;
            }

            const stop = new AbortController();
            let timer = null;

            const poll = async () => {
                await fetchRuns(sessionId, stop.signal);

                if (!stop.signal.aborted) {
                    timer = setTimeout(() => {
                        if (!document.hidden) {
                            void poll();
                        } else {
                            timer = setTimeout(() => void poll(), 10_000);
                        }
                    }, 4_000);
                }
            };

            void poll();

            return () => {
                stop.abort();

                if (timer !== null) {
                    clearTimeout(timer);
                }
            };
        }, [sessionId]);

        if (savedSettings === null) {
            return html`<${Loader} label="Antigravity" />`;
        }

        const models = catalog?.models ?? [];
        const agents = agentCatalog?.agents ?? [];
        const groups = groupModels(models);
        const activeGroup = groups.find((group) => group.family === familyChoice);
        const effectiveModel =
            familyChoice === ""
                ? ""
                : familyChoice === CUSTOM
                  ? customModel.trim()
                  : variantId || activeGroup?.items[0]?.id || "";
        const effectiveAgent =
            agentChoice === "" ? "" : agentChoice === CUSTOM ? customAgent.trim() : agentChoice;
        const baked = hasBakedEffort(effectiveModel, models);
        const limit = parseMinutesInput(timeLimitMinutes, 1440, savedSettings.timeLimitMinutes);
        const savedIdle = savedSettings.idleTimeoutMinutes ?? 20;
        const idle = parseMinutesInput(idleTimeoutMinutes, 120, savedIdle);
        const validLimits = limit.valid && idle.valid;
        const delegatedDirty =
            delegatedAuto !== null &&
            JSON.stringify(delegatedAuto) !== JSON.stringify(savedSettings.delegatedAuto ?? null);
        const dirty =
            binary.trim() !== savedSettings.binary ||
            mode !== savedSettings.mode ||
            sandbox !== savedSettings.sandbox ||
            approve !== savedSettings.approve ||
            delegatedDirty ||
            revoked.length > 0 ||
            effectiveModel !== savedSettings.model ||
            (!baked && effort !== savedSettings.effort) ||
            effectiveAgent !== (savedSettings.agent ?? "") ||
            worker !== (savedSettings.worker === true) ||
            autoCompact.trim() !== (savedSettings.autoCompact ?? "") ||
            (limit.valid && limit.value !== savedSettings.timeLimitMinutes) ||
            (idle.valid && idle.value !== savedIdle);
        const selectedMeta = models.find((item) => item.id === effectiveModel);

        const onRefresh = async () => {
            setSaved(false);
            const loaded = await loadCatalogs(true);
            const nextModels = loaded.models?.models ?? [];

            if (effectiveModel !== "") {
                const matched = nextModels.find((item) => item.id === effectiveModel);

                if (matched !== undefined) {
                    setFamilyChoice(matched.family || matched.label || matched.id);
                    setVariantId(matched.id);
                    setCustomModel("");
                }
            }
        };

        const onFamilyChange = (nextFamily) => {
            setFamilyChoice(nextFamily);
            setSaved(false);

            if (nextFamily === "" || nextFamily === CUSTOM) {
                setVariantId("");

                if (nextFamily === CUSTOM && customModel === "" && savedSettings.model !== "") {
                    setCustomModel(savedSettings.model);
                }

                return;
            }

            const group = groups.find((entry) => entry.family === nextFamily);

            if (group !== undefined && group.items.length > 0) {
                const preferred =
                    group.items.find((item) => item.variant.toLowerCase() === "high") ??
                    group.items.find((item) => item.variant.toLowerCase() === "medium") ??
                    group.items[0];

                setVariantId(preferred.id);
            }
        };

        const onSave = async () => {
            const timeoutError = timeoutValidationError(limit, idle);

            if (timeoutError !== null) {
                setError(timeoutError);

                return;
            }

            setSaving(true);
            setError(null);
            setSaved(false);

            try {
                const binaryChanged = binary.trim() !== savedSettings.binary;
                const patch = {
                    binary: binary.trim(),
                    mode,
                    sandbox,
                    approve,
                    ...(delegatedDirty ? { delegatedAuto } : {}),
                    ...(revoked.length ? { revokeHostFolders: revoked } : {}),
                    model: effectiveModel,
                    ...(baked ? {} : { effort }),
                    agent: effectiveAgent,
                    worker,
                    autoCompact: autoCompact.trim(),
                    ...timeoutPatch(limit, savedSettings.timeLimitMinutes, idle, savedIdle),
                };
                const updated = await nadi.api("settings", patch, { method: "PATCH" });

                setSavedSettings(updated);
                const loaded = binaryChanged ? await loadCatalogs(true) : null;

                syncForm(
                    updated,
                    loaded?.models?.models ?? models,
                    loaded?.agents?.agents ?? agents,
                );
                setSaved(true);
            } catch (failure) {
                setError(failure?.message ?? String(failure));
            } finally {
                setSaving(false);
            }
        };

        const onStopRun = async (runId) => {
            if (!sessionId) {
                return;
            }

            setStoppingId(runId);

            try {
                await nadi.api(
                    `runs/${encodeURIComponent(String(sessionId))}/${encodeURIComponent(runId)}/stop`,
                    {},
                    { method: "POST" },
                );
                await fetchRuns(sessionId);
            } catch (failure) {
                setError(failure?.message ?? String(failure));
            } finally {
                setStoppingId(null);
            }
        };

        const showAgentRow =
            agents.length > 0 || (savedSettings.agent ?? "") !== "" || agentChoice !== "";

        return html`<div class="agy-sheet">
            <p class="small">
                Configure your local <span class="mono">agy</span> CLI when Nadi delegates a whole
                task to Antigravity as a durable Host background subagent. Runs only on direct
                private owner turns using your own Antigravity sign-in.
            </p>
            <div class="setting wrap">
                <div class="grow">
                    <label class="small" for="agy-family-select">Model</label>
                    <div class="muted small">
                        Listed directly from <span class="mono">agy models</span> using your own
                        Antigravity sign-in.
                    </div>
                </div>
                <div class="agy-row">
                    <select
                        id="agy-family-select"
                        disabled=${saving}
                        value=${familyChoice}
                        onChange=${(event) => onFamilyChange(event.currentTarget.value)}
                    >
                        <option value="">Antigravity's default</option>
                        ${groups.map(
                            (group) => html`<option value=${group.family}>${group.family}</option>`,
                        )}
                        <option value=${CUSTOM}>Custom model slug…</option>
                    </select>
                    <button
                        class="button small"
                        disabled=${loadingCatalog || saving}
                        onClick=${onRefresh}
                    >
                        ${loadingCatalog ? "Refreshing…" : "Refresh"}
                    </button>
                </div>
            </div>
            ${
                activeGroup &&
                activeGroup.items.length > 1 &&
                html`<div class="setting wrap">
                    <div class="grow">
                        <label class="small" for="agy-variant-select">
                            ${activeGroup.orchestrator ? "Planner variant" : "Thinking level"}
                        </label>
                    </div>
                    <select
                        id="agy-variant-select"
                        disabled=${saving}
                        value=${variantId}
                        onChange=${(event) => {
                            setVariantId(event.currentTarget.value);
                            setSaved(false);
                        }}
                    >
                        ${activeGroup.items.map(
                            (item) =>
                                html`<option value=${item.id}>
                                    ${item.variant || item.label}
                                </option>`,
                        )}
                    </select>
                </div>`
            }
            ${
                familyChoice === CUSTOM &&
                html`<div class="setting wrap">
                    <div class="grow">
                        <label class="small" for="agy-model-custom">Custom model slug</label>
                        <div class="muted small">
                            Passed verbatim to <span class="mono">--model</span>.
                        </div>
                    </div>
                    <div class="agy-row">
                        <input
                            id="agy-model-custom"
                            type="text"
                            autocomplete="off"
                            disabled=${saving}
                            placeholder="e.g. gemini-4-neon-high"
                            value=${customModel}
                            onInput=${(event) => {
                                setCustomModel(event.currentTarget.value);
                                setSaved(false);
                            }}
                        />
                    </div>
                </div>`
            }
            ${
                selectedMeta &&
                html`<div class="muted small">
                    CLI slug: <span class="mono">${selectedMeta.id}</span>
                </div>`
            }
            ${
                catalog?.error &&
                html`<div class="error-box small">
                    Could not load models from agy: ${catalog.error}
                </div>`
            }
            ${
                !baked &&
                html`<div class="setting wrap">
                    <div class="grow">
                        <label class="small" for="agy-effort-select">Reasoning effort</label>
                        <div class="muted small">
                            Passed to <span class="mono">--effort</span> when not using
                            Antigravity's default.
                        </div>
                    </div>
                    <select
                        id="agy-effort-select"
                        disabled=${saving}
                        value=${effort}
                        onChange=${(event) => {
                            setEffort(event.currentTarget.value);
                            setSaved(false);
                        }}
                    >
                        ${EFFORTS.map(
                            (item) => html`<option value=${item.value}>${item.label}</option>`,
                        )}
                    </select>
                </div>`
            }
            <${SwitchLine}
                label="Pi's worker agent (pi-worker)"
                info="Installs pi-worker in ~/.gemini/config/agents and uses it when Custom agent is empty (enables structured reports and mid-run steering)."
                on=${worker}
                disabled=${saving}
                onChange=${(checked) => {
                    setWorker(checked);
                    setSaved(false);
                }}
            />
            ${
                showAgentRow &&
                html`<div class="setting wrap">
                    <div class="grow">
                        <label class="small" for="agy-agent-select">Custom agent</label>
                        <div class="muted small">
                            Empty uses Pi's worker agent when enabled, or Antigravity's default
                            agent.
                        </div>
                    </div>
                    <div class="agy-row">
                        <select
                            id="agy-agent-select"
                            disabled=${saving}
                            value=${agentChoice}
                            onChange=${(event) => {
                                const next = event.currentTarget.value;

                                setAgentChoice(next);
                                setSaved(false);

                                if (
                                    next === CUSTOM &&
                                    customAgent === "" &&
                                    (savedSettings.agent ?? "") !== ""
                                ) {
                                    setCustomAgent(savedSettings.agent);
                                }
                            }}
                        >
                            <option value="">Antigravity's default agent</option>
                            ${agents.map(
                                (item) =>
                                    html`<option value=${item.id}>
                                        ${item.description ? `${item.id} — ${item.description}` : item.id}
                                    </option>`,
                            )}
                            <option value=${CUSTOM}>Custom agent name…</option>
                        </select>
                        ${
                            agentChoice === CUSTOM &&
                            html`<input
                                type="text"
                                autocomplete="off"
                                disabled=${saving}
                                placeholder="Agent name"
                                value=${customAgent}
                                onInput=${(event) => {
                                    setCustomAgent(event.currentTarget.value);
                                    setSaved(false);
                                }}
                            />`
                        }
                    </div>
                </div>`
            }
            <div class="agy-section">
                <div class="small">Guardrails</div>
                <div class="setting wrap">
                    <div class="grow">
                        <label class="small" for="agy-mode-select">Permission mode</label>
                        <div class="muted small">
                            What Antigravity may do without interactive prompts. Plan (default) only
                            reads and plans. Models cannot change this.
                        </div>
                    </div>
                    <select
                        id="agy-mode-select"
                        disabled=${saving}
                        value=${mode}
                        onChange=${(event) => {
                            setMode(event.currentTarget.value);
                            setSaved(false);
                        }}
                    >
                        ${MODES.map((item) => html`<option value=${item.value}>${item.label}</option>`)}
                    </select>
                </div>
                <${SwitchLine}
                    label="Antigravity's sandbox (--sandbox)"
                    info="Enable agy's built-in terminal restrictions. Recommended on."
                    on=${sandbox}
                    disabled=${saving}
                    onChange=${(checked) => {
                        setSandbox(checked);
                        setSaved(false);
                    }}
                />
                <div class="setting wrap">
                    <div class="grow">
                        <label class="small" for="agy-approve-select">Approval</label>
                        <div class="muted small">
                            Applies inside the workspace. External folders need owner approval
                            unless remembered for this bot. Groups always ask.
                        </div>
                    </div>
                    <select
                        id="agy-approve-select"
                        disabled=${saving}
                        value=${approve}
                        onChange=${(event) => {
                            setApprove(event.currentTarget.value);
                            setSaved(false);
                        }}
                    >
                        ${APPROVALS.map(
                            (item) => html`<option value=${item.value}>${item.label}</option>`,
                        )}
                    </select>
                </div>
                <${HostFolders}
                    html=${html}
                    grants=${savedSettings.hostFolders}
                    ...${{ revoked, setRevoked, saving }}
                />
                <${DelegatedFolders}
                    ...${{ html, SwitchLine, delegatedAuto, updateDelegated, saving }}
                />
                <${TimeoutFields}
                    ...${{
                        html,
                        idleTimeoutMinutes,
                        setIdleTimeoutMinutes,
                        timeLimitMinutes,
                        setTimeLimitMinutes,
                        saving,
                        onEdit: () => setSaved(false),
                    }}
                />
                <div class="setting wrap">
                    <div class="grow">
                        <label class="small" for="agy-compact-input">Auto-compact threshold</label>
                        <div class="muted small">
                            Token count (≥100K, e.g. 250K) or percentage (≥20%, e.g. 40%). Empty
                            uses agy's default.
                        </div>
                    </div>
                    <input
                        id="agy-compact-input"
                        class="agy-number"
                        type="text"
                        autocomplete="off"
                        disabled=${saving}
                        placeholder="Default"
                        value=${autoCompact}
                        onInput=${(event) => {
                            setAutoCompact(event.currentTarget.value);
                            setSaved(false);
                        }}
                    />
                </div>
                <div class="setting wrap">
                    <div class="grow">
                        <label class="small" for="agy-binary-input">Path to agy</label>
                        <div class="muted small">
                            Absolute path to the unmodified <span class="mono">agy</span> binary.
                            Empty: use the first <span class="mono">agy</span> on PATH.
                        </div>
                    </div>
                    <div class="agy-row">
                        <input
                            id="agy-binary-input"
                            type="text"
                            autocomplete="off"
                            disabled=${saving}
                            placeholder="First agy on PATH"
                            value=${binary}
                            onInput=${(event) => {
                                setBinary(event.currentTarget.value);
                                setSaved(false);
                            }}
                        />
                    </div>
                </div>
            </div>
            ${error && html`<div class="error-box small">${error}</div>`}
            <div class="agy-actions">
                <button
                    class="button small primary"
                    disabled=${saving || !dirty || !validLimits}
                    onClick=${onSave}
                >
                    ${saving ? "Saving…" : "Save"}
                </button>
                ${saved && !dirty && html`<span class="small muted">Saved.</span>`}
            </div>
            ${
                sessionId &&
                runs.length > 0 &&
                html`<div class="agy-section">
                    <div class="agy-section-head">
                        <span class="small">Runs in this session</span>
                        <button class="button small" onClick=${() => void fetchRuns(sessionId)}>
                            Refresh
                        </button>
                    </div>
                    <div class="agy-runs">
                        ${runs.map((run) => {
                            const active = run.status === "running" || run.status === "starting";
                            const elapsed = formatAge((run.endedAt ?? Date.now()) - run.startedAt);
                            const badgeClass = active
                                ? "agy-badge agy-badge-running"
                                : run.resultStatus === "ERROR" || run.status === "failed"
                                  ? "agy-badge agy-badge-err"
                                  : "agy-badge agy-badge-ok";

                            return html`<div class="agy-run" key=${run.id}>
                                <div class="agy-run-head">
                                    <div class="agy-run-meta">
                                        <span class="mono small">${run.id}</span>
                                        <span class=${badgeClass}>
                                            ${run.resultStatus || run.outcome}
                                        </span>
                                        <span class="muted small">${elapsed}</span>
                                        ${
                                            run.model &&
                                            html`<span class="muted small">${run.model}</span>`
                                        }
                                    </div>
                                    <div class="agy-row">
                                        <button
                                            class="button small"
                                            onClick=${() =>
                                                nadi.openSheet("run", {
                                                    session: sessionId,
                                                    id: run.id,
                                                    focus: active ? undefined : "report",
                                                })}
                                        >
                                            ${active ? "Watch" : "Open"}
                                        </button>
                                        ${
                                            active &&
                                            html`<button
                                                class="button small"
                                                disabled=${stoppingId === run.id}
                                                onClick=${() => void onStopRun(run.id)}
                                            >
                                                ${stoppingId === run.id ? "Stopping…" : "Stop"}
                                            </button>`
                                        }
                                    </div>
                                </div>
                                ${
                                    (run.activeStep || run.lastTool || run.toolCount > 0) &&
                                    html`<div class="muted small">
                                        ${
                                            run.activeStep
                                                ? `Now: ${run.activeStep}`
                                                : `${run.toolCount} ${run.toolCount === 1 ? "tool" : "tools"}${run.lastTool ? ` · last: ${run.lastTool}` : ""}`
                                        }
                                    </div>`
                                }
                                ${
                                    run.error &&
                                    html`<div class="small" style="color: var(--err)">
                                        ${run.error}
                                    </div>`
                                }
                                ${
                                    run.conversationId &&
                                    html`<div class="muted small mono">
                                        conversation ${run.conversationId}
                                    </div>`
                                }
                            </div>`;
                        })}
                    </div>
                </div>`
            }
        </div>`;
    }

    const RunView = createRunView(nadi);

    // The run viewer: the app opens it from a run's row in Background, the tool's card, and the message when it ends.
    function RunSheet({ session, id, focus }) {
        const conversation = Number(session ?? nadi.conversationId());

        if (!Number.isInteger(conversation) || conversation <= 0 || typeof id !== "string") {
            return html`<p class="muted small">There is no run to show.</p>`;
        }

        return html`<${RunView}
            key=${`${conversation}:${id}`}
            session=${conversation}
            id=${id}
            focus=${focus}
        />`;
    }

    nadi.style("style.css");
    nadi.settingsPage({
        id: "antigravity",
        label: "Antigravity",
        icon: "grid",
        about: "Configure the owner's local Antigravity CLI (agy) subagent tool.",
        component: AntigravitySettingsPage,
    });
    nadi.sheet({ id: "models", title: "Antigravity", component: AntigravitySettingsPage });
    nadi.sheet({ id: "run", title: "Antigravity run", component: RunSheet, wide: true });
    nadi.menu({
        id: "antigravity",
        label: "Antigravity",
        hint: "Model, guardrails, and runs",
        sheet: "models",
    });
    nadi.launcher({
        id: "antigravity",
        label: "Antigravity model & runs",
        detail: "Model, guardrails, and runs",
        icon: "pulse",
        keywords: ["antigravity", "agy", "model", "effort", "thinking", "runs"],
        sheet: "models",
    });
}
