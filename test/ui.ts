// What the browser tests share: the app behind a real HTTP server on a free port, and one headless Chrome page signed in
// as the owner. Call `uiFixture()` at the top of a test file: it opens everything in `before` and closes it in `after`.
// Node starts a file's top-level `before` hooks together, without waiting for the one before: a file's own setup
// awaits `ui.ready` first.
import { type App, cleanUp, openApp, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before } from "node:test";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { createHandler } from "../src/server/http.ts";
import type { HttpOptions } from "../src/server/http/io.ts";

export const chromium = findBrowser();

/**
 * A mouse, whatever this machine has: headless Chromium without one says (hover: none), and controls that show only
 * where a pointer can hover stay hidden. The phone size's touch emulation still makes it (hover: none).
 */
export const MOUSE = [
    "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
];

/** Test options for a test that needs Chrome: skipped on a machine without a Chromium-based browser. */
export const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

export type Ui = {
    app: App;
    server: Server;
    /** The server's address, `http://127.0.0.1:<port>`. */
    base: string;
    browsers: Browsers;
    page: BrowserPage;
    /** Run `script` in the page; it returns a JSON string, parsed here. */
    inPage: <T>(script: string) => Promise<T>;
    /** Settles once everything above is open (at once where there is no Chrome). */
    ready: Promise<void>;
};

function applySlowMo(page: BrowserPage): void {
    const delay = Number(process.env.NADI_TEST_SLOWMO_MS ?? 0);

    if (!Number.isFinite(delay) || delay <= 0) {
        return;
    }

    const pause = () => new Promise<void>((resolve) => setTimeout(resolve, delay));

    for (const method of ["navigate", "click", "type", "press"] as const) {
        const original = page[method].bind(page) as (...args: unknown[]) => Promise<unknown>;

        (page as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => {
            const result = await original(...args);

            await pause();

            return result;
        };
    }
}

export function uiFixture({
    model = scriptedModel(),
    dataDir,
    now,
    open,
    http,
    signIn = true,
    motion = false,
    args,
}: {
    model?: ReturnType<typeof scriptedModel>;
    dataDir?: string;
    now?: () => number;
    /** More options for `openApp` (`mainBot`, `computer`, ...). */
    open?: Parameters<typeof openApp>[3];
    /** More options for the HTTP handler (`localOwner`, ...). */
    http?: Partial<HttpOptions>;
    /** Sign the page in as the owner, the default. */
    signIn?: boolean;
    /**
     * Keep the app's motion, as a test of an animation needs. By default the signed-in page uses Appearance → Reduce
     * motion: animations end at once, and a closing sheet, launcher or drawer goes at once too (`usePresence` skips its
     * leaving), so a test of what a closing layer leaves behind turns motion on (`setMotion`).
     */
    motion?: boolean;
    /** Chrome's command-line options, such as `MOUSE`. */
    args?: readonly string[];
} = {}): Ui {
    const opened = Promise.withResolvers<void>();
    const ui = {
        base: "",
        inPage: async (script: string) => JSON.parse(await ui.page.evaluate(script)),
        ready: opened.promise,
    } as Ui;

    // The failing hook reports the error; a file that never awaits `ready` must not crash on it too.
    opened.promise.catch(() => {});

    before(async () => {
        try {
            await start();
            opened.resolve();
        } catch (error) {
            opened.reject(error);

            throw error;
        }
    });

    async function start() {
        if (chromium === undefined) {
            return;
        }

        ui.app = await openApp(model, dataDir, now, open);

        // A test app is a new install: first-run setup would open over the screen under test.
        if (ui.app.config.onboarding === "new") {
            ui.app.config.saveOnboarding({ step: "phone", done: [], skipped: [], finished: true });
        }

        const handler = createHandler({
            app: ui.app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
            ...http,
        });

        ui.server = createServer((request, response) => {
            void handler(request, response);
        });
        await new Promise<void>((resolve) => ui.server.listen(0, "127.0.0.1", resolve));
        ui.base = `http://127.0.0.1:${(ui.server.address() as { port: number }).port}`;
        ui.browsers = new Browsers({
            dataDir: mkdtempSync(join(root, "ui-")),
            load: async () => undefined,
            save: () => {},
            timings: { waitForPollMs: 25 },
            ...(args === undefined ? {} : { args }),
        });
        ui.page = await ui.browsers.open(1);
        applySlowMo(ui.page);

        if (signIn) {
            await signInAs(ui.page, ui.base, ui.app.config.ownerToken, {
                motion: motion || process.env.NADI_BROWSER_HEADED === "1",
            });
        }
    }

    after(async () => {
        await ui.browsers?.closeAll({ final: true });
        ui.server?.closeAllConnections();
        ui.server?.close();
        await ui.app?.close();
        cleanUp();
    });

    return ui;
}

/** Sign `page` in with `token`; unless `motion`, with reduced motion (see `uiFixture`). Each browser keeps its own. */
export async function signInAs(
    page: BrowserPage,
    base: string,
    token: string,
    { motion = false }: { motion?: boolean } = {},
): Promise<void> {
    await page.navigate(`${base}/login?token=${encodeURIComponent(token)}`);

    if (!motion) {
        await setMotion(page, false);
    }
}

/** Turn a signed-in page's motion on (as the system has it) or to reduced, for the tests that follow on it. */
export async function setMotion(page: BrowserPage, on: boolean): Promise<void> {
    await page.evaluate(
        `(await import("/appearance/theme.js")).setPrefs({ motion: ${JSON.stringify(on ? "auto" : "reduced")} })`,
    );
}

/**
 * Open a bot's Edit sheet by script, as its session row or header does: once the page's session list has the bot. The
 * sheet takes the bot from that list as it opens, and one opened before the list came stays without its tools and name.
 */
export async function openBotSheetOnceListed(page: BrowserPage, id: number): Promise<void> {
    await until(
        async () =>
            (await page.evaluate(
                `(await import("/sessions/stream/store.js")).store.state.sessions.some((each) => each.id === ${id} && each.bot !== undefined)`,
            )) === "true",
        "the bot in the session list",
    );
    await page.evaluate(
        `(await import("/sessions/stream/store.js")).openSheet({ type: "bot", id: ${id} })`,
    );
}

/** Navigate and fail loudly if Chromium aborts or errors (e.g. a pending back.js history.go(-1)). */
export async function navigateOk(
    page: BrowserPage,
    url: string,
    options?: Parameters<BrowserPage["navigate"]>[1],
) {
    const result = await page.navigate(url, options);

    assert.equal(result.error, undefined, `navigate ${url} failed: ${result.error}`);

    return result;
}
