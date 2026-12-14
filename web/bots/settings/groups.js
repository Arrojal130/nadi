// A shared Group thread is a conversation destination. Its bots' private rooms stay separate.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { Avatar } from "../avatar.js";
import { TaskReceipt } from "../task-receipt.js";
import { GroupLineageBar } from "../../sessions/list/linked-sessions.js";
import { Face, faceOf } from "../../faces/face.js";
import { resolveColor } from "../../faces/robot/catalog.js";
import { artifactPath, openArtifact } from "../../sessions/settings/artifact-target.js";
import { usePoll } from "../../sessions/stream/poll.js";
import { groupTarget, listedGroup } from "../../sessions/target.js";
import { markGroupSeen } from "../../sessions/list/seen.js";
import { ChatTabs, MobileTopbarCarousel, useMobileCarousel } from "../../sessions/tabs/tabs.js";
import {
    api,
    attempt,
    activeGroupId,
    closeSheet,
    closeTool,
    forgetGroup,
    navigate,
    openTool,
    notify,
    openSheet,
    openProfileDraft,
    openSettings,
    openCreatedGroup,
    scoped,
    store,
} from "../../sessions/stream/store.js";
import { SpeechButton } from "../../sessions/transcript/speech-button.js";
import {
    ApprovalCard,
    AskCard,
    ColdResumeDivider,
    SecretCard,
} from "../../sessions/transcript/transcript.js";
import { SubSheet } from "../../shell/controls.js";
import { RoomCapabilities } from "./bot-tools.js";
import { canGoBack, goBack, routeUnder, useBack } from "../../shell/back.js";
import {
    artifactLink,
    BOTTOM_SHEETS,
    formatBytes,
    formatWhen,
    entryImageUrl,
    html,
    Thumb,
    Icon,
    Markdown,
    useMatches,
} from "../../shell/ui.js";
import {
    buildGroupTimeline,
    collectRoomArtifacts,
    compactCardSummary,
    isCardFolded,
    toolIconName,
} from "./group-cards.js";
import { GroupComposer } from "./group-composer.js";
import { decorateGroupMentions } from "./group-mentions.js";
import { botsById, MembersSheet, ModelsSheet, NewGroup } from "./group-sheets.js";

/** Owner-only `groups` hints (and a reconnect) refresh an open thread; this slow read covers a hint lost meanwhile. */
const FALLBACK_MS = 15000;
const SCROLL_FOLLOW_PX = 48;

/** Every bot ever known in the session list, including retired ones, matching server `addressed()`. */
function allKnownBots() {
    return store.state.sessions
        .filter((session) => session.bot !== undefined)
        .map((session) => session.bot);
}

/** A group's bots as a small stack of faces. */
function Faces({ members, bots, size = 22 }) {
    return html`<span class="group-faces">
        ${members.slice(0, 3).map((id) => {
            const bot = bots.get(id);

            return bot
                ? html`<${Face} key=${id} ...${faceOf(bot)} size=${size} label=${bot.name} />`
                : null;
        })}
    </span>`;
}

/** Messages by id, in order: what a refresh brought, with any just sent that it did not have yet. */
function merged(found, now) {
    if ((found.lastSeq ?? 0) < (now?.lastSeq ?? 0)) {
        return now;
    }

    const ids = new Set(found.messages.map((message) => message.id));
    const extra = (now?.messages ?? []).filter(
        (message) => !ids.has(message.id) && message.at >= (found.messages.at(-1)?.at ?? 0),
    );

    return { ...found, messages: [...found.messages, ...extra] };
}

function GroupCapabilitiesSheet({ group, bots, returnFocusTo, onClose }) {
    const members = group.members.filter((id) => bots.has(id));
    const [picked, setPicked] = useState(null);
    const bot = members.includes(picked) ? picked : members[0];

    const follow = (action, _tool, anchor) => {
        onClose();

        if (action === "bot_tools") {
            openSheet({ type: "bot", id: anchor });
        } else if (action === "extensions") {
            openSettings("extensions");
        } else if (action === "new_chat") {
            openProfileDraft(anchor);
        }
    };

    return html`<${SubSheet}
        title="Capabilities in this room"
        onClose=${onClose}
        returnFocusTo=${returnFocusTo}
    >
        <label class="field">
            <span class="label">Bot</span>
            <select value=${bot} onChange=${(event) => setPicked(event.currentTarget.value)}>
                ${members.map((id) => html`<option value=${id} key=${id}>${bots.get(id).name}</option>`)}
            </select>
        </label>
        ${
            bot &&
            html`<${RoomCapabilities}
            path=${`groups/${encodeURIComponent(group.id)}/members/${encodeURIComponent(bot)}/capabilities`}
            onAction=${follow}
        />`
        }
    <//>`;
}

function GroupHeadMenu({ runMenu, manage, manageModels, onNewGroup, remove, openCapabilities }) {
    return html`<div class="group-more-menu" role="menu" aria-label="Group details">
        <button
            type="button"
            class="group-more-item"
            role="menuitem"
            onClick=${() => runMenu(manage)}
        >
            <${Icon} name="users" size=${15} />
            <span>Members</span>
        </button>
        <button
            type="button"
            class="group-more-item"
            role="menuitem"
            onClick=${() => runMenu(manageModels)}
        >
            <${Icon} name="sliders" size=${15} />
            <span>Models</span>
        </button>
        ${
            onNewGroup &&
            html`<button
                type="button"
                class="group-more-item"
                role="menuitem"
                onClick=${() => runMenu(onNewGroup)}
            >
                <${Icon} name="plus" size=${15} />
                <span>New group</span>
            </button>`
        }
        <button
            type="button"
            class="group-more-item"
            role="menuitem"
            onClick=${() => runMenu(openCapabilities)}
        >
            <${Icon} name="search" size=${15} />
            <span>Capabilities in this room</span>
        </button>
        <div class="group-more-sep" role="separator"></div>
        <button
            type="button"
            class="group-more-item danger"
            role="menuitem"
            onClick=${() => runMenu(remove)}
        >
            <${Icon} name="trash" size=${15} />
            <span>Delete group</span>
        </button>
    </div>`;
}

