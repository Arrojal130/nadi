// Webhooks and watches: the person's webhooks, each opening its page (`hook-page.js`), and the repository watches the
// main bot set up, which need no address.
import { useEffect, useState } from "preact/hooks";
import { SwitchLine } from "../../shell/controls.js";
import { mainBot } from "../../extensions/nadi.js";
import {
    api,
    attempt,
    closeSettings,
    closeSheet,
    navigate,
    openHookPage,
    store,
} from "../../sessions/stream/store.js";
import { formatWhen, html, Icon, Sheet } from "../../shell/ui.js";

/** Its page, over the conversation: Settings closes. */
function openPage(id) {
    closeSheet();
    closeSettings();
    openHookPage(id);
}

/** One hook: its name, where it sends and how it has been used; a tap opens its page. */
function HookRow({ hook }) {
    const used =
        hook.count === 0
            ? "no posts yet"
            : `${hook.count} post${hook.count === 1 ? "" : "s"}, last ${formatWhen(hook.lastAt)}`;

    return html`<button
        class="hook hook-link"
        type="button"
        data-part="hook-row"
        onClick=${() => openPage(hook.id)}
    >
        <span class="hook-head">
            <strong class="grow">${hook.name}</strong>
            <${Icon} name="chevron" size=${13} />
        </span>
        <span class="muted small">to ${hook.targetTitle} · ${used}</span>
    </button>`;
}

/**
 * A watch the main bot set up: the repository, what it looks for, where it sends; whether strangers' issues and PRs
 * reach it (only a person turns that on), and removing it.
 */
function WatchRow({ watch, onRemove, onAnyone }) {
    const open = (event) => {
        event.preventDefault();
        closeSheet();
        closeSettings();
        navigate(watch.target);
    };

    const narrowed = [
        watch.label && `label ${watch.label}`,
        watch.assigned && "assigned to you",
        watch.events.includes("ci") && `CI on ${watch.branch}`,
    ].filter(Boolean);

    return html`<div class="hook">
        <div class="hook-head">
            <strong class="grow">${watch.repo}</strong>
            <span class="muted small">
                to <a href=${`/s/${watch.target}`} onClick=${open}>${watch.targetTitle}</a>
            </span>
        </div>
        <div class="muted small">${watch.events.join(", ")}${narrowed.length > 0 ? ` · ${narrowed.join(", ")}` : ""}</div>
        ${watch.instructions && html`<div class="hook-text">${watch.instructions}</div>`}
        <div class="hook-actions">
            <span class="muted small grow">
                ${watch.count === 0 ? "nothing sent yet" : `${watch.count} sent, last ${formatWhen(watch.lastNewsAt)}`}${watch.note ? ` · ${watch.errors > 0 ? "last look failed" : "waiting"}: ${watch.note}` : ""}
            </span>
            <button class="button small danger" type="button" onClick=${onRemove}>Remove</button>
        </div>
        <${SwitchLine}
            label="From anyone, not only the repository's people"
            on=${watch.anyone === true}
            onChange=${onAnyone}
        />
    </div>`;
}

/** The person's webhooks (every one, for the owner), each opening its page; New webhook; and the repository watches. */
export function HooksSheet() {
    const { me } = store.state;
    const [list, setList] = useState(null);
    const load = () => attempt(async () => setList(await api("hooks")));

    useEffect(() => {
        void load();
    }, []);

    const unwatch = (watch) =>
        attempt(async () => {
            if (!confirm(`Stop watching ${watch.repo}? Nothing more comes from it.`)) {
                return;
            }

            await api(`repo-watches/${encodeURIComponent(watch.id)}/remove`, {});
            await load();
        });

    const setWatchAnyone = (watch, on) => {
        attempt(async () => {
            if (
                on &&
                !confirm(
                    `Let anyone's issues and PRs on ${watch.repo} reach ${watch.target === mainBot()?.id ? "the main bot" : "Pi"}? Strangers' words then come with your instructions.`,
                )
            ) {
                return;
            }

            await api(`repo-watches/${encodeURIComponent(watch.id)}/anyone`, { anyone: on });
        }).finally(load);
    };

    return html`<${Sheet} title="Webhooks and watches" onClose=${closeSheet} wide=${true}>
        ${list === null && html`<p class="muted">Loading…</p>`}
        ${
            list &&
            html`<div class="group">
                <div class="group-title">Webhooks</div>
                ${list.hooks.map((hook) => html`<${HookRow} key=${hook.id} hook=${hook} />`)}
                ${list.hooks.length === 0 && html`<p class="muted">No webhooks yet.</p>`}
                ${
                    me?.role !== "viewer" &&
                    html`<div class="sheet-actions">
                        <button class="button primary" type="button" onClick=${() => openPage(null)}>
                            New webhook
                        </button>
                    </div>`
                }
            </div>`
        }
        ${
            list?.repoWatches?.length > 0 &&
            html`<div class="group">
                <div class="group-title">Repositories watched</div>
                ${list.repoWatches.map(
                    (watch) =>
                        html`<${WatchRow}
                            key=${watch.id}
                            watch=${watch}
                            onRemove=${() => unwatch(watch)}
                            onAnyone=${(on) => setWatchAnyone(watch, on)}
                        />`,
                )}
            </div>`
        }
        ${
            list &&
            html`<p class="muted small">
                Ask your main bot to watch a GitHub repo directly, or paste a signed webhook's address and secret into GitHub → Settings → Webhooks.
            </p>`
        }
    <//>`;
}
