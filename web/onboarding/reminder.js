// Small clickable, dismissible "Finish setup" card and Om pending-placement notice above the composer.
import { useState } from "preact/hooks";
import { attempt, restartServer, store } from "../sessions/stream/store.js";
import { html, Icon } from "../shell/ui.js";
import {
    dismissOnboardingReminder,
    isUnrestrictedOwner,
    ONBOARDING_STEPS,
    openOnboardingFromReminder,
    placementLabel,
    saveOmPlacement,
    stepById,
    stepIndex,
} from "./state.js";

function placementHeadline(placement) {
    const current = placementLabel(placement.current);
    const pending = placementLabel(placement.pending);

    return placement.changeable
        ? `Om works on ${current} now · moves to ${pending} at the next restart`
        : `Om stays on ${current} · pending ${pending} move blocked`;
}

export function OmPlacementBanner({ placement, supervised, compact = false }) {
    const [busy, setBusy] = useState(null); // null | "cancel" | "restart"
    const [error, setError] = useState("");

    if (!placement?.pending || !placement.current) {
        return null;
    }

    const run = async (kind, fn, fallback) => {
        if (busy !== null) {
            return;
        }

        setBusy(kind);
        setError("");

        try {
            await fn();
        } catch (err) {
            setError(err?.message ?? fallback);
        } finally {
            setBusy(null);
        }
    };

    const notice = error || placement.reason || "";
    const keepLabel = `Keep ${placementLabel(placement.current)}`;

    return html`<aside
        class=${compact ? "onb-bg-bar" : "onb-reminder onb-placement"}
        aria-label="Om placement pending"
    >
        <div class="onb-placement-row">
            <span class=${compact ? "small muted" : "onb-reminder-title"}>
                ${placementHeadline(placement)}
            </span>
            <div class="onb-placement-actions">
                <button
                    type="button"
                    class="button small"
                    disabled=${busy !== null}
                    onClick=${() =>
                        void run(
                            "cancel",
                            () => saveOmPlacement(placement.current),
                            "Could not cancel Om's pending move.",
                        )}
                >
                    ${busy === "cancel" ? "Saving…" : keepLabel}
                </button>
                ${
                    supervised &&
                    placement.changeable &&
                    html`<button
                        type="button"
                        class="button small"
                        disabled=${busy !== null}
                        onClick=${() =>
                            void run("restart", () => restartServer(), "Could not restart server.")}
                    >
                        ${busy === "restart" ? "Restarting…" : "Restart server"}
                    </button>`
                }
            </div>
        </div>
        ${notice && html`<p class="error-box error small" role="alert">${notice}</p>`}
    </aside>`;
}

function pendingOmPlacementForView(state) {
    const { onboarding, conversationId, profileDraft } = state;
    const placement = onboarding?.omPlacement;

    if (!placement?.pending || onboarding?.omSessionId === null) {
        return null;
    }

    const activeId = profileDraft?.anchor ?? conversationId;

    return activeId === onboarding.omSessionId ? placement : null;
}

function FinishSetupCard({ onboarding }) {
    const [busy, setBusy] = useState(null); // null | "open" | "dismiss"
    const current = onboarding.state?.step ? stepById(onboarding.state.step) : null;
    const stepPos = current ? `${stepIndex(current.id) + 1}/${ONBOARDING_STEPS.length}` : null;

    const run = (kind, fn) => {
        if (busy !== null) {
            return;
        }

        setBusy(kind);
        attempt(fn).finally(() => setBusy(null));
    };

    return html`<aside class="onb-reminder" aria-label="Finish setup">
        <button
            type="button"
            class="onb-reminder-open"
            disabled=${busy !== null}
            onClick=${() => run("open", openOnboardingFromReminder)}
        >
            <span class="onb-reminder-body">
                <span class="onb-reminder-title">Finish setup</span>
                ${
                    current &&
                    html`<span class="onb-reminder-meta muted small">
                        ${current.title} · <span class="mono">${stepPos}</span>
                    </span>`
                }
            </span>
            <span class="onb-reminder-action mono small">
                ${busy === "open" ? "Opening…" : "Resume"}
                <${Icon} name="chevron" size=${14} stroke=${2} />
            </span>
        </button>
        <button
            type="button"
            class="icon-button onb-reminder-close"
            aria-label="Dismiss Finish setup"
            title="Dismiss"
            disabled=${busy !== null}
            onClick=${() => run("dismiss", dismissOnboardingReminder)}
        >
            <${Icon} name="close" size=${15} />
        </button>
    </aside>`;
}

export function OnboardingReminder() {
    const state = store.state;
    const { me, onboarding, server } = state;

    if (!isUnrestrictedOwner(me) || onboarding?.open) {
        return null;
    }

    const placement = pendingOmPlacementForView(state);
    const showReminder = Boolean(onboarding?.showReminder);

    if (!placement && !showReminder) {
        return null;
    }

    return html`${
        placement &&
        html`<${OmPlacementBanner}
            placement=${placement}
            supervised=${server?.supervised === true}
        />`
    }${showReminder && html`<${FinishSetupCard} onboarding=${onboarding} />`}`;
}