function ThreadIdentity({ pane, group, bots, phone, onMenu }) {
    const carousel = useMobileCarousel();

    if (pane) {
        return html`${pane.strip}${pane.picker}`;
    }

    if (carousel) {
        return html`<${MobileTopbarCarousel} onMenu=${onMenu} />`;
    }

    const names = group.members.map((member) => bots.get(member)?.name ?? "a bot gone");

    return html`<${Faces} members=${group.members} bots=${bots} size=${phone ? 24 : 28} />
        <div class="grow group-thread-title">
            <strong>${group.name}</strong>
            <span class="muted small">${names.join(", ")}</span>
        </div>`;
}

function ThreadNavigation({ pane, phone, leading = false }) {
    if (pane) {
        return leading ? null : pane.close;
    }

    if (phone !== leading) {
        return null;
    }

    const back = () =>
        canGoBack() || routeUnder() !== undefined ? goBack() : navigate(null, { replace: true });

    return html`<button
        type="button"
        class="icon-button"
        aria-label=${phone ? "Back" : "Close"}
        title="Back to the conversation"
        onClick=${back}
    >
        <${Icon} name=${phone ? "back" : "close"} size=${18} />
    </button>`;
}

function ThreadHead({
    group,
    bots,
    pane,
    artifactCount,
    artifactPaneOpen,
    onOpenArtifacts,
    stop,
    remove,
    manage,
    manageModels,
    onNewGroup,
    moreTrigger,
    headRef,
}) {
    const [menuOpen, setMenuOpen] = useState(false);
    const [capabilitiesOpen, setCapabilitiesOpen] = useState(false);
    const menuWrapRef = useRef(null);
    const phone = useMatches(BOTTOM_SHEETS);

    useEffect(() => {
        if (!menuOpen) {
            return;
        }

        const onPointerDown = (event) => {
            if (!menuWrapRef.current?.contains(event.target)) {
                setMenuOpen(false);
            }
        };

        const onKeyDown = (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                setMenuOpen(false);
                moreTrigger.current?.focus();
            }
        };

        document.addEventListener("pointerdown", onPointerDown);
        document.addEventListener("keydown", onKeyDown, true);

        return () => {
            document.removeEventListener("pointerdown", onPointerDown);
            document.removeEventListener("keydown", onKeyDown, true);
        };
    }, [menuOpen]);

    const runMenu = (action) => {
        setMenuOpen(false);
        action();
    };

    const paneClass =
        pane?.leaf.tabs.length > 1 ? "session-pane-head multi-tab" : "session-pane-head";

    return html`<header
        class=${`group-thread-head ${pane ? paneClass : ""}`}
        ref=${headRef}
        onDragOver=${pane?.onTabDragOver}
        onDrop=${pane?.onTabDrop}
    >
        <${ThreadNavigation} phone=${phone} pane=${pane} leading=${true} />
        <${ThreadIdentity}
            pane=${pane}
            group=${group}
            bots=${bots}
            phone=${phone}
            onMenu=${() => setMenuOpen(true)}
        />
        <div class="group-head-actions">
            ${
                artifactCount > 0 &&
                html`<button
                    type="button"
                    class=${`icon-button group-art-btn ${artifactPaneOpen ? "on" : ""}`}
                    aria-label=${`Artifacts (${artifactCount})`}
                    aria-pressed=${artifactPaneOpen ? "true" : "false"}
                    title="Room artifacts"
                    onClick=${onOpenArtifacts}
                >
                    <${Icon} name="artifact" size=${17} />
                    <span class="group-art-count mono">${artifactCount}</span>
                </button>`
            }
            ${
                group.answering &&
                html`<button
                    type="button"
                    class="icon-button group-stop-btn"
                    aria-label="Stop"
                    title="Stop this round. Tasks given to other bots go on."
                    onClick=${stop}
                >
                    <${Icon} name="stop" size=${14} />
                    <span>Stop</span>
                </button>`
            }
            <div class="group-more-wrap" ref=${menuWrapRef}>
                <button
                    type="button"
                    ref=${moreTrigger}
                    class=${`icon-button group-more-btn ${menuOpen ? "on" : ""}`}
                    aria-label="Group options"
                    aria-haspopup="menu"
                    aria-expanded=${menuOpen ? "true" : "false"}
                    title="Group details"
                    onClick=${() => setMenuOpen((was) => !was)}
                >
                    <${Icon} name="more" size=${18} />
                </button>
                ${
                    menuOpen &&
                    html`<${GroupHeadMenu} ...${{ runMenu, manage, manageModels, onNewGroup, remove }}
                        openCapabilities=${() => setCapabilitiesOpen(true)} />`
                }
            </div>
            <${ThreadNavigation} phone=${phone} pane=${pane} />
        </div>
        ${
            capabilitiesOpen &&
            html`<${GroupCapabilitiesSheet}
            group=${group} bots=${bots} returnFocusTo=${moreTrigger}
            onClose=${() => setCapabilitiesOpen(false)}
        />`
        }
    </header><${ChatTabs} />`;
}

