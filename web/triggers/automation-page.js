// The shell of a routine's or a webhook's page, in the conversation's place: a head with the bot's face, its title and
// a line under it; then settings beside an activity column, or one view at a time on a narrow screen.
import { useLayoutEffect, useState } from "preact/hooks";
import { Face, faceOf } from "../faces/face.js";
import { html, Icon } from "../shell/ui.js";

/** Below this width the page shows one view at a time. */
const NARROW = 640;

/** Whether the page is narrow; `ready` changes when the page replaces its placeholder. */
export function useNarrow(box, ready) {
    const [narrow, setNarrow] = useState(false);

    useLayoutEffect(() => {
        const node = box.current;

        if (!node) {
            return undefined;
        }

        const observer = new ResizeObserver(([entry]) =>
            setNarrow(entry.contentRect.width < NARROW),
        );

        observer.observe(node);

        return () => observer.disconnect();
    }, [ready]);

    return narrow;
}

export function Section({ label, extra, children }) {
    return html`<section class="routine-page-section">
        <div class="routine-page-section-head"><span class="label">${label}</span>${extra}</div>
        ${children}
    </section>`;
}

/** The head: Back on a phone, the bot's face, the title and its line, the page's action, and close on a wide screen. */
export function AutomationHead({ bot, title, line, action, narrow, onClose }) {
    return html`<header class="board-head routine-page-head">
            ${
                narrow &&
                html`<button class="icon-button" type="button" aria-label="Back" onClick=${onClose}>
                    <${Icon} name="back" size=${22} />
                </button>`
            }
            ${
                bot &&
                html`<span class="routine-page-face" title=${bot.name}>
                    <${Face} ...${faceOf(bot)} size=${32} />
                </span>`
            }
            <div class="board-title">
                <h2>${title}</h2>
                ${line && html`<div class="board-sub routine-page-line">${line}</div>`}
            </div>
            ${!narrow && action}
            ${
                !narrow &&
                html`<button
                    class="icon-button"
                    type="button"
                    title="Back (Esc)"
                    aria-label="Close"
                    onClick=${onClose}
                >
                    <${Icon} name="close" />
                </button>`
            }
        </header>
        ${narrow && action && html`<div class="routine-page-phone-actions">${action}</div>`}`;
}

/** A page with nothing to show yet, or no longer anything: a title, a line and close. */
export function AutomationEmpty({ box, part, title, text, onClose }) {
    return html`<section class="board routine-page" data-part=${part} ref=${box}>
        ${
            title &&
            html`<header class="board-head">
                <div class="board-title"><h2>${title}</h2></div>
                <button class="icon-button" type="button" aria-label="Close" onClick=${onClose}>
                    <${Icon} name="close" />
                </button>
            </header>`
        }
        <p class="routine-page-empty muted">${text}</p>
    </section>`;
}

/**
 * Settings beside the activity column (`side`), or, narrow, a segmented row over one of `views` (`[id, label, body]`);
 * with one view or none, the settings alone.
 */
export function AutomationPage({ box, part, narrow, head, settings, side, views, tab, onTab }) {
    if (narrow && views?.length > 1) {
        const shown = views.find(([id]) => id === tab) ?? views[0];

        return html`<section class="board routine-page narrow" data-part=${part} ref=${box}>
            ${head}
            <div class="routine-page-views">
                <div class="segmented" role="group" aria-label="View">
                    ${views.map(
                        ([id, label]) => html`<button
                            key=${id}
                            type="button"
                            class=${shown[0] === id ? "on" : ""}
                            aria-pressed=${shown[0] === id}
                            onClick=${() => onTab(id)}
                        >
                            ${label}
                        </button>`,
                    )}
                </div>
            </div>
            ${shown[2]}
        </section>`;
    }

    return html`<section
        class=${`board routine-page ${narrow ? "narrow" : ""}`}
        data-part=${part}
        ref=${box}
    >
        ${head}
        <div class=${`routine-page-split ${side && !narrow ? "" : "single"}`}>
            <div class="routine-page-main">${settings}</div>
            ${
                side &&
                !narrow &&
                html`<aside class="routine-page-side routine-page-scroll" aria-label="Activity">
                    ${side}
                </aside>`
            }
        </div>
    </section>`;
}
