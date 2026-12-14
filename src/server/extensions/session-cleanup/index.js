// Owner-only Session cleanup UI adapted to Nadi's nadiApi = 1 (Settings page, Menu, Launcher, Sheet).
export const nadiApi = 1;

/** Lucide's archive-x icon. */
const ICON_PATH =
    "M3 3h18v5H3z M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8 M9.5 12.5l5 5 M14.5 12.5l-5 5";
const AGES = [
    { days: 0, label: "Any age" },
    { days: 7, label: "7 days" },
    { days: 30, label: "30 days" },
    { days: 90, label: "90 days" },
];
const stays = (count) =>
    count === 1
        ? "Irreversible removal from Nadi (no in-app undo or restore): Stage 1 permanently removes it from the app and stops its live runs, background tasks, schedules, and watches. Its pocket.sqlite rows and unretained uploads stay on disk only until you schedule a restart database purge. Back up the data directory with Nadi stopped first if you might need it later."
        : "Irreversible removal from Nadi (no in-app undo or restore): Stage 1 permanently removes them from the app and stops their live runs, background tasks, schedules, and watches. Their pocket.sqlite rows and unretained uploads stay on disk only until you schedule a restart database purge. Back up the data directory with Nadi stopped first if you might need them later.";

function bytes(count) {
    if (count < 1024) {
        return `${count} B`;
    }

    const units = ["KB", "MB", "GB", "TB"];
    let value = count / 1024;
    let unit = 0;

    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }

    return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** Synchronous fallback: older servers report removal without confirming either drain status. */
function removalResult(outcomes) {
    const removed = outcomes.filter((outcome) => outcome.done);
    const stayed = outcomes.filter((outcome) => !outcome.done);
    const drainedCount = removed.filter((outcome) => outcome.drain === "complete").length;
    const pendingDrainCount = removed.filter((outcome) => outcome.drain === "pending").length;
    const parts = [`Removed ${plural(removed.length, "session")}.`];

    if (drainedCount > 0) {
        parts.push(`${drainedCount} with cleanup complete.`);
    }

    if (pendingDrainCount > 0) {
        parts.push(`${pendingDrainCount} with cleanup pending.`);
    }

    if (stayed.length > 0) {
        parts.push(`${stayed.length} stayed.`);
    }

    return {
        detail: parts.join(" "),
        failedCount: stayed.length,
        pendingDrainCount,
        firstError: stayed[0]?.why,
    };
}

/** Estimated space reclaimed after Stage 2 purge: clean worktree, unretained uploads, and database rows. */
function freed(plan) {
    return (
        (plan.worktree?.state === "clean" ? plan.worktree.bytes : 0) +
        (plan.uploads.removableBytes ?? (plan.uploads.kept ? 0 : plan.uploads.bytes)) +
        (plan.dbBytes ?? 0)
    );
}

/** What removing these sessions stops, in one line; "" for nothing. */
function endsLine(plans) {
    const sum = (key) => plans.reduce((total, plan) => total + Number(plan.ends[key]), 0);
    const parts = [
        [sum("schedules"), "schedule"],
        [sum("prWatch"), "PR watch", "PR watches"],
        [sum("hooks"), "webhook"],
        [sum("repoWatches"), "repository watch", "repository watches"],
        [sum("background"), "background task"],
    ]
        .filter(([count]) => count > 0)
        .map(([count, one, many]) => plural(count, one, many));

    return parts.length === 0 ? "" : `These stop too: ${parts.join(", ")}.`;
}

const WORKTREE_STAYS = {
    changes: "it has uncommitted changes",
    shared: "another session works in it",
    busy: "Pi works in it now",
    ignored: "it has git-ignored files",
};