function formatDuration(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 100) {
        return "";
    }

    return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

const stepState = (tool) =>
    tool.status === "running" ? "running" : tool.ok === false ? "error" : "ok";

/** One inner call of a Codemode row, as the 1:1 Step's sub-rail shows it: icon, status, name, summary, time. */
function GroupWorkNestedCall({ tool }) {
    const state = stepState(tool);
    const took = formatDuration(tool.durationMs);

    return html`<li class=${`group-work-nested-call ${state}`}>
        <span class="group-work-step-icon" aria-hidden="true">
            <${Icon} name=${toolIconName(tool.name)} size=${11} stroke=${1.9} />
        </span>
        <span class=${`group-work-sdot ${state}`} aria-hidden="true"></span>
        <span class="group-work-name mono">${tool.label || tool.name}</span>
        ${tool.summary && html`<span class="group-work-summary muted small">${tool.summary}</span>`}
        ${
            state !== "ok" &&
            html`<span class="group-work-status">${state === "running" ? "Running" : "Failed"}</span>`
        }
        ${took && html`<span class="group-work-dur mono">${took}</span>`}
    </li>`;
}

/**
 * One tool row of a turn. A Codemode row opens to its own calls on a nested rail, and keeps its script behind a
 * separate Code button: what the server kept of it, or why it kept none.
 */
function GroupWorkStep({ tool }) {
    const [open, setOpen] = useState(false);
    const [codeOpen, setCodeOpen] = useState(false);
    const state = stepState(tool);
    const icon = toolIconName(tool.name);
    const calls = Array.isArray(tool.calls) ? tool.calls : [];
    const code = typeof tool.code === "string" && tool.code !== "" ? tool.code : undefined;
    const hasCode = code !== undefined || tool.codeRedacted === true || tool.codeClipped === true;
    const took = formatDuration(tool.durationMs);

    if (calls.length === 0 && tool.name !== "codemode") {
        return html`<li class=${`group-work-step ${state}`}>
            <span class="group-work-node" aria-hidden="true">
                <span class=${`group-work-sdot ${state}`}></span>
            </span>
            <span class="group-work-step-icon" aria-hidden="true">
                <${Icon} name=${icon} size=${12} stroke=${1.9} />
            </span>
            <span class="group-work-name mono">${tool.label || tool.name}</span>
            ${tool.summary && html`<span class="group-work-summary muted small">${tool.summary}</span>`}
            ${
                state !== "ok" &&
                html`<span class="group-work-status">
                    ${state === "running" ? "Running" : "Failed"}
                </span>`
            }
        </li>`;
    }

    const failed = calls.filter((call) => call.ok === false).length;

    return html`<li class=${`group-work-step is-codemode ${state}`} data-part="group-codemode">
        <span class="group-work-node" aria-hidden="true">
            <span class=${`group-work-sdot ${state}`}></span>
        </span>
        <span class="group-work-step-icon" aria-hidden="true">
            <${Icon} name=${icon} size=${12} stroke=${1.9} />
        </span>
        <button
            type="button"
            class="group-work-cm-toggle"
            aria-expanded=${open ? "true" : "false"}
            disabled=${calls.length === 0}
            onClick=${() => setOpen((was) => !was)}
        >
            <span class="group-work-name mono">${tool.label || tool.name}</span>
            <span class="group-work-count mono">
                ${`${calls.length} ${calls.length === 1 ? "call" : "calls"}`}
            </span>
            ${failed > 0 && html`<span class="group-work-fail">${failed} failed</span>`}
            ${calls.length > 0 && html`<${Icon} name="chevron" size=${12} class="group-work-chev" />`}
        </button>
        ${
            state !== "ok" &&
            html`<span class="group-work-status">${state === "running" ? "Running" : "Failed"}</span>`
        }
        ${
            hasCode &&
            html`<button
                type="button"
                class=${`group-work-code-btn ${codeOpen ? "on" : ""}`}
                data-part="group-codemode-code-toggle"
                aria-expanded=${codeOpen ? "true" : "false"}
                onClick=${() => setCodeOpen((was) => !was)}
            >
                Code
            </button>`
        }
        ${took && html`<span class="group-work-dur mono">${took}</span>`}
        ${
            codeOpen &&
            html`<div class="group-work-code-body" data-part="group-codemode-code">
                ${
                    tool.codeRedacted
                        ? html`<p class="muted small">Code omitted (sensitive)</p>`
                        : code !== undefined
                          ? html`<pre class="group-work-code">${code}</pre>`
                          : html`<p class="muted small">Code not kept: this turn's code budget was spent</p>`
                }
                ${
                    !tool.codeRedacted &&
                    code !== undefined &&
                    tool.codeClipped &&
                    html`<p class="group-work-code-note muted small">clipped</p>`
                }
            </div>`
        }
        ${
            open &&
            calls.length > 0 &&
            html`<ol class="group-work-nested" aria-label="Codemode calls">
                ${calls.map(
                    (call, index) => html`<${GroupWorkNestedCall}
                        key=${`${call.name}:${index}`}
                        tool=${call}
                    />`,
                )}
            </ol>`
        }
    </li>`;
}

