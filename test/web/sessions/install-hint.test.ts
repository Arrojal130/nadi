import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";

const hooks = { slots: [] as unknown[], refs: [] as { current: unknown }[], index: 0, refIndex: 0 };
const hintStore: { state: { me: Record<string, unknown> | null | undefined } } = {
    state: { me: { id: 1, role: "owner" } },
};
const STUBS: Record<string, string> = {
    "preact/hooks": `
        export const useState = (init) => {
            const h = globalThis.__hintHooks, i = h.index++;
            if (!(i in h.slots)) h.slots[i] = typeof init === "function" ? init() : init;
            return [h.slots[i], (v) => { h.slots[i] = typeof v === "function" ? v(h.slots[i]) : v; }];
        };
        export const useRef = (init) => {
            const h = globalThis.__hintHooks, i = h.refIndex++;
            return (h.refs[i] ??= { current: init });
        };
        export const useEffect = () => {};
    `,
    "../stream/store.js": `export const store = globalThis.__hintStore;`,
    "../../shell/ui.js": `
        export const Icon = (props) => ({ type: "Icon", props });
        export const html = (strings, ...values) => ({ strings, values });
    `,
};

Object.assign(globalThis, { __hintHooks: hooks, __hintStore: hintStore });
registerHooks({
    resolve(specifier, context, next) {
        const stub = STUBS[specifier];

        return stub && context.parentURL?.endsWith("/web/sessions/composer/install-hint.js")
            ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true }
            : next(specifier, context);
    },
});

const mod = (await import(
    new URL("../../../web/sessions/composer/install-hint.js", import.meta.url).href
)) as {
    INSTALL_HINT_KEY: string;
    isStandaloneApp(win?: unknown): boolean;
    detectPhonePlatform(win?: unknown): "ios" | "android" | null;
    isKeyboardLikelyOpen(win?: unknown, doc?: unknown, restHeight?: number): boolean;
    shouldShowInstallHint(args: {
        me: unknown;
        platform: "ios" | "android" | null;
        standalone: boolean;
        dismissed: boolean;
        keyboardOpen: boolean;
    }): boolean;
    InstallHint(): { strings: TemplateStringsArray; values: unknown[] } | null;
};

const IOS_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15";
const ANDROID_UA =
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36";

function makeEnv({
    ua = IOS_UA,
    coarse = true,
    narrow = true,
    standalone = false,
    navStandalone = undefined as boolean | undefined,
    vvHeight = 760,
    innerHeight = 760,
    activeElement = null as unknown,
} = {}) {
    const map = new Map<string, string>();
    const queries: Record<string, boolean> = {
        "(pointer: coarse)": coarse,
        "(max-width: 699px)": narrow,
        "(display-mode: standalone)": standalone,
    };

    return {
        win: {
            navigator: { userAgent: ua, standalone: navStandalone },
            matchMedia: (q: string) => ({ matches: Boolean(queries[q]) }),
            visualViewport: { height: vvHeight },
            innerHeight,
            innerWidth: narrow ? 390 : 1280,
        },
        doc: { activeElement },
        storage: {
            getItem: (k: string) => map.get(k) ?? null,
            setItem: (k: string, v: string) => void map.set(k, v),
        },
    };
}

function renderText(node: unknown): string {
    if (typeof node === "string" || typeof node === "number") {
        return String(node);
    }

    if (!node || typeof node !== "object") {
        return "";
    }

    const { strings, values } = node as { strings?: readonly string[]; values?: unknown[] };

    return strings && values
        ? strings.reduce((s, p, i) => s + p + (i < values.length ? renderText(values[i]) : ""), "")
        : "";
}

function findDismiss(node: unknown): (() => void) | undefined {
    const { strings, values } = (node ?? {}) as { strings?: readonly string[]; values?: unknown[] };

    if (!values) {
        return undefined;
    }

    for (let i = 0; i < values.length; i++) {
        if (typeof values[i] === "function" && strings?.[i]?.trimEnd().endsWith("onClick=")) {
            return values[i] as () => void;
        }

        const nested =
            values[i] && typeof values[i] === "object" ? findDismiss(values[i]) : undefined;

        if (nested) {
            return nested;
        }
    }

    return undefined;
}

function withGlobals(overrides: Record<string, unknown>, run: () => void) {
    const prev = new Map<string, PropertyDescriptor | undefined>();

    for (const [k, value] of Object.entries(overrides)) {
        prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
        Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    }

    try {
        run();
    } finally {
        for (const [k, desc] of prev) {
            if (desc) {
                Object.defineProperty(globalThis, k, desc);
            } else {
                delete (globalThis as Record<string, unknown>)[k];
            }
        }
    }
}

