import { useEffect, useState } from "preact/hooks";
import { html, Spinner } from "./ui.js";

/**
 * Load a Preact component on first render; cached once resolved so reopens render synchronously.
 * Keeps zero-build live edits working because the importmap versions every module URL per navigation.
 */
export function lazyView(load, pick, fallback) {
    let resolved = null;
    let pending = null;

    return function LazyView(props) {
        const [Comp, setComp] = useState(() => resolved);

        useEffect(() => {
            if (resolved !== null) {
                return;
            }

            let active = true;

            pending ??= load().then(
                (mod) => {
                    const picked = pick(mod);

                    if (typeof picked !== "function") {
                        throw new Error("Lazy component missing");
                    }

                    resolved = picked;

                    return picked;
                },
                (error) => {
                    pending = null;

                    throw error;
                },
            );
            pending.then(
                (picked) => {
                    if (active) {
                        setComp(() => picked);
                    }
                },
                () => {
                    if (active) {
                        setComp(false);
                    }
                },
            );

            return () => {
                active = false;
            };
        }, []);

        if (typeof Comp === "function") {
            return html`<${Comp} ...${props} />`;
        }

        if (Comp === false) {
            return fallback
                ? fallback(true)
                : html`<div class="empty">
                      <p>Could not load this view.</p>
                      <button class="button" onClick=${() => location.reload()}>Reload</button>
                  </div>`;
        }

        return fallback
            ? fallback(false)
            : html`<div class="empty" role="status"><${Spinner} hidden=${true} /> Loading…</div>`;
    };
}