function GroupWorkRow({ activity }) {
    const [open, setOpen] = useState(false);
    const count = activity?.toolCalls ?? 0;

    if (count === 0) {
        return null;
    }

    // A Codemode row's own calls (`calls`) count in `toolCalls` and in the dots; the rail nests them under it.
    const rows = Array.isArray(activity.tools) ? activity.tools : [];
    const tools = rows.flatMap((tool) => [tool, ...(Array.isArray(tool.calls) ? tool.calls : [])]);
    const artifacts = Array.isArray(activity.artifacts) ? activity.artifacts : [];
    const failed = tools.filter((tool) => tool.ok === false).length;
    const hidden = Math.max(0, count - tools.length);
    const toolWord = count === 1 ? "tool" : "tools";
    const artifactWord = artifacts.length === 1 ? "artifact" : "artifacts";
    const failWord = failed === 1 ? "1 failed" : `${failed} failed`;
    const duration = formatDuration(activity.durationMs);

    const uniqueIcons = [];

    for (const tool of tools) {
        const icon = toolIconName(tool.name);

        if (!uniqueIcons.includes(icon)) {
            uniqueIcons.push(icon);
        }

        if (uniqueIcons.length >= 3) {
            break;
        }
    }

    if (uniqueIcons.length === 0) {
        uniqueIcons.push("command");
    }

    const dotSteps = tools.slice(0, 6);

    return html`<div class="group-work">
        <button
            type="button"
            class="group-work-toggle"
            aria-expanded=${open ? "true" : "false"}
            onClick=${() => setOpen((was) => !was)}
        >
            <span class="group-work-left">
                <span class="group-work-icons" aria-hidden="true">
                    ${uniqueIcons.map(
                        (icon) => html`<span class="group-work-icon-badge" key=${icon}>
                            <${Icon} name=${icon} size=${12} stroke=${1.9} />
                        </span>`,
                    )}
                </span>
                ${
                    dotSteps.length > 0 &&
                    html`<span class="group-work-dots" aria-hidden="true">
                        ${dotSteps.map((tool, index) => {
                            const state =
                                tool.status === "running"
                                    ? "running"
                                    : tool.ok === false
                                      ? "error"
                                      : "ok";

                            return html`<span
                                key=${`${tool.name}:${index}`}
                                class=${`group-work-sdot ${state}`}
                            ></span>`;
                        })}
                    </span>`
                }
                <span class="group-work-count mono">${`${count} ${toolWord}`}</span>
                ${
                    artifacts.length > 0 &&
                    html`<span class="group-work-sep" aria-hidden="true">·</span>
                        <span class="group-work-count mono">
                            ${`${artifacts.length} ${artifactWord}`}
                        </span>`
                }
                ${
                    failed > 0 &&
                    html`<span class="group-work-sep" aria-hidden="true">·</span>
                        <span class="group-work-fail">${failWord}</span>`
                }
            </span>
            <span class="group-work-right">
                ${duration && html`<span class="group-work-dur mono">${duration}</span>`}
                <${Icon} name="chevron" size=${14} class="group-work-chev" />
            </span>
        </button>
        ${
            open &&
            html`<ol class="group-work-rail" aria-label="Tool calls">
                ${rows.map(
                    (tool, index) =>
                        html`<${GroupWorkStep} key=${`${tool.name}:${index}`} tool=${tool} />`,
                )}
                ${
                    hidden > 0 &&
                    html`<li class="group-work-step more">
                        <span class="group-work-node" aria-hidden="true">
                            <span class="group-work-sdot more"></span>
                        </span>
                        <span class="group-work-more mono">${`+ ${hidden} more`}</span>
                    </li>`
                }
            </ol>`
        }
    </div>`;
}

function GroupArtifacts({ artifacts, activeKey, onOpenArtifact }) {
    if (!Array.isArray(artifacts) || artifacts.length === 0) {
        return null;
    }

    return html`<div class="group-artifacts">
        ${artifacts.map((artifact) => {
            const key = `${artifact.roomId}:${artifact.id}`;
            const href = artifactPath(artifact.roomId, artifact.id, artifact.version);
            const active = activeKey === key;

            return html`<a
                key=${`${key}:${artifact.version}`}
                class=${`group-artifact-chip ${active ? "on" : ""}`}
                href=${href}
                onClick=${(event) => {
                    if (
                        event.button !== 0 ||
                        event.metaKey ||
                        event.ctrlKey ||
                        event.shiftKey ||
                        event.altKey
                    ) {
                        return;
                    }

                    event.preventDefault();
                    onOpenArtifact?.(artifact);
                }}
            >
                <${Icon} name="artifact" size=${14} />
                <span class="group-artifact-title">${artifact.title}</span>
                <span class="group-artifact-ver mono">${`v${artifact.version}`}</span>
            </a>`;
        })}
    </div>`;
}

function cardIdentity(card) {
    return `${card.id}:${card.secret?.nonce ?? card.createdAt}`;
}

