// Shared session row primitives: monochrome SVG kind rail, right status badge, stationary ForkPill, and nested twigs.
import { html, Icon, timeAgo } from "../../shell/ui.js";
import { isSessionMoving, SessionActionBar } from "./session-actions.js";
import { paneRow } from "../panes/panes.js";
import {
    displaySessionTitle,
    sessionNamingPresentation,
    sessionTitleStatusClass,
    sessionVisualState,
    sheenDelayStyle,
    workingSheenClass,
} from "./session-kind.js";

/** Monochrome SVG icon tinted strictly by live state (accent=working, warn=waiting, err=failed, muted=idle). */
export function SessionKindMark({ session, mark, size = 14, part = "session-mark" }) {
    const pres = sessionNamingPresentation(session);
    const visual = sessionVisualState(mark);
    const idleManualClass = visual.state === "idle" && pres.titleClass ? ` ${pres.titleClass}` : "";
    const label = [pres.kind.label, pres.statusLabel, pres.effortLabel, mark?.label]
        .filter(Boolean)
        .join(" · ");

    return html`<span
        class=${`sk-mark is-${visual.state}${idleManualClass}`}
        data-part=${part}
        data-kind=${pres.kind.kind}
        data-state=${visual.state}
        data-manual-status=${pres.status !== "open" ? pres.status : undefined}
        role=${mark?.label ? "img" : undefined}
        aria-label=${mark?.label || undefined}
        aria-hidden=${mark?.label ? undefined : "true"}
        title=${label}
    >
        <${Icon} name=${pres.leftIcon} size=${size} stroke=${1.8} />
    </span>`;
}

/**
 * Quiet right-side naming cues: monochrome status SVG for non-chat rows (forks/routines/delegations keep their
 * left kind icon), plus Collector Foil diamond gem for Medium/Large effort (Small stays blank).
 */
export function SessionNamingCues({ session }) {
    const pres = sessionNamingPresentation(session);

    if (!pres.rightStatusIcon && !pres.effortCue) {
        return null;
    }

    return html`${
        pres.rightStatusIcon &&
        html`<span
            class=${`sk-manual-status is-${pres.status}`}
            data-part="manual-status"
            data-status=${pres.status}
            title=${`Status: ${pres.statusLabel}`}
            aria-label=${pres.statusLabel}
        >
            <${Icon} name=${pres.rightStatusIcon} size=${12} stroke=${1.9} />
        </span>`
    }${
        pres.effortCue &&
        html`<span
            class=${`sk-effort-gem is-${pres.effortCue}`}
            data-part="effort-gem"
            data-effort=${pres.effortCue}
            title=${`Effort: ${pres.effortLabel}`}
            aria-label=${`${pres.effortLabel} effort`}
        >
            <span class="sk-effort-gem-dot" aria-hidden="true"></span>
        </span>`
    }`;
}

/** Compact right-side semantic badge for approval or failed state (never paired with a colored left border). */
export function SessionStateBadge({ visual }) {
    if (!visual?.badge) {
        return null;
    }

    return html`<span
        class=${`sk-badge is-${visual.state}`}
        title=${visual.waiting ? "Waiting for approval" : "Run failed"}
    >
        ${visual.badge}
    </span>`;
}

/**
 * Stationary clickable fork pill (`fork icon + count`). Sits in its own dedicated grid column at the far right so
 * hover actions (`Pin`, `Archive`, `⋯`) NEVER overlap, cover, or shift it.
 */
export function ForkPill({ count, expanded, trouble, onToggle, sessionTitle }) {
    if (!count || count <= 0) {
        return null;
    }

    const plural = count === 1 ? "fork" : "forks";
    const statusText =
        trouble === "waiting"
            ? ", approval waiting"
            : trouble === "failed"
              ? ", failed"
              : trouble === "working"
                ? ", working"
                : "";
    const label = `${expanded ? "Hide" : "Show"} ${count} ${plural} of ${sessionTitle}${statusText}`;

    return html`<button
        type="button"
        class=${`sk-fork-pill ${expanded ? "is-open" : ""} ${trouble ? `is-${trouble}` : ""}`}
        data-part="fork-pill"
        aria-expanded=${expanded ? "true" : "false"}
        aria-label=${label}
        title=${label}
        onClick=${(event) => {
            event.stopPropagation();
            onToggle();
        }}
    >
        <${Icon} name="fork" size=${11} stroke=${2} />
        <span class="sk-fork-count">${count}</span>
    </button>`;
}

