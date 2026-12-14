// Phone-only hint above the composer showing how to add Nadi to the home screen.
import { useEffect, useRef, useState } from "preact/hooks";
import { store } from "../stream/store.js";
import { html, Icon } from "../../shell/ui.js";

export const INSTALL_HINT_KEY = "nadi.installHintDismissed";

// Standard iOS Share (box + up arrow) and Android browser menu (vertical dots) icons on a 24x24 grid.
const IOS_SHARE_PATH = "M12 3v12M8 7l4-4 4 4M5 12v7a2 2 0 002 2h10a2 2 0 002-2v-7";
const ANDROID_MENU_PATH = "M12 5h.01M12 12h.01M12 19h.01";

/** Whether the signed-in person is the unscoped owner (never guests or viewers). */
export function isOwnerUser(me) {
    return me?.role === "owner" && !Array.isArray(me?.sessions);
}

/** Whether Nadi is already running as an installed home-screen app. */
export function isStandaloneApp(win = globalThis) {
    if (win?.navigator?.standalone === true) {
        return true;
    }

    return win?.matchMedia?.("(display-mode: standalone)")?.matches === true;
}

/**
 * Which phone browser platform this is (`"ios"` or `"android"`), or `null` on desktop, tablets, or
 * non-phone viewports.
 */
export function detectPhonePlatform(win = globalThis) {
    const ua = win?.navigator?.userAgent ?? "";
    const coarse = win?.matchMedia?.("(pointer: coarse)")?.matches === true;
    const narrow = win?.matchMedia?.("(max-width: 699px)")?.matches === true;

    if (!coarse || !narrow) {
        return null;
    }

    if (/iPhone|iPod/i.test(ua)) {
        return "ios";
    }

    if (/Android/i.test(ua) && /Mobile/i.test(ua)) {
        return "android";
    }

    return null;
}

const NON_TEXT_INPUTS = new Set([
    "button",
    "checkbox",
    "file",
    "hidden",
    "image",
    "radio",
    "range",
    "reset",
    "submit",
]);

/** Whether `element` is an editable control that brings up a phone's on-screen keyboard. */
export function isTextFocus(element) {
    if (!element || typeof element.matches !== "function") {
        return false;
    }

    if (element.isContentEditable) {
        return true;
    }

    if (element.matches("textarea, select")) {
        return !element.disabled && !element.readOnly;
    }

    if (element.matches("input")) {
        const type = String(element.type ?? "text").toLowerCase();

        return !element.disabled && !element.readOnly && !NON_TEXT_INPUTS.has(type);
    }

    return false;
}

/** Whether the on-screen keyboard is likely open (focused text input or shrunk viewport height). */
export function isKeyboardLikelyOpen(win = globalThis, doc = win?.document, restHeight = 0) {
    const vvHeight = win?.visualViewport?.height ?? win?.innerHeight ?? 0;

    if (vvHeight > 0 && vvHeight < 480) {
        return true;
    }

    if (restHeight > 0 && vvHeight > 0 && vvHeight < restHeight * 0.78) {
        return true;
    }

    return isTextFocus(doc?.activeElement);
}

/** Whether the card was dismissed on this device. */
export function isInstallHintDismissed(storage = globalThis.localStorage) {
    try {
        return storage?.getItem?.(INSTALL_HINT_KEY) === "1";
    } catch {
        return false;
    }
}

/** Remember dismissal on this device. */
export function dismissInstallHint(storage = globalThis.localStorage) {
    try {
        storage?.setItem?.(INSTALL_HINT_KEY, "1");
    } catch {
        // Storage blocked or full: keep dismissed in this tab's state.
    }
}

/** Whether the home-screen install hint should be shown for the current environment and state. */
export function shouldShowInstallHint({ me, platform, standalone, dismissed, keyboardOpen }) {
    return (
        isOwnerUser(me) &&
        (platform === "ios" || platform === "android") &&
        !standalone &&
        !dismissed &&
        !keyboardOpen
    );
}

/**
 * Small dismissible card above the composer explaining how to add Nadi to a phone's home screen.
 * Shown only to the owner on non-installed iOS/Android phone browsers when the keyboard is closed.
 */