function GroupInlineCard({ card, laterCount, folded, onToggleFold, bots, knownBots, onDone }) {
    const owner = store.state.me?.role === "owner";
    const bot = bots.get(card.botId) ?? knownBots.find((each) => each.id === card.botId);
    const botName = bot?.name ?? "Bot";
    const key = cardIdentity(card);

    if (folded) {
        const summary = compactCardSummary(card, botName);

        return html`<div class="group-inline-card group-pending-cards folded" data-card-id=${card.id}>
            <button
                type="button"
                class="group-card-banner"
                aria-expanded="false"
                onClick=${() => onToggleFold(key, true, laterCount)}
            >
                <span class="group-card-banner-left">
                    ${bot && html`<${Face} ...${faceOf(bot)} size=${22} label=${botName} />`}
                    <span class="group-card-banner-text">
                        <strong>${summary.who}</strong>
                        <span class="group-card-banner-detail">${summary.detail}</span>
                    </span>
                </span>
                <span class="group-card-banner-cta">${summary.cta}</span>
            </button>
        </div>`;
    }

    const action = card.tool === "request_secret" ? "requests a secret" : "needs your answer";
    const attribution = html`<div class="group-card-attribution">
        ${bot && html`<${Face} ...${faceOf(bot)} size=${22} label=${botName} />`}
        <span class="group-card-who grow"><strong>${botName}</strong> ${action}</span>
        <button
            type="button"
            class="button ghost small group-card-fold"
            aria-label="Fold request"
            aria-expanded="true"
            onClick=${() => onToggleFold(key, false, laterCount)}
        >
            Fold
        </button>
    </div>`;

    if (card.hostLaunch) {
        return html`<div class="group-inline-card group-pending-cards" data-card-id=${card.id}>
            <${ApprovalCard}
                key=${key}
                approval=${card}
                ownerOverride=${owner}
                attribution=${attribution}
                onDone=${onDone}
            />
        </div>`;
    }

    return html`<div class="group-inline-card group-pending-cards" data-card-id=${card.id}>
        ${
            card.tool === "request_secret"
                ? html`<${SecretCard}
                      key=${key}
                      approval=${card}
                      ownerOverride=${owner}
                      lockedRecipients=${true}
                      attribution=${attribution}
                      onDone=${onDone}
                  />`
                : html`<${AskCard}
                      key=${key}
                      approval=${card}
                      ownerOverride=${owner}
                      stepped=${true}
                      attribution=${attribution}
                      onDone=${onDone}
                  />`
        }
    </div>`;
}

function postedArtifact(artifacts, target) {
    return artifacts.find(
        (item) =>
            item.roomId === target.roomId &&
            item.id === target.id &&
            item.versions.some((version) => version.version === target.version),
    );
}

/** A raw or latest room URL is not an allowed Group action. Preserve native links only for posted exact versions. */
function restrictArtifactLinks(host, artifacts) {
    for (const link of host?.querySelectorAll("a[href], a[data-group-artifact-href]") ?? []) {
        const href = link.dataset.groupArtifactHref ?? link.getAttribute("href");
        const target = artifactLink(href ?? "");

        if (target === undefined) {
            continue;
        }

        link.dataset.groupArtifactHref = href;

        if (target === null || postedArtifact(artifacts, target) === undefined) {
            link.removeAttribute("href");
        } else {
            link.setAttribute("href", href);
        }
    }
}

function GroupMessageMarkdown({ text, members, inlineHtml = false, artifacts, onOpenArtifact }) {
    const hostRef = useRef(null);
    const memberSig = members.map((member) => `${member.id}:${member.name}`).join("|");

    useLayoutEffect(() => {
        decorateGroupMentions(hostRef.current, members);
    }, [text, memberSig]);
    // Markdown can replace its DOM on a theme or renderer revision even when the words did not change.
    useLayoutEffect(() => restrictArtifactLinks(hostRef.current, artifacts));

    const onClick = (event) => {
        const link = event.target.closest?.("a[data-group-artifact-href]");

        if (link) {
            const target = artifactLink(link.getAttribute("href") ?? "");

            if (
                target &&
                event.button === 0 &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.shiftKey &&
                !event.altKey
            ) {
                event.preventDefault();
                event.stopPropagation();
                onOpenArtifact(target);
            }

            return;
        }

        const image = event.target.closest?.(".group-md img");

        if (!image || image.closest("a") || image.classList.contains("broken")) {
            return;
        }

        openSheet({ type: "image", src: image.currentSrc || image.src, alt: image.alt });
    };

    return html`<div class="group-md-host" ref=${hostRef} onClick=${onClick}>
        <${Markdown} text=${text} breaks=${true} interactive=${false} inlineHtml=${inlineHtml} class="group-md" />
    </div>`;
}

/** The owner's attached files by name, and any that did not reach a bot (names only). */
function GroupFiles({ message }) {
    const files = Array.isArray(message.files) ? message.files : [];

    if (files.length === 0) {
        return null;
    }

    const missed = Object.entries(message.undelivered ?? {});
    const bots = botsById();

    return html`<div class="attachments group-files">
        ${files.map(
            (file) => html`<span class="chip" key=${file.id}>
                <${Icon} name="clip" size=${13} />
                <span class="chip-name" title=${file.name}>${file.name}</span>
                <span class="muted">${formatBytes(file.size)}</span>
            </span>`,
        )}
        ${missed.map(
            ([botId, names]) => html`<p class="group-files-missed small" key=${botId}>
                ${`${names.join(", ")} did not reach ${bots.get(botId)?.name ?? "a bot"}`}
            </p>`,
        )}
    </div>`;
}

/** One quiet, fixed-height row per bot working now: its face, name, and the tool it runs (safe label only). */
function GroupLiveRow({ row, bot }) {
    const what = row.tool ? [row.tool, row.label].filter(Boolean).join(" · ") : "thinking";
    const count =
        row.toolCalls > 0 ? `${row.toolCalls} ${row.toolCalls === 1 ? "tool" : "tools"}` : "";

    return html`<div class="group-live-row">
        ${bot && html`<${Face} ...${faceOf(bot)} size=${20} label=${bot.name} />`}
        <span class="group-live-name">${row.name}</span>
        <span class="group-work-sdot running" aria-hidden="true"></span>
        <span class="group-live-tool mono" title=${what}>${what}</span>
        ${count && html`<span class="group-live-count mono">${count}</span>`}
    </div>`;
}