/**
 * Clean 1-line nested fork twigs drawn directly below an expanded parent row with full row actions & long-press support.
 * With `childrenOf` (`groupDirectForks`' `nested`), a twig's own forks follow it one level in, at any depth.
 */
export function ForkTwigs(props) {
    const {
        forks,
        currentId,
        markOf,
        steers = true,
        onOpen,
        onPointerDown,
        childrenOf,
        metaOf,
        ariaLabel = "Forks",
    } = props;
    const { actionsOf, actionBarPropsOf } = props;

    if (!forks || forks.length === 0) {
        return null;
    }

    return html`<ul class="sk-fork-twigs" data-part="fork-twigs" aria-label=${ariaLabel}>
        ${forks.map((fork) => {
            const mark = markOf(fork);
            const visual = sessionVisualState(mark, { steers });
            const title = displaySessionTitle(fork);
            const meta = metaOf ? metaOf(fork) : null;
            const current = fork.id === currentId;
            const at = fork.updatedAt ? new Date(fork.updatedAt) : null;
            const moving = isSessionMoving(fork.id);
            const barProps = actionBarPropsOf ? actionBarPropsOf(fork) : null;
            const rowActions = barProps ? null : actionsOf ? actionsOf(fork).filter(Boolean) : [];
            const hasActions = Boolean(
                barProps
                    ? (barProps.actions?.filter(Boolean).length ?? 0) > 0 ||
                          (barProps.menuActions?.filter(Boolean).length ?? 0) > 0
                    : rowActions.length > 0,
            );
            const kids = childrenOf?.(fork) ?? [];

            return html`<li
                key=${fork.id}
                class=${`sk-fork-twig-item ${moving ? "moving" : ""} ${barProps?.menuOpen ? "menu-open" : ""} ${hasActions ? "" : "no-acts"}`}
                data-session-id=${fork.id}
                ...${paneRow(fork).drag}
            >
                <button
                    type="button"
                    class=${`sk-fork-twig ${current ? "active" : ""} ${workingSheenClass(fork, visual.working)} ${visual.unread ? "is-unread" : ""}`}
                    data-part="fork-twig"
                    data-session-id=${fork.id}
                    data-state=${visual.state}
                    style=${visual.working ? sheenDelayStyle(fork.id) : undefined}
                    aria-current=${current ? "page" : undefined}
                    title=${meta ? `${fork.title ?? title} (${meta})` : (fork.title ?? title)}
                    onPointerDown=${onPointerDown ? (event) => onPointerDown(event, fork.id) : undefined}
                    onClick=${(event) => onOpen(fork.id, event)}
                >
                    <${SessionKindMark} session=${fork} mark=${mark} size=${13} part="fork-twig-mark" />
                    <span class=${`sk-twig-title ${sessionTitleStatusClass(fork)}`}>${title}</span>
                    ${meta && html`<span class="sk-twig-meta">${meta}</span>`}
                    <${SessionNamingCues} session=${fork} />
                    <${SessionStateBadge} visual=${visual} />
                    ${
                        !visual.badge &&
                        at &&
                        html`<time class="sk-twig-time" datetime=${at.toISOString()} title=${at.toLocaleString()}>
                            ${timeAgo(fork.updatedAt)}
                        </time>`
                    }
                </button>
                ${
                    hasActions &&
                    html`<${SessionActionBar}
                        session=${fork}
                        ...${
                            barProps
                                ? {
                                      ...barProps,
                                      className: `sk-twig-actions ${barProps.className ?? ""}`,
                                      iconSize: 13,
                                  }
                                : {
                                      actions: rowActions,
                                      className: "sk-twig-actions",
                                      buttonClass: "icon-button",
                                      iconSize: 12,
                                      activeClass: "on",
                                  }
                        }
                    />`
                }
            </li>${
                kids.length > 0 &&
                html`<li key=${`branch-${fork.id}`} class="sk-fork-twig-branch">
                    <${ForkTwigs} ...${props} forks=${kids} />
                </li>`
            }`;
        })}
    </ul>`;
}
