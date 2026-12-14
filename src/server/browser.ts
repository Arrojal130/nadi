/**
 * The built-in browser: one headless Chromium on this machine, driven over the DevTools protocol through a pipe, with a
 * page per conversation that Pi (the `browser` tool) and the people in the conversation (the Browser panel) share.
 * People see the page as a stream of JPEG frames and send it taps, scrolls, and keys. The page runs on this machine, not
 * in their own browser: it does not share their app tab or its cookies, and pages only this machine can reach (a dev
 * server on localhost) work from a phone too.
 *
 * Ordinary local sessions have isolated browser contexts. Bot pages can share a persistent profile (the Computer's
 * desktop browser, or the managed Host browser without Docker). The owner uses the bots' profile in their panels.
 * Nadi saves the last address and size, not the live pages.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
    type BrowserBackend,
    BrowserError,
    type BrowserState,
    type OpenOptions,
    type Saved,
} from "./browser/backend.ts";
import { Chromium, type Json } from "./browser/cdp.ts";
import { discardDownload, nameDownload } from "./browser/downloads.ts";
import { findBrowser, profileFolder } from "./browser/discovery.ts";
import { browserPaths } from "./browser/file-paths.ts";
import { BrowserPage, type BrowserTimings } from "./browser/page.ts";
import { VIEWPORTS, viewportFrom } from "./browser/viewport.ts";
import { describe } from "./runtime/errors.ts";

/**
 * Wait for a stopped browser to end, at most `ms`. The timer goes when it ends first: a timer left running kept the
 * process open that long after everything else had closed (4 s at the end of every test file that drives Chrome).
 */