function MessageRow({
    groupId,
    message,
    bot,
    me,
    mentionMembers,
    activeArtifactKey,
    roomArtifacts,
    onOpenArtifact,
}) {
    if (message.kind === "roster") {
        return html`<p class="group-roster-event muted small">${message.text}</p>`;
    }

    const mine = message.from === "owner";
    const activity = mine ? undefined : message.activity;

    if (mine) {
        return html`<${ColdResumeDivider} show=${message.contextRefreshed} />
            <div class=${`group-message mine ${message.failed ? "failed" : ""}`}>
                ${me && html`<${Avatar} person=${me} size=${28} />`}
                <div class="group-bubble">
                    <div class="group-meta">${message.name} · ${formatWhen(message.at)}</div>
                    <${GroupMessageMarkdown}
                        text=${message.text} members=${mentionMembers} artifacts=${roomArtifacts} onOpenArtifact=${onOpenArtifact}
                    />
                    <${GroupFiles} message=${message} />
                </div>
            </div>`;
    }

    const botColor = bot ? resolveColor(bot.color, bot.id) : undefined;

    return html`<div
        class=${`group-message bot ${message.failed ? "failed" : ""}`}
        style=${botColor ? `--bot-color: ${botColor}` : undefined}
    >
        ${
            bot &&
            html`<div class="group-avatar-col">
                <${Face} ...${faceOf(bot)} size=${28} label=${bot.name} />
                <span class="group-turn-stem" aria-hidden="true"></span>
            </div>`
        }
        <div class="group-msg-body">
            <div class="group-meta">
                <strong>${message.name}</strong>
                <span aria-hidden="true">·</span>
                <span>${formatWhen(message.at)}</span>
            </div>
            ${activity && html`<${GroupWorkRow} activity=${activity} />`}
            <${GroupMessageMarkdown}
                text=${message.text} members=${mentionMembers} inlineHtml=${true} artifacts=${roomArtifacts} onOpenArtifact=${onOpenArtifact}
            />
            <${SpeechButton}
                target=${{ groupId, messageId: message.id }}
                text=${message.text}
                title=${message.name}
                standalone=${true}
            />
            ${(activity?.images ?? []).map(
                ({ roomId, entryId, file }) => html`<figure
                class="generated-image"
                key=${entryId}
            >
                <${Thumb} src=${entryImageUrl(entryId, 0, roomId)} alt="Generated image" />
                <figcaption class="mono muted small">${file}</figcaption>
            </figure>`,
            )}
            ${
                activity?.artifacts &&
                html`<${GroupArtifacts}
                    artifacts=${activity.artifacts}
                    activeKey=${activeArtifactKey}
                    onOpenArtifact=${onOpenArtifact}
                />`
            }
        </div>
    </div>`;
}

const seenModelNotices = new Set();

function toastModelNotices(notices) {
    for (const notice of notices ?? []) {
        if (!notice?.id || !notice.text || seenModelNotices.has(notice.id)) {
            continue;
        }

        seenModelNotices.add(notice.id);
        notify("info", notice.text);
    }
}

function useThread(id, path) {
    const [group, setGroup] = useState(undefined);
    // One read at a time; a hint while one is out reads once more after it. The read is the server's whole snapshot:
    // a turn that settled while the stream was down shows once, as its reply, with no live row left behind.
    const reading = useRef({ busy: false, again: false, gone: false });

    const read = async () => {
        const state = reading.current;

        if (state.gone || !listedGroup(groupTarget(id), store.state)) {
            return false;
        }

        if (state.busy) {
            state.again = true;

            return true;
        }

        state.busy = true;

        try {
            do {
                state.again = false;
                const found = await api(path);

                if (state.gone) {
                    return false;
                }

                toastModelNotices(found.modelNotices);
                setGroup((now) => merged(found, now));
            } while (state.again);
        } catch (failure) {
            // Deleted (in another tab, say): back to the list. Anything else is tried again later.
            if (failure?.status === 404 || failure?.status === 403) {
                if (!state.gone) {
                    forgetGroup(id);
                }

                return false;
            }

            throw failure;
        } finally {
            state.busy = false;
        }

        return true;
    };

    useLayoutEffect(() => {
        let revision = store.state.groupsRevision;
        let connection = store.state.streamId;
        const stop = store.subscribe((state) => {
            const hinted = state.groupsRevision !== revision;
            const back = state.streamId && connection !== state.streamId;

            revision = state.groupsRevision;
            connection = state.streamId;

            if (hinted || back) {
                read().catch(() => {});
            }
        });

        return () => {
            reading.current.gone = true;
            stop();
        };
    }, [id]);

    usePoll(() => read(), { every: FALLBACK_MS, afterFailure: FALLBACK_MS / 5 }, [id]);

    const at = group?.messages.at(-1)?.at;
    const current = activeGroupId();

    useEffect(() => {
        if (at !== undefined && document.visibilityState === "visible" && activeGroupId() === id) {
            markGroupSeen(id, at);
        }
    }, [id, at, current]);

    const memberModelChanged = (botId, saved) =>
        setGroup(
            (now) =>
                now && {
                    ...now,
                    memberModels: saved
                        ? { ...now.memberModels, [botId]: saved }
                        : now.memberModels,
                },
        );

    return { group, setGroup, read, memberModelChanged };
}