export function InstallHint() {
    const me = store.state.me;
    const [dismissed, setDismissed] = useState(() => isInstallHintDismissed());
    const [platform, setPlatform] = useState(() => detectPhonePlatform());
    const [standalone, setStandalone] = useState(() => isStandaloneApp());
    const [keyboardOpen, setKeyboardOpen] = useState(() =>
        isKeyboardLikelyOpen(globalThis, globalThis.document, 0),
    );
    const restHeight = useRef(0);
    const lastWidth = useRef(globalThis.innerWidth ?? 0);

    useEffect(() => {
        if (typeof window === "undefined" || typeof document === "undefined") {
            return undefined;
        }

        const measure = () => {
            const width = window.innerWidth ?? 0;
            const vvHeight = window.visualViewport?.height ?? window.innerHeight ?? 0;

            if (width !== lastWidth.current) {
                lastWidth.current = width;
                restHeight.current = isTextFocus(document.activeElement) ? 0 : vvHeight;
            } else if (!isTextFocus(document.activeElement) && vvHeight > restHeight.current) {
                restHeight.current = vvHeight;
            }

            setKeyboardOpen(isKeyboardLikelyOpen(window, document, restHeight.current));
        };

        let blurTimer = 0;

        const onFocusOut = () => {
            clearTimeout(blurTimer);
            blurTimer = setTimeout(measure, 0);
        };

        const updatePlatform = () => setPlatform(detectPhonePlatform(window));
        const updateStandalone = () => setStandalone(isStandaloneApp(window));

        const onStorage = (event) => {
            if (event.key === INSTALL_HINT_KEY || event.key === null) {
                setDismissed(isInstallHintDismissed());
            }
        };

        const coarseQuery = window.matchMedia?.("(pointer: coarse)");
        const narrowQuery = window.matchMedia?.("(max-width: 699px)");
        const standaloneQuery = window.matchMedia?.("(display-mode: standalone)");

        measure();
        coarseQuery?.addEventListener?.("change", updatePlatform);
        narrowQuery?.addEventListener?.("change", updatePlatform);
        standaloneQuery?.addEventListener?.("change", updateStandalone);
        window.visualViewport?.addEventListener?.("resize", measure);
        window.addEventListener("resize", measure);
        window.addEventListener("storage", onStorage);
        document.addEventListener("focusin", measure);
        document.addEventListener("focusout", onFocusOut);

        return () => {
            clearTimeout(blurTimer);
            coarseQuery?.removeEventListener?.("change", updatePlatform);
            narrowQuery?.removeEventListener?.("change", updatePlatform);
            standaloneQuery?.removeEventListener?.("change", updateStandalone);
            window.visualViewport?.removeEventListener?.("resize", measure);
            window.removeEventListener("resize", measure);
            window.removeEventListener("storage", onStorage);
            document.removeEventListener("focusin", measure);
            document.removeEventListener("focusout", onFocusOut);
        };
    }, []);

    if (!shouldShowInstallHint({ me, platform, standalone, dismissed, keyboardOpen })) {
        return null;
    }

    const onDismiss = () => {
        dismissInstallHint();
        setDismissed(true);
    };

    const steps =
        platform === "ios"
            ? html`Tap Share <${Icon}
                  path=${IOS_SHARE_PATH}
                  size=${14}
                  class="install-hint-icon"
              />, then Add to Home Screen.`
            : html`Open the browser menu <${Icon}
                  path=${ANDROID_MENU_PATH}
                  size=${14}
                  stroke=${2.5}
                  class="install-hint-icon"
              />, then tap Add to Home screen or Install app.`;

    return html`<aside class="install-hint" aria-label="Add Nadi to your home screen">
        <div class="install-hint-body">
            <div class="install-hint-title">Add Nadi to your home screen</div>
            <div class="install-hint-steps">${steps}</div>
        </div>
        <button
            type="button"
            class="icon-button install-hint-close"
            aria-label="Dismiss"
            onClick=${onDismiss}
        >
            <${Icon} name="close" size=${16} />
        </button>
    </aside>`;
}