beforeEach(() => {
    hooks.slots = [];
    hooks.refs = [];
    hooks.index = 0;
    hooks.refIndex = 0;
    hintStore.state.me = { id: 1, role: "owner" };
});

test("detectPhonePlatform recognizes iOS and Android phones and rejects desktop/tablets", () => {
    assert.equal(mod.detectPhonePlatform(makeEnv().win), "ios");
    assert.equal(mod.detectPhonePlatform(makeEnv({ ua: ANDROID_UA }).win), "android");
    assert.equal(
        mod.detectPhonePlatform(
            makeEnv({ ua: "Mozilla/5.0 (X11; Linux x86_64)", coarse: false }).win,
        ),
        null,
    );
    assert.equal(
        mod.detectPhonePlatform(makeEnv({ ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }).win),
        null,
    );
    assert.equal(mod.detectPhonePlatform(makeEnv({ narrow: false }).win), null);
    assert.equal(
        mod.detectPhonePlatform(
            makeEnv({ ua: "Mozilla/5.0 (iPad; CPU OS 17_0)", narrow: false }).win,
        ),
        null,
    );
});

test("isStandaloneApp checks iOS navigator.standalone and display-mode standalone", () => {
    assert.equal(mod.isStandaloneApp(makeEnv().win), false);
    assert.equal(mod.isStandaloneApp(makeEnv({ navStandalone: true }).win), true);
    assert.equal(mod.isStandaloneApp(makeEnv({ standalone: true }).win), true);
});

test("never shows to guests, viewers, or scoped invites", () => {
    const base = {
        platform: "ios" as const,
        standalone: false,
        dismissed: false,
        keyboardOpen: false,
    };

    assert.equal(mod.shouldShowInstallHint({ ...base, me: { id: 1, role: "owner" } }), true);
    assert.equal(mod.shouldShowInstallHint({ ...base, me: { id: 2, role: "guest" } }), false);
    assert.equal(mod.shouldShowInstallHint({ ...base, me: { id: 3, role: "viewer" } }), false);
    assert.equal(
        mod.shouldShowInstallHint({ ...base, me: { id: 4, role: "owner", sessions: [1] } }),
        false,
    );
    assert.equal(mod.shouldShowInstallHint({ ...base, me: null }), false);
});

test("hides when on-screen keyboard is open via viewport shrink or text focus", () => {
    const shrunk = makeEnv({ vvHeight: 420, innerHeight: 760 });
    const ratio = makeEnv({ vvHeight: 520, innerHeight: 844 });
    const focused = makeEnv({
        vvHeight: 760,
        activeElement: { matches: (sel: string) => sel.includes("textarea"), disabled: false },
    });
    const closed = makeEnv({ vvHeight: 760, activeElement: { matches: () => false } });

    assert.equal(mod.isKeyboardLikelyOpen(shrunk.win, shrunk.doc, 760), true);
    assert.equal(mod.isKeyboardLikelyOpen(ratio.win, ratio.doc, 844), true);
    assert.equal(mod.isKeyboardLikelyOpen(focused.win, focused.doc, 760), true);
    assert.equal(mod.isKeyboardLikelyOpen(closed.win, closed.doc, 760), false);
});

test("InstallHint renders platform-specific instructions and persists dismissal", () => {
    const env = makeEnv();

    withGlobals(
        {
            navigator: env.win.navigator,
            matchMedia: env.win.matchMedia,
            visualViewport: env.win.visualViewport,
            innerHeight: env.win.innerHeight,
            localStorage: env.storage,
            document: env.doc,
        },
        () => {
            const iosTree = mod.InstallHint();
            const iosText = renderText(iosTree);

            assert.match(iosText, /Add Nadi to your home screen/);
            assert.match(iosText, /Tap Share [\s\S]*, then Add to Home Screen\./);
            assert.doesNotMatch(iosText, /[✕×⋮⋯›]/);

            findDismiss(iosTree)!();
            assert.equal(env.storage.getItem(mod.INSTALL_HINT_KEY), "1");
            hooks.index = 0;
            hooks.refIndex = 0;
            assert.equal(mod.InstallHint(), null);

            hooks.slots = [];
            hooks.refs = [];
            hooks.index = 0;
            hooks.refIndex = 0;
            const androidEnv = makeEnv({ ua: ANDROID_UA });

            withGlobals(
                { navigator: androidEnv.win.navigator, localStorage: androidEnv.storage },
                () => {
                    const androidText = renderText(mod.InstallHint());

                    assert.match(
                        androidText,
                        /Open the browser menu [\s\S]*, then tap Add to Home screen or Install app\./,
                    );
                    assert.doesNotMatch(androidText, /[✕×⋮⋯›]/);
                },
            );
        },
    );
});