function groupArtifactTarget(sheet, groupId) {
    const target = sheet?.target;

    return target?.posted && target.artifact?.groupId === groupId ? target : undefined;
}

/** Only this Group updates its current viewer. The pinned opening target never changes. */
function usePostedArtifacts(groupId, messages) {
    const artifacts = useMemo(
        () => collectRoomArtifacts(messages).map((artifact) => ({ ...artifact, groupId })),
        [groupId, messages],
    );

    useLayoutEffect(() => {
        const current = store.state.sheet;
        const target = groupArtifactTarget(current, groupId);

        if (messages === undefined || target === undefined) {
            return;
        }

        const matched =
            artifacts.find(
                (item) => item.roomId === target.conversationId && item.id === target.id,
            ) ?? null;

        if (current.artifact !== matched) {
            store.set({ sheet: { ...current, artifact: matched } });
        }
    }, [artifacts, groupId, messages]);

    useEffect(
        () => () => {
            if (groupArtifactTarget(store.state.sheet, groupId) !== undefined) {
                closeSheet();
            }
        },
        [groupId],
    );

    return artifacts;
}

export function GroupThread({ id, pane }) {
    return html`<div class="groups-split single" data-tool="groups">
        <div class="groups-main">
            <${Thread} key=${id} id=${id} pane=${pane} />
        </div>
    </div>`;
}

function Thread({ id, pane }) {
    const [managing, setManaging] = useState(false);
    const [modelsOpen, setModelsOpen] = useState(false);
    const [cardFoldState, setCardFoldState] = useState({});
    const moreTrigger = useRef(null);
    const headRef = useRef(null);
    const list = useRef(null);
    const follow = useRef({ on: true, at: 0 });
    const bots = botsById();
    const knownBots = allKnownBots();
    const path = `groups/${encodeURIComponent(id)}`;

    const { group, setGroup, read, memberModelChanged } = useThread(id, path);
    const roomArtifacts = usePostedArtifacts(id, group?.messages);

    // New answers and newly opened inline cards come in below: keep them in view when near the bottom.
    const lastMessage = group?.messages.at(-1);
    const lastId = lastMessage?.id;
    const pendingKey = (group?.pendingCards ?? []).map(cardIdentity).join("|");

    // At commit, before paint: the new row never shows a frame out of view.
    useLayoutEffect(() => {
        const element = list.current;

        if (element && (follow.current.on || lastMessage?.from === "owner")) {
            element.scrollTop = element.scrollHeight;
            follow.current.at = element.scrollTop;
            follow.current.on = true;
        }
    }, [lastId, pendingKey]);

    // What grows below after that (a card laying out, a live row, an image loading) keeps the bottom in view too.
    const loaded = group !== undefined;

    useEffect(() => {
        const element = list.current;
        const inner = element?.querySelector(".group-transcript");

        if (!inner || typeof ResizeObserver === "undefined") {
            return;
        }

        const pin = new ResizeObserver(() => {
            if (follow.current.on) {
                element.scrollTop = element.scrollHeight;
                follow.current.at = element.scrollTop;
            }
        });

        pin.observe(inner);

        return () => pin.disconnect();
    }, [loaded]);

    const onScroll = () => {
        const element = list.current;

        if (!element || Math.abs(element.scrollTop - follow.current.at) <= 1) {
            return;
        }

        follow.current.on =
            element.scrollHeight - element.scrollTop - element.clientHeight < SCROLL_FOLLOW_PX;
    };

    const stop = () => attempt(() => api(`${path}/stop`, {}));
    const remove = () =>
        attempt(async () => {
            await api(`${path}/delete`, {});
            forgetGroup(id);
        });

    if (group === undefined) {
        return html`<p class="group-empty muted small" role="status">Loading…</p>`;
    }

    const refresh = () => read().then(() => {});

    const rosterMembers = group.members.flatMap((memberId) => {
        const bot = bots.get(memberId);

        return bot ? [bot] : [];
    });
    const timeline = buildGroupTimeline(group.messages, group.pendingCards, group.tasks);
    const active = groupArtifactTarget(store.state.sheet, id);
    const activeArtifactKey = active === undefined ? null : `${active.conversationId}:${active.id}`;

    const openPostedArtifact = (target) => {
        const artifact = postedArtifact(roomArtifacts, target);

        if (artifact !== undefined) {
            openArtifact({
                conversationId: artifact.roomId,
                id: artifact.id,
                version: target.version,
                artifact,
            });
        }
    };

    const openHeaderArtifacts = () => {
        if (active !== undefined) {
            closeSheet();
        } else if (roomArtifacts.length === 1) {
            const [only] = roomArtifacts;

            openPostedArtifact({ ...only, version: only.latestVersion });
        } else if (roomArtifacts.length > 1) {
            openSheet({
                type: "artifacts",
                artifacts: roomArtifacts,
                title: `${group.name} · Artifacts`,
            });
        }
    };

    const toggleCardFold = (cardKey, expanded, atLaterCount) => {
        setCardFoldState((prev) => ({
            ...prev,
            [cardKey]: { expanded, atLaterCount },
        }));
    };

    return html`<div class="group-thread-shell">
        <div class="group-thread">
            <${ThreadHead}
                group=${group}
                bots=${bots}
                pane=${pane}
                artifactCount=${roomArtifacts.length}
                artifactPaneOpen=${active !== undefined}
                onOpenArtifacts=${openHeaderArtifacts}
                stop=${stop}
                remove=${remove}
                manage=${() => setManaging(true)}
                manageModels=${() => setModelsOpen(true)}
                onNewGroup=${bots.size >= 2 ? () => openTool("groups", { create: true }) : null}
                moreTrigger=${moreTrigger}
                headRef=${headRef}
            />
            <${GroupLineageBar} group=${group} onRefresh=${refresh} />
            ${
                managing &&
                html`<${MembersSheet}
                    group=${group}
                    bots=${bots}
                    path=${`${path}/members`}
                    refresh=${refresh}
                    trigger=${moreTrigger}
                    onClose=${() => setManaging(false)}
                />`
            }
            ${
                modelsOpen &&
                html`<${ModelsSheet}
                    group=${group}
                    bots=${bots}
                    path=${path}
                    onMemberModelChange=${memberModelChanged}
                    trigger=${moreTrigger}
                    onClose=${() => setModelsOpen(false)}
                />`
            }
            <div class="group-messages" ref=${list} onScroll=${onScroll}>
                <div class="group-transcript">
                    ${
                        timeline.length === 0 &&
                        html`<p class="group-empty muted small">Say hello or @mention</p>`
                    }
                    ${timeline.map((item) => {
                        if (item.kind === "card") {
                            const { card, laterCount } = item;
                            const key = cardIdentity(card);
                            const folded = isCardFolded(laterCount, cardFoldState[key] ?? null);

                            return html`<${GroupInlineCard}
                                key=${`card:${key}`}
                                card=${card}
                                laterCount=${laterCount}
                                folded=${folded}
                                onToggleFold=${toggleCardFold}
                                bots=${bots}
                                knownBots=${knownBots}
                                onDone=${() => refresh().catch(() => {})}
                            />`;
                        }

                        if (item.kind === "task") {
                            return html`<${TaskReceipt} key=${item.task.id} task=${item.task} />`;
                        }

                        return html`<${MessageRow}
                            key=${item.message.id}
                            groupId=${id}
                            message=${item.message}
                            bot=${bots.get(item.message.from)}
                            me=${store.state.me}
                            mentionMembers=${knownBots}
                            activeArtifactKey=${activeArtifactKey}
                            roomArtifacts=${roomArtifacts}
                            onOpenArtifact=${openPostedArtifact}
                        />`;
                    })}
                    ${
                        (group.live ?? []).length > 0
                            ? html`<div class="group-live" role="status">
                                  ${group.live.map(
                                      (row) => html`<${GroupLiveRow}
                                          key=${row.botId}
                                          row=${row}
                                          bot=${bots.get(row.botId)}
                                      />`,
                                  )}
                              </div>`
                            : group.answering &&
                              html`<p class="group-answering muted small" role="status">
                                  <span class="group-work-sdot running" aria-hidden="true"></span>
                                  <span>The bots are answering…</span>
                              </p>`
                    }
                </div>
            </div>
            <${GroupComposer}
                group=${group}
                rosterMembers=${rosterMembers}
                path=${path}
                headRef=${headRef}
                refresh=${refresh}
                onSent=${(message) => {
                    follow.current.on = true;
                    setGroup((now) =>
                        now && !now.messages.some((each) => each.id === message.id)
                            ? { ...now, messages: [...now.messages, message], answering: true }
                            : now,
                    );
                }}
            />
        </div>
    </div>`;
}