export default function setup(nadi) {
    const { html, useEffect, useState } = nadi;

    /** Loaded as the view opens, and again when `body` or `round` changes. */
    function usePlan(body, round = 0) {
        const [state, setState] = useState({ loading: true });
        const key = `${JSON.stringify(body)} ${round}`;

        useEffect(() => {
            let live = true;

            setState({ loading: true });
            nadi.api("plan", body)
                .then(
                    (answer) =>
                        live &&
                        setState({
                            plans: answer.sessions,
                            storage: answer.storage,
                            job: answer.job ?? null,
                        }),
                )
                .catch((failure) => live && setState({ error: failure.message }));

            return () => {
                live = false;
            };
        }, [key]);

        return state;
    }

    function Stays({ plans }) {
        if (plans.length === 0) {
            return null;
        }

        return html`<details class="cleanup-stays">
            <summary>
                ${plural(plans.length, "session")} ${plans.length === 1 ? "stays" : "stay"}
            </summary>
            <ul>
                ${plans.map(
                    (plan) =>
                        html`<li key=${plan.id}>
                            <span class="cleanup-title">${plan.title}</span>
                            <span class="muted small">${plan.blocked}</span>
                        </li>`,
                )}
            </ul>
        </details>`;
    }

    const isRunningJob = (job) => Boolean(job && job.phase !== "done" && job.phase !== "failed");

    function notifyRemoval({ detail, failedCount, pendingDrainCount, firstError }) {
        const stayedReason =
            failedCount > 0 && firstError ? ` Reason for staying: ${firstError}` : "";

        nadi.notify(
            failedCount > 0 || pendingDrainCount > 0 ? "warning" : "info",
            detail + stayedReason,
        );
    }

    function JobProgress({ initialJob, close, onFinish }) {
        const [job, setJob] = useState(initialJob);

        useEffect(() => {
            if (!isRunningJob(job)) {
                return;
            }

            let live = true;
            let timer;

            const poll = async () => {
                try {
                    const { job: next } = await nadi.api("job");

                    if (!live) {
                        return;
                    }

                    if (!next) {
                        onFinish?.();

                        return;
                    }

                    setJob(next);

                    if (next.phase === "done") {
                        notifyRemoval(next);
                        onFinish?.();

                        return;
                    }

                    if (next.phase === "failed") {
                        return;
                    }
                } catch {
                    // Tolerate transient network hiccups; keep polling.
                }

                if (live) {
                    timer = setTimeout(poll, 600);
                }
            };

            timer = setTimeout(poll, 400);

            return () => {
                live = false;
                clearTimeout(timer);
            };
        }, [job?.id, job?.phase]);

        const determinate = job.phase === "removing" && job.total > 0;
        const pct = determinate ? Math.min(100, Math.round((job.completed / job.total) * 100)) : 0;

        return html`<div class="cleanup-sheet">
            <div class="cleanup-progress">
                <strong>
                    ${job.phase === "failed" ? "Cleanup failed" : "Removing archived sessions…"}
                </strong>
                <p class="muted small">${job.detail}</p>
                ${
                    job.phase !== "failed" &&
                    html`<div
                        class=${`cleanup-bar${determinate ? "" : " indeterminate"}`}
                        role="progressbar"
                        aria-valuemin="0"
                        aria-valuemax="100"
                        aria-valuenow=${determinate ? pct : undefined}
                    >
                        <div
                            class="cleanup-bar-fill"
                            style=${determinate ? `width: ${pct}%` : undefined}
                        ></div>
                    </div>`
                }
                ${
                    job.total > 0 &&
                    html`<p class="muted small">${`${job.completed} / ${job.total} sessions`}</p>`
                }
                ${
                    job.phase === "failed"
                        ? html`<div class="error-box">${job.error ?? "Cleanup failed."}</div>`
                        : html`<p class="muted small">
                              Cleanup runs on the server. You can close this window and come back
                              anytime.
                          </p>`
                }
            </div>
            ${
                close &&
                html`<div class="cleanup-buttons">
                    <button class="button" onClick=${job.phase === "failed" ? onFinish : close}>
                        ${job.phase === "failed" ? "Back" : "Close"}
                    </button>
                </div>`
            }
        </div>`;
    }

    function RemoveConfirm({ plans, bulk = false, close, onDone }) {
        const going = plans.filter((plan) => plan.blocked === undefined);
        const staying = plans.filter((plan) => plan.blocked !== undefined);
        const [working, setWorking] = useState(false);
        const [job, setJob] = useState(null);
        const [error, setError] = useState(null);
        const size = going.reduce((total, plan) => total + freed(plan), 0);
        const ends = endsLine(going);
        const kept = going.filter((plan) => plan.uploads.kept).length;

        if (job !== null) {
            return html`<${JobProgress}
                initialJob=${job}
                close=${close}
                onFinish=${() => {
                    onDone?.();
                    close?.();
                }}
            />`;
        }

        const remove = async () => {
            setWorking(true);
            setError(null);

            try {
                const answer = await nadi.api("remove", {
                    ids: going.map((plan) => plan.id),
                    async: true,
                    bulk,
                });

                if (answer.job) {
                    setJob(answer.job);

                    return;
                }

                notifyRemoval(removalResult(answer.outcomes ?? []));
                onDone?.();
                close?.();
            } catch (failure) {
                setError(failure.message);
                setWorking(false);
            }
        };

        return html`<div class="cleanup-sheet">
            ${
                going.length === 0
                    ? html`<p>Nothing can be removed now.</p>`
                    : html`<p>
                              <strong>
                                  ${going.length === 1 ? "1 session leaves" : `${going.length} sessions leave`}
                              </strong>
                              ${` the app (about `}
                              <strong>${bytes(size)}</strong>
                              ${" reclaimable after Stage 2 purge on restart)."}
                          </p>
                          <p class="muted">${stays(going.length)}</p>
                          ${ends && html`<p class="muted small">${ends}</p>`}
                          ${
                              kept > 0 &&
                              html`<p class="muted small">
                                  ${`Some uploads from ${plural(kept, "session")} may still be needed by a surviving fork and stay on disk.`}
                              </p>`
                          }`
            }
            ${
                going.length > 0 &&
                going.length <= 12 &&
                html`<ul class="cleanup-list" aria-label="Sessions that leave">
                    ${going.map(
                        (plan) =>
                            html`<li key=${plan.id}>
                                <span class="cleanup-title">${plan.title}</span>
                                <span class="muted small">${bytes(freed(plan))}</span>
                            </li>`,
                    )}
                </ul>`
            }
            <${Stays} plans=${staying} />
            ${error && html`<div class="error-box">${error}</div>`}
            <div class="cleanup-buttons">
                <button class="button" onClick=${close}>Cancel</button>
                ${
                    going.length > 0 &&
                    html`<button class="button danger" disabled=${working} onClick=${remove}>
                        ${working ? "Removing…" : `Remove ${plural(going.length, "session")}`}
                    </button>`
                }
            </div>
        </div>`;
    }

    function CleanupView({ close }) {
        const [days, setDays] = useState(30);
        const [confirming, setConfirming] = useState(false);
        const [round, setRound] = useState(0);
        const state = usePlan({ olderThanDays: days }, round);
        const [working, setWorking] = useState(false);
        const [confirmCompact, setConfirmCompact] = useState(false);
        const [activeJob, setActiveJob] = useState(null);
        const [error, setError] = useState(null);

        const runningJob = activeJob ?? (isRunningJob(state.job) ? state.job : null);

        if (runningJob !== null) {
            return html`<${JobProgress}
                initialJob=${runningJob}
                close=${close}
                onFinish=${() => {
                    setActiveJob(null);
                    setWorking(false);
                    setRound(round + 1);
                }}
            />`;
        }

        if (confirming && state.plans !== undefined) {
            return html`<${RemoveConfirm}
                plans=${state.plans}
                bulk=${true}
                close=${() => setConfirming(false)}
                onDone=${() => setRound(round + 1)}
            />`;
        }

        const plans = state.plans ?? [];
        const worktrees = plans.filter((plan) => plan.worktree !== undefined);
        const clean = worktrees.filter((plan) => plan.worktree.state === "clean");
        const stuck = worktrees.filter((plan) => plan.worktree.state !== "clean");
        const going = plans.filter((plan) => plan.blocked === undefined);
        const worktreeBytes = clean.reduce((total, plan) => total + plan.worktree.bytes, 0);

        const cleanUp = async () => {
            setWorking(true);
            setError(null);

            try {
                const { outcomes } = await nadi.api("clean-up", {
                    ids: clean.map((plan) => plan.id),
                });
                const done = outcomes.filter((outcome) => outcome.done);

                nadi.notify(
                    "info",
                    `Removed ${plural(done.length, "worktree")}, ${bytes(
                        done.reduce((total, outcome) => total + (outcome.bytes ?? 0), 0),
                    )}.${done.length < outcomes.length ? ` ${plural(outcomes.length - done.length, "worktree")} stayed.` : ""}`,
                );
                setRound(round + 1);
            } catch (failure) {
                setError(failure.message);
            }

            setWorking(false);
        };

        const storage = state.storage;
        const lowSpace = Boolean(
            storage &&
            storage.availableBytes > 0 &&
            storage.estimatedCompactBytes > 0 &&
            storage.availableBytes < storage.estimatedCompactBytes,
        );

        const schedulePurge = async (compact) => {
            setConfirmCompact(false);
            setWorking(true);
            setError(null);

            try {
                const { scheduled } = await nadi.api("schedule-purge", { compact });

                nadi.notify(
                    "info",
                    `Scheduled database ${scheduled.compact ? "purge & compaction" : "purge"} for next restart (${plural(scheduled.sessions, "session")}). Restart the server from Settings → Restart server.`,
                );
                setRound(round + 1);
            } catch (failure) {
                setError(failure.message);
            }

            setWorking(false);
        };

        const cancelPurge = async () => {
            setWorking(true);
            setError(null);

            try {
                await nadi.api("cancel-purge", {});
                nadi.notify("info", "Cancelled scheduled database purge.");
                setRound(round + 1);
            } catch (failure) {
                setError(failure.message);
            }

            setWorking(false);
        };

        return html`<div class="cleanup-sheet">
            <div class="cleanup-age">
                <span class="muted small">Archived sessions (non-bot) not used for</span>
                <div class="segmented" role="group" aria-label="Not used for">
                    ${AGES.map(
                        (age) =>
                            html`<button
                                key=${age.days}
                                class=${days === age.days ? "on" : ""}
                                aria-pressed=${days === age.days}
                                onClick=${() => setDays(age.days)}
                            >
                                ${age.label}
                            </button>`,
                    )}
                </div>
            </div>
            ${state.loading && html`<p class="muted">Looking at archived sessions…</p>`}
            ${state.error !== undefined && html`<div class="error-box">${state.error}</div>`}
            ${
                state.plans !== undefined &&
                html`<p>
                    ${
                        plans.length === 0
                            ? "No archived sessions match."
                            : `${plural(plans.length, "archived session")} ${plans.length === 1 ? "matches" : "match"}.`
                    }
                </p>`
            }
            ${
                plans.length > 0 &&
                html`<section class="cleanup-part">
                        <h3>Worktrees</h3>
                        <p class="muted small">
                            ${
                                clean.length === 0
                                    ? "No worktree of these can go."
                                    : `${plural(clean.length, "worktree")} can go: ${bytes(worktreeBytes)}. Their branches, the sessions, and their transcripts stay.`
                            }
                            ${
                                stuck.length > 0 &&
                                ` ${plural(stuck.length, "worktree")} ${stuck.length === 1 ? "stays" : "stay"}: ${WORKTREE_STAYS[stuck[0].worktree.state]}${stuck.length > 1 ? ", or another reason" : ""}.`
                            }
                        </p>
                        <button
                            class="button"
                            disabled=${clean.length === 0 || working}
                            onClick=${cleanUp}
                        >
                            ${working ? "Removing…" : "Remove worktrees"}
                        </button>
                    </section>
                    <section class="cleanup-part">
                        <h3>Remove from app (Stage 1)</h3>
                        <p class="muted small">
                            ${
                                going.length === 0
                                    ? "No session of these can be removed now."
                                    : `Up to ${bytes(going.reduce((total, plan) => total + freed(plan), 0))} reclaimable after Stage 2 purge. ${stays(going.length)}`
                            }
                        </p>
                        <${Stays} plans=${plans.filter((plan) => plan.blocked !== undefined)} />
                        <button
                            class="button danger"
                            disabled=${going.length === 0 || working}
                            onClick=${() => setConfirming(true)}
                        >
                            ${`Remove ${plural(going.length, "session")}…`}
                        </button>
                    </section>`
            }
            ${
                storage !== undefined &&
                html`<section class="cleanup-part">
                    <h3>Database purge (Stage 2)</h3>
                    <p class="muted small">
                        ${`Database size: ${bytes(storage.fileBytes)}.`}
                        ${
                            storage.pendingPurge > 0
                                ? ` ${plural(storage.pendingPurge, "removed session")} waiting to be purged on restart.`
                                : ""
                        }
                        ${
                            storage.retainedByForks > 0
                                ? ` ${plural(storage.retainedByForks, "removed session")} kept for surviving forks.`
                                : ""
                        }
                        ${
                            storage.freeBytes > 0
                                ? ` ${bytes(storage.freeBytes)} of free pages can be compacted.`
                                : ""
                        }
                    </p>
                    ${
                        storage.lastPurge &&
                        html`<p class="muted small">
                            ${
                                storage.lastPurge.error
                                    ? `Last startup purge reported an error: ${storage.lastPurge.error}`
                                    : `Last startup purge: ${plural(storage.lastPurge.purgedSessions, "session")} purged${storage.lastPurge.skippedSessions > 0 ? `, ${storage.lastPurge.skippedSessions} skipped` : ""}${storage.lastPurge.freedBytes > 0 ? `, ${bytes(storage.lastPurge.freedBytes)} DB freed` : ""}${storage.lastPurge.fileBytesFreed > 0 ? `, ${bytes(storage.lastPurge.fileBytesFreed)} files freed` : ""}.`
                            }
                        </p>`
                    }
                    ${
                        storage.scheduledPurge
                            ? html`<p class="muted small">
                                      <strong>
                                          ${`Scheduled for next restart: ${plural(storage.scheduledPurge.sessions, "session")}${storage.scheduledPurge.compact ? " + database compaction (VACUUM)" : ""}.`}
                                      </strong>
                                      ${" Restart the server to run it safely before Pi Durable opens."}
                                  </p>
                                  <button class="button" disabled=${working} onClick=${cancelPurge}>
                                      Cancel scheduled purge
                                  </button>`
                            : html`${
                                  storage.largeDatabase &&
                                  html`<p class="muted small">
                                      ${`Compacting rewrites pocket.sqlite on restart, temporarily needs about ${bytes(storage.estimatedCompactBytes)} of free disk space${storage.availableBytes > 0 ? ` (${bytes(storage.availableBytes)} available)` : ""}, and delays startup while it runs. Purging without compacting is fast and lets SQLite reuse the freed space automatically.`}
                                  </p>`
                              }
                              ${
                                  lowSpace &&
                                  html`<p class="muted small">
                                      Not enough free disk space right now to run a full compaction
                                      safely.
                                  </p>`
                              }
                              ${
                                  confirmCompact
                                      ? html`<div class="cleanup-buttons">
                                            <button
                                                class="button"
                                                disabled=${working}
                                                onClick=${() => setConfirmCompact(false)}
                                            >
                                                Cancel
                                            </button>
                                            <button
                                                class="button danger"
                                                disabled=${working || lowSpace}
                                                onClick=${() => schedulePurge(true)}
                                            >
                                                Schedule compaction on restart
                                            </button>
                                        </div>`
                                      : html`<div class="cleanup-buttons">
                                            ${
                                                storage.pendingPurge > 0 &&
                                                html`<button
                                                    class="button"
                                                    disabled=${working}
                                                    onClick=${() => schedulePurge(false)}
                                                >
                                                    Purge on next restart
                                                </button>`
                                            }
                                            <button
                                                class="button"
                                                disabled=${working || lowSpace}
                                                onClick=${() =>
                                                    storage.largeDatabase
                                                        ? setConfirmCompact(true)
                                                        : schedulePurge(true)}
                                            >
                                                ${
                                                    storage.pendingPurge > 0
                                                        ? "Purge & compact on next restart"
                                                        : "Compact on next restart"
                                                }
                                            </button>
                                        </div>`
                              }`
                    }
                </section>`
            }
            ${error && html`<div class="error-box">${error}</div>`}
            ${
                close &&
                html`<div class="cleanup-buttons">
                    <button class="button" onClick=${close}>Done</button>
                </div>`
            }
        </div>`;
    }

    function CleanupSettingsPage() {
        return html`<${CleanupView} />`;
    }

    nadi.style("style.css");
    nadi.sheet({ id: "cleanup", title: "Clean up archived sessions", component: CleanupView });
    nadi.settingsPage({
        id: "session-cleanup",
        label: "Session cleanup",
        group: "Data",
        about: "Remove archived sessions and schedule safe startup SQLite purges.",
        iconPath: ICON_PATH,
        component: CleanupSettingsPage,
    });
    nadi.launcher({
        id: "cleanup",
        label: "Clean up archived sessions",
        iconPath: ICON_PATH,
        keywords: ["archive", "worktrees", "disk", "space", "remove", "sqlite", "purge"],
        sheet: "cleanup",
    });
    nadi.menu({ id: "cleanup", label: "Clean up archived sessions", sheet: "cleanup" });
}