async function exitedWithin(chromium: Chromium, ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;

    try {
        await Promise.race([
            chromium.exited,
            new Promise((done) => (timer = setTimeout(done, ms))),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

export interface BrowsersOptions {
    /** Where the browser's profile goes: `browser/` in it. */
    dataDir: string;
    /** The browser to run. Undefined finds one; null means there is none (tests). */
    executable?: string | null;
    /** Extra Chromium flags, such as `--no-sandbox` where sandboxes are not available. */
    args?: readonly string[];
    /** A conversation's saved address and size, to open its page again. */
    load?(conversationId: number): Promise<Saved | undefined>;
    /** Called when a page's address or size changed. */
    save?(conversationId: number, saved: Saved): void;
    log?(line: string): void;
    /** A page nobody used or watched for this long closes. */
    idleMs?: number;
    /** Optional test-only pacing overrides; production leaves these unset. */
    timings?: BrowserTimings;
    /** When no Computer is installed, bot pages can share the local browser's persistent default context. */
    hostProfile?(conversationId: number): string | undefined;
    /**
     * a browser elsewhere (the shared computer's) for the conversations it claims (the bots): one Chromium there,
     * started with the first such page, with a window per conversation in its default context, so they share logins.
     * `hold` keeps that computer up while the browser runs.
     */
    remote?: {
        claims(conversationId: number): boolean;
        launch(): Promise<Chromium>;
        hold?(): () => void;
        use?<T>(work: () => Promise<T>): Promise<T>;
        /** Where the browser saves downloads, each under its guid; none: it saves none. */
        downloadPath?: string;
        /**
         * The files where `downloadPath` is: a download no page here began (the owner's own) is renamed there to the
         * name its site gave it, and a page's download whose page is gone is deleted.
         */
        downloadFiles?(): ExecutionEnv;
        /**
         * Pages as background tabs of a browser people use too (the computer's desktop browser, the owner's own
         * Chrome), not windows of their own: a window would pop up over theirs. Such a page is the window's own size.
         */
        tabs?: boolean;
        /** Its pages answer a site's HTTP sign-in from the Browser panel (the computer's; not the owner's own Chrome). */
        signIns?: boolean;
    };
}

type DownloadSource = {
    folder: string | undefined;
    files(): ExecutionEnv | undefined;
    pending: Map<string, { name: string; page: boolean }>;
};

type LocalBrowser = { chromium: Chromium; downloads?: DownloadSource };

const remotePage = (page: BrowserPage) => page.shared && page.hostDownloadPath === undefined;

/** Browser processes start with the first page and stop after use; idle pages close on their own. */
export class Browsers implements BrowserBackend {
    readonly #options: BrowsersOptions;
    #executable: string | null | undefined;
    /** The isolated browser has no key; persistent contexts share only with pages using their profile key. */
    readonly #localBrowsers = new Map<string | undefined, Promise<LocalBrowser>>();
    readonly #localPages = new WeakMap<BrowserPage, LocalBrowser>();
    #stoppingBrowser: Promise<void> | undefined;
    /** the shared computer's browser, when one runs, and how to let its computer stop again. */
    #remote: Promise<Chromium> | undefined;
    #remoteRelease: (() => void) | undefined;
    /**
     * the tabs opened in the owner's own Chrome (`remote.tabs`). It keeps running when the bots let go of it, so
     * they are closed then, or they would pile up there.
     */
    readonly #remoteTabs = new Set<string>();
    /**
     * the shared browser's downloads still going, by guid: the name the site gave, and whether a page here
     * (a bot's) began it, as its own events say.
     */
    readonly #remoteDownloads: DownloadSource;
    #remoteIdleSince = Date.now();
    readonly #pages = new Map<number, BrowserPage>();
    readonly #opening = new Map<number, Promise<BrowserPage>>();
    readonly #listeners = new Set<(conversationId: number, state: BrowserState) => void>();
    readonly #pending = new Map<number, NodeJS.Timeout>();
    readonly #problems = new Map<number, string>();
    readonly #reaper: NodeJS.Timeout;
    #idleSince = Date.now();
    #closing = false;
    /** Counts every closeAll: a page that began opening before one must not open after it. */
    #generation = 0;

    constructor(options: BrowsersOptions) {
        this.#options = options;
        this.#remoteDownloads = {
            folder: options.remote?.downloadPath,
            files: () => options.remote?.downloadFiles?.(),
            pending: new Map(),
        };
        this.#executable = options.executable;
        this.#reaper = setInterval(() => this.#reap(), 60_000);
        this.#reaper.unref();
    }

    /** The browser this machine has, if any. Looked up once. */
    get executable(): string | undefined {
        if (this.#executable === undefined) {
            this.#executable = findBrowser() ?? null;
        }

        return this.#executable ?? undefined;
    }

    get available(): boolean {
        return this.executable !== undefined;
    }

    get computerBrowserWatched(): boolean {
        return Boolean(
            this.#options.remote?.use &&
            [...this.#pages.values()].some(
                (page) => remotePage(page) && !page.closed && page.watched,
            ),
        );
    }

    /** Keep a shared-computer browser action or frame request out of a cutover. */
    use<T>(conversationId: number, work: () => Promise<T>): Promise<T> {
        return this.#isRemote(conversationId)
            ? (this.#options.remote?.use?.(work) ?? work())
            : work();
    }

    /** where the shared browser saves downloads, when it saves them at all. */
    get downloadPath(): string | undefined {
        return this.#options.remote?.downloadPath;
    }

    subscribe(listener: (conversationId: number, state: BrowserState) => void): () => void {
        this.#listeners.add(listener);

        return () => this.#listeners.delete(listener);
    }

    /** A conversation's page as it is now; a closed one has no address. */
    state(conversationId: number): BrowserState {
        const page = this.#pages.get(conversationId);
        const available = this.#isRemote(conversationId) || this.available;

        if (page !== undefined && !page.closed) {
            return page.state(available);
        }

        const problem = this.#problems.get(conversationId);

        return {
            available,
            open: false,
            url: "",
            title: "",
            loading: this.#opening.has(conversationId),
            viewport: { ...VIEWPORTS.desktop },
            preset: "desktop",
            canGoBack: false,
            canGoForward: false,
            errors: 0,
            logs: 0,
            ...(problem === undefined ? {} : { problem }),
        };
    }

    /** The conversation's page if it is open. */
    page(conversationId: number): BrowserPage | undefined {
        const page = this.#pages.get(conversationId);

        return page === undefined || page.closed ? undefined : page;
    }

    /** Coalesce a page's changes: frames of logs and loads arrive in bursts. */
    #changed(conversationId: number): void {
        if (this.#pending.has(conversationId)) {
            return;
        }

        const timer = setTimeout(() => {
            this.#pending.delete(conversationId);
            const state = this.state(conversationId);

            for (const listener of this.#listeners) {
                listener(conversationId, state);
            }
        }, 120);

        timer.unref();
        this.#pending.set(conversationId, timer);
    }

    usesHostProfile(conversationId: number): boolean {
        return this.#options.hostProfile?.(conversationId) !== undefined;
    }

    #isRemote(conversationId: number): boolean {
        return (
            !this.usesHostProfile(conversationId) &&
            this.#options.remote?.claims(conversationId) === true
        );
    }

    /** Route the browser's target events to its own pages: windows of the shared browser, or pages here. */
    #routeTargets(chromium: Chromium, remote: boolean, source?: DownloadSource): void {
        chromium.connection.onEvent = (method, params) => {
            // every download of the shared browser, a page's or not.
            if (method === "Browser.downloadWillBegin") {
                if (source !== undefined) {
                    this.#downloadStarted(source, params, chromium, remote);
                }

                return;
            }

            // where a page's download went, which only the browser says.
            if (method === "Browser.downloadProgress") {
                this.#downloadProgress(params, chromium, remote, source);

                return;
            }

            if (!method.startsWith("Target.")) {
                return;
            }

            const info =
                params.targetInfo ??
                (method === "Target.targetDestroyed" ? { targetId: params.targetId } : undefined);

            if (info === undefined) {
                return;
            }

            for (const [id, page] of this.#pages) {
                if (!this.#ownsPage(page, chromium, remote)) {
                    continue;
                }

                // A page closed by its own script (window.close()) is gone, with its browser context.
                if (method === "Target.targetDestroyed" && info.targetId === page.targetId) {
                    void this.#discard(id, page);
                } else {
                    page.targetEvent(method, info);
                }
            }
        };
    }

    #ownsPage(page: BrowserPage, chromium: Chromium, remote: boolean): boolean {
        return remote ? remotePage(page) : this.#localPages.get(page)?.chromium === chromium;
    }

    #downloadStarted(
        source: DownloadSource,
        params: Json,
        chromium: Chromium,
        remote: boolean,
    ): void {
        // A popup can finish its download and disappear without emitting a page-session event. Only an observed
        // opener on this connection proves ownership; unmatched downloads follow the existing cleanup rules.
        const page = [...this.#pages.values()].some(
            (each) => this.#ownsPage(each, chromium, remote) && each.popupDownload(params),
        );

        source.pending.set(String(params.guid), {
            name: String(params.suggestedFilename ?? ""),
            page,
        });
    }

    #downloadProgress(
        params: Record<string, unknown>,
        chromium: Chromium,
        remote: boolean,
        source?: DownloadSource,
    ): void {
        let paged = false;

        for (const page of this.#pages.values()) {
            if (this.#ownsPage(page, chromium, remote) && page.downloadEvent(params)) {
                paged = true;
            }
        }

        if (source !== undefined) {
            this.#downloadDone(source, params, paged, remote);
        }
    }

    /**
     * the shared browser saves each download under its guid, so two of the same name never meet. A page's (a
     * bot's) is its calls' to move into the bot's folder, or to delete; one whose page is gone is deleted here, and one
     * no page began (the owner's own) gets the name its site gave it.
     */
    #downloadDone(
        source: DownloadSource,
        params: Record<string, unknown>,
        paged: boolean,
        remote: boolean,
    ): void {
        const guid = String(params.guid);
        const download = source.pending.get(guid);

        if (download === undefined) {
            return;
        }

        download.page ||= paged;

        if (params.state !== "completed" && params.state !== "canceled") {
            return;
        }

        source.pending.delete(guid);
        const { folder } = source;
        const files = source.files();

        if (params.state === "canceled" || paged || folder === undefined || files === undefined) {
            return;
        }

        const path =
            typeof params.filePath === "string" && params.filePath !== ""
                ? params.filePath
                : browserPaths(folder).join(folder, guid);

        if (!remote || download.page) {
            void discardDownload(files, path);

            return;
        }

        void nameDownload(files, path, download.name);
    }

    /** the shared computer's browser, started (with its computer) if it is not running. */
    async #remoteBrowser(): Promise<Chromium> {
        const remote = this.#options.remote!;

        if (this.#remote !== undefined) {
            const running = await this.#remote.catch(() => undefined);

            if (running !== undefined && !running.connection.closed) {
                return running;
            }
        }

        if (this.#closing) {
            throw new BrowserError("The server is stopping.");
        }

        // Everything is set up before the promise settles, so a second caller never gets a half-ready browser.
        const launching: Promise<Chromium> = (async () => {
            const chromium = await remote.launch();
            const hold = remote.hold?.();
            let held = true;

            const release = () => {
                if (held) {
                    held = false;
                    hold?.();
                }
            };

            this.#routeTargets(chromium, true, this.#remoteDownloads);

            chromium.connection.onClose = () => {
                release();

                if (this.#remote !== launching) {
                    return;
                }

                this.#remote = undefined;
                this.#remoteDownloads.pending.clear();

                for (const page of this.#pages.values()) {
                    if (remotePage(page)) {
                        page.close();
                    }
                }
            };

            this.#remoteRelease = release;

            // Closed before its handler was there: let the computer go now.
            if (chromium.connection.closed) {
                release();

                throw new BrowserError("The shared computer's browser stopped as it started.");
            }

            if (this.#closing) {
                chromium.kill();

                throw new BrowserError("The server is stopping.");
            }

            await chromium.connection
                .send(
                    "Browser.setDownloadBehavior",
                    remote.downloadPath === undefined
                        ? { behavior: "deny" }
                        : {
                              // Each download under its guid: one never writes over another of the same name.
                              behavior: "allowAndName",
                              downloadPath: remote.downloadPath,
                              // A bot's page says what it downloaded, for its call to move it to the bot's folder.
                              eventsEnabled: true,
                          },
                )
                .catch(() => {});
            this.#options.log?.("Browser started on the shared computer");

            return chromium;
        })();

        this.#remote = launching;
        launching.catch(() => {
            if (this.#remote === launching) {
                this.#remote = undefined;
            }
        });

        return launching;
    }

    async #browser(key: string | undefined): Promise<LocalBrowser> {
        const executable = this.executable;

        if (executable === undefined) {
            throw new BrowserError(
                "No Chromium-based browser was found on this machine. Install Chromium or Google Chrome, or set NADI_BROWSER_PATH to a browser's path.",
            );
        }

        await this.#stoppingBrowser;

        const existing = this.#localBrowsers.get(key);

        if (existing !== undefined) {
            return existing;
        }

        if (this.#closing) {
            throw new BrowserError("The server is stopping.");
        }

        const launching = this.#launchBrowser(executable, key);

        this.#localBrowsers.set(key, launching);
        launching.catch(() => {
            if (this.#localBrowsers.get(key) === launching) {
                this.#localBrowsers.delete(key);
            }
        });

        return launching;
    }

    async #launchBrowser(executable: string, key: string | undefined): Promise<LocalBrowser> {
        const extra = [
            ...(this.#options.args ?? []),
            ...((process.env.NADI_BROWSER_ARGS ?? process.env.PI_POCKET_BROWSER_ARGS)
                ?.split(/\s+/)
                .filter(Boolean) ?? []),
        ];
        const profile = profileFolder(executable, this.#options.dataDir);
        let folder: string | undefined;
        let chromium: Chromium | undefined;

        try {
            if (key !== undefined) {
                const root = `${profile}-${key}`;

                await mkdir(root, { recursive: true, mode: 0o700 });
                folder = await mkdtemp(join(root, "downloads-"));
                chromium = await Chromium.launch(executable, root, extra);
            } else {
                chromium = await Chromium.launch(executable, profile, extra);
            }

            return await this.#readyBrowser(chromium, executable, key, folder);
        } catch (error) {
            chromium?.kill();

            if (folder !== undefined) {
                await rm(folder, { recursive: true, force: true }).catch(() => {});
            }

            throw error;
        }
    }

    async #readyBrowser(
        chromium: Chromium,
        executable: string,
        key: string | undefined,
        folder?: string,
    ): Promise<LocalBrowser> {
        if (this.#closing) {
            throw new BrowserError("The server is stopping.");
        }

        const launching = this.#localBrowsers.get(key);
        const downloads =
            folder === undefined
                ? undefined
                : {
                      folder,
                      files: () => new NodeExecutionEnv({ cwd: folder }),
                      pending: new Map<string, { name: string; page: boolean }>(),
                  };

        this.#routeTargets(chromium, false, downloads);

        chromium.connection.onClose = () => {
            if (this.#localBrowsers.get(key) === launching) {
                this.#localBrowsers.delete(key);
            }

            for (const page of this.#pages.values()) {
                if (this.#ownsPage(page, chromium, false)) {
                    page.close();
                }
            }
        };

        if (folder !== undefined) {
            void chromium.exited
                .then(() => rm(folder, { recursive: true, force: true }))
                .catch(() => {});
            await chromium.connection.send("Browser.setDownloadBehavior", {
                behavior: "allowAndName",
                downloadPath: folder,
                eventsEnabled: true,
            });
        }

        this.#options.log?.(`Browser started: ${executable}`);

        return { chromium, ...(downloads === undefined ? {} : { downloads }) };
    }

    /**
     * The conversation's page, opened (and its saved address loaded again) if it was not. `viewport` sizes a page that
     * has no saved size.
     */
    async open(conversationId: number, options: OpenOptions = {}): Promise<BrowserPage> {
        if (this.#closing) {
            throw new BrowserError("The server is stopping.");
        }

        const open = this.page(conversationId);

        if (open !== undefined) {
            return open;
        }

        const opening = this.#opening.get(conversationId);

        if (opening !== undefined) {
            return opening;
        }

        // A caller may stop waiting, but the underlying page open still uses the computer.
        const created = this.use(conversationId, () => this.#create(conversationId, options));

        this.#opening.set(conversationId, created);
        this.#changed(conversationId);

        try {
            const page = await created;

            this.#problems.delete(conversationId);

            return page;
        } catch (error) {
            this.#problems.set(conversationId, describe(error));

            throw error;
        } finally {
            this.#opening.delete(conversationId);
            this.#changed(conversationId);
        }
    }

    async #create(conversationId: number, options: OpenOptions): Promise<BrowserPage> {
        const generation = this.#generation;
        const stale = () => this.#closing || this.#generation !== generation;
        const saved = await this.#options.load?.(conversationId).catch(() => undefined);

        if (stale()) {
            throw new BrowserError("The browser was closed.");
        }

        const { chromium, tabs, remote, signIns, local } = await this.#pageBrowser(conversationId);
        const hostDownloadPath = local?.downloads?.folder;
        const shared = remote || hostDownloadPath !== undefined;
        const connection = chromium.connection;
        let browserContextId = "";
        let targetId: string | undefined;
        let page: BrowserPage | undefined;

        if (!shared) {
            ({ browserContextId } = await connection.send("Target.createBrowserContext", {
                disposeOnDetach: false,
            }));
        }

        try {
            targetId = await this.#pageTarget(chromium, browserContextId, shared, tabs);

            if (shared) {
                browserContextId = (await connection.send("Target.getTargetInfo", { targetId }))
                    .targetInfo.browserContextId;
            }

            const { sessionId } = await connection.send("Target.attachToTarget", {
                targetId,
                flatten: true,
            });

            // A background tab is not painted, so the Browser panel would show nothing: it paints as if in front.
            if (tabs) {
                this.#remoteTabs.add(targetId!);
                await connection.send(
                    "Emulation.setFocusEmulationEnabled",
                    { enabled: true },
                    sessionId,
                );
            }

            page = new BrowserPage({
                conversationId,
                connection,
                session: sessionId,
                target: targetId!,
                context: browserContextId,
                shared,
                httpAuth: signIns,
                userAgent: chromium.userAgent,
                ownAgent: chromium.ownAgent,
                native: tabs,
                ...(hostDownloadPath === undefined ? {} : { hostDownloadPath }),
                ...(this.#options.timings === undefined ? {} : { timings: this.#options.timings }),
                viewport: viewportFrom(saved?.viewport) ??
                    options.viewport ?? { ...VIEWPORTS.desktop },
                changed: () => this.#changed(conversationId),
                saved: (value) => this.#options.save?.(conversationId, value),
            });

            if (local !== undefined) {
                this.#localPages.set(page, local);
            }

            await page.init();

            if (stale()) {
                page.close();

                throw new BrowserError("The browser was closed.");
            }

            this.#pages.set(conversationId, page);
            this.#idleSince = Date.now();
            this.#remoteIdleSince = Date.now();

            if (options.restore !== false && saved?.url !== undefined && saved.url !== "") {
                const restoring = page.navigate(saved.url, { timeoutMs: 15_000 }).catch(() => {});

                if (options.wait !== false) {
                    await restoring;
                }
            }

            return page;
        } catch (error) {
            page?.close();

            if (shared) {
                if (targetId !== undefined) {
                    void connection.send("Target.closeTarget", { targetId }).catch(() => {});
                }
            } else {
                void connection
                    .send("Target.disposeBrowserContext", { browserContextId })
                    .catch(() => {});
            }

            throw error;
        }
    }

    /** A local bot uses the default context of the managed Host browser; other local sessions stay isolated. */
    async #pageBrowser(conversationId: number) {
        const key = this.#options.hostProfile?.(conversationId);

        if (key === undefined && this.#options.remote?.claims(conversationId) === true) {
            return {
                chromium: await this.#remoteBrowser(),
                remote: true,
                tabs: this.#options.remote?.tabs === true,
                signIns: this.#options.remote?.signIns === true,
            };
        }

        const local = await this.#browser(key);

        return { chromium: local.chromium, remote: false, tabs: false, signIns: true, local };
    }

    async #pageTarget(
        chromium: Chromium,
        browserContextId: string,
        shared: boolean,
        tabs: boolean,
    ): Promise<string> {
        const { connection } = chromium;

        if (shared) {
            const { targetId } = await connection.send(
                "Target.createTarget",
                tabs
                    ? { url: "about:blank", background: true }
                    : { url: "about:blank", newWindow: true },
            );

            return targetId;
        }

        await connection
            .send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId })
            .catch(() => {});
        const { targetId } = await connection.send("Target.createTarget", {
            url: "about:blank",
            browserContextId,
        });

        return targetId;
    }

    /** Close a conversation's page. Its saved address stays, to open it again later. */
    async close(conversationId: number): Promise<void> {
        const page = this.#pages.get(conversationId);

        if (page !== undefined) {
            await this.#discard(conversationId, page);
        }
    }

    /** Forget a page and free its browser context, which holds its cookies and storage. */
    async #discard(conversationId: number, page: BrowserPage): Promise<void> {
        if (this.#pages.get(conversationId) === page) {
            this.#pages.delete(conversationId);
        }

        page.close();

        // This machine's browser rests once its own last page closed, whatever the shared one has open.
        if (![...this.#pages.values()].some((each) => !remotePage(each))) {
            this.#idleSince = Date.now();
        }

        this.#changed(conversationId);

        // A window of the shared browser closes alone: its context holds every bot's logins.
        if (remotePage(page)) {
            this.#dropDownloads(page, this.#remoteDownloads);
            this.#remoteIdleSince = Date.now();
            const remote = await this.#remote?.catch(() => undefined);

            await remote?.connection
                .send("Target.closeTarget", { targetId: page.targetId })
                .catch(() => {});

            return;
        }

        const local = this.#localPages.get(page);
        const connection = local?.chromium.connection;

        if (page.hostDownloadPath !== undefined && local?.downloads !== undefined) {
            this.#dropDownloads(page, local.downloads);
            await connection
                ?.send("Target.closeTarget", { targetId: page.targetId })
                .catch(() => {});
        } else {
            await connection
                ?.send("Target.disposeBrowserContext", { browserContextId: page.contextId })
                .catch(() => {});
        }
    }

    /**
     * a closed page's downloads no call will move: the finished ones its calls did not tell of are deleted, and
     * those still going are deleted once they finish (`#downloadDone`).
     */
    #dropDownloads(page: BrowserPage, source: DownloadSource): void {
        const { folder } = source;
        const files = source.files();
        const paths = folder === undefined ? posix : browserPaths(folder);

        for (const download of page.downloads()) {
            const going = source.pending.get(download.guid);

            if (going !== undefined) {
                going.page = true;
            } else if (
                download.state === "completed" &&
                download.seq > page.downloadsTold &&
                folder !== undefined &&
                files !== undefined
            ) {
                void discardDownload(files, download.path ?? paths.join(folder, download.guid));
            }
        }
    }

    #reap(): void {
        const idle = this.#options.idleMs ?? 30 * 60_000;

        for (const [id, page] of this.#pages) {
            if (page.closed || Date.now() - page.usedAt > idle) {
                void this.#discard(id, page);
            }
        }

        // The shared computer's browser stops a few minutes after its last window closed (and lets the computer rest).
        if (
            this.#remote !== undefined &&
            this.#opening.size === 0 &&
            ![...this.#pages.values()].some((page) => remotePage(page)) &&
            Date.now() - this.#remoteIdleSince > 5 * 60_000
        ) {
            void this.#stopRemote();
        }

        // The browser itself stops a few minutes after its last page closed.
        if (
            ![...this.#pages.values()].some((page) => !remotePage(page)) &&
            this.#opening.size === 0 &&
            this.#localBrowsers.size > 0 &&
            Date.now() - this.#idleSince > 5 * 60_000
        ) {
            void this.#stopBrowser();
        }
    }

    /** stop the shared computer's browser. Stopping its `docker exec` closes the pipe, and Chromium saves and exits. */
    async #stopRemote(): Promise<void> {
        const pending = this.#remote;

        this.#remote = undefined;
        const chromium = await pending?.catch(() => undefined);

        this.#remoteRelease?.();
        this.#remoteRelease = undefined;

        if (chromium === undefined) {
            return;
        }

        const tabs = [...this.#remoteTabs];

        this.#remoteTabs.clear();
        await Promise.all(
            tabs.map((targetId) =>
                chromium.connection
                    .send("Target.closeTarget", { targetId }, undefined, 3000)
                    .catch(() => {}),
            ),
        );
        chromium.kill();
        await exitedWithin(chromium, 10_000);
    }

    #stopBrowser(): Promise<void> {
        if (this.#stoppingBrowser !== undefined) {
            return this.#stoppingBrowser;
        }

        const pending = [...this.#localBrowsers.values()];

        this.#localBrowsers.clear();
        const stopped = Promise.all(pending.map((browser) => this.#exitBrowser(browser)))
            .then(() => {})
            .finally(() => {
                this.#stoppingBrowser = undefined;
            });

        this.#stoppingBrowser = stopped;

        return stopped;
    }

    async #exitBrowser(pending: Promise<LocalBrowser>): Promise<void> {
        const local = await pending.catch(() => undefined);

        if (local === undefined) {
            return;
        }

        const { chromium, downloads } = local;

        if (downloads !== undefined) {
            // SIGTERM on Windows is a forced process exit; give Chromium a chance to flush the persistent profile.
            await chromium.connection
                .send("Browser.close", {}, undefined, 1500, false)
                .catch(() => {});
            await exitedWithin(chromium, 3000);
        }

        chromium.kill();
        await exitedWithin(chromium, 4000);
    }

    /** The container and its browser targets are no longer usable; local/host Chrome is unchanged. */
    resetComputer(): void {
        if (!this.#options.remote?.use) {
            return;
        }

        const previous = this.#remote;

        this.#remote = undefined;
        this.#remoteRelease?.();
        this.#remoteRelease = undefined;
        this.#remoteTabs.clear();
        this.#remoteDownloads.pending.clear();
        void previous?.then(
            (chromium) => chromium.kill(),
            () => {},
        );

        for (const [id, page] of this.#pages) {
            if (remotePage(page)) {
                this.#pages.delete(id);
                page.close();
                this.#changed(id);
            }
        }
    }

    /** Close every page and stop the browser, as the server stops or the browser is turned off. */
    async closeAll(options: { final?: boolean } = {}): Promise<void> {
        this.#generation++;

        if (options.final === true) {
            this.#closing = true;
            clearInterval(this.#reaper);
        }

        const ids = [...this.#pages.keys()];

        for (const page of this.#pages.values()) {
            page.close();
        }

        this.#pages.clear();

        if (options.final === true) {
            // After the pages closed, which announces them: nobody listens any more.
            for (const timer of this.#pending.values()) {
                clearTimeout(timer);
            }

            this.#pending.clear();
        }

        await Promise.all([this.#stopBrowser(), this.#stopRemote()]);

        if (options.final !== true) {
            for (const id of ids) {
                this.#changed(id);
            }
        }
    }
}