/** Only creation and the empty state replace the current destination. */
export function GroupsPage({ create: making = false } = {}) {
    useBack(true, closeTool);
    const { groups, groupsLoaded, me, tool } = store.state;
    const bots = botsById();
    const enough = bots.size >= 2;
    const startNewGroup = () => openTool("groups", { create: true });

    useEffect(() => {
        if (store.state.tool !== tool) {
            return;
        }

        if (me?.role !== "owner" || scoped()) {
            closeTool();
        } else if (!making && groupsLoaded && groups.length) {
            openTool("groups", { groupId: groups[0].id });
        }
    }, [me, groups, groupsLoaded, making, tool]);

    const onMade = (group) => openCreatedGroup(group, tool, me.id);

    const main = making
        ? html`<${NewGroup} onCancel=${closeTool} onMade=${onMade} />`
        : html`<div class="group-empty">
                <${Icon} name="chats" size=${28} />
                <strong>You and several bots in one room</strong>
                ${
                    enough
                        ? html`<span>
                              Each bot answers in turn, after reading what the others said.
                          </span>
                          <button class="button primary" onClick=${startNewGroup}>
                              New group
                          </button>`
                        : html`<span>
                              A group needs two bots or more, and you have
                              ${bots.size === 1 ? " one" : " none"}. Make another, then a group.
                          </span>
                          <button class="button primary" onClick=${() => openSheet({ type: "bot" })}>
                              New bot
                          </button>`
                }
            </div>`;

    return html`<section
        class="tool-page groups-page"
        data-part="tool-page"
        data-tool="groups"
        aria-label="Group threads"
    >
        <header class="board-head tool-head">
                <div class="board-title">
                    <h2>Group threads</h2>
                </div>
                ${
                    enough &&
                    !making &&
                    html`<button class="button small" onClick=${startNewGroup}>
                        <${Icon} name="plus" size=${14} /> New group
                    </button>`
                }
                <button
                    class="icon-button"
                    title="Back to the conversation"
                    aria-label="Close"
                    onClick=${closeTool}
                >
                    <${Icon} name="close" />
                </button>
        </header>
        <div class="tool-body">
            <div class="groups-split single">
                <div class="groups-main">${main}</div>
            </div>
        </div>
    </section>`;
}
