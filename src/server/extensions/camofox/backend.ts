import { randomUUID } from "node:crypto";
import {
    type BrowserState,
    type OpenOptions,
    type Saved,
    BrowserError,
} from "../../browser/backend.ts";
import type { BrowserPersistence, ManagedBrowser } from "../../browser/engine.ts";
import { VIEWPORTS } from "../../browser/viewport.ts";
import { CamofoxClient } from "./client.ts";
import type { ComputerCamofox } from "../../nadi/computer/computer-camofox.ts";
import { type Runtime, type Settings, startWorker, type Worker } from "./runtime.ts";
import { CamofoxTab } from "./tab.ts";

type Options = BrowserPersistence & {
    profile(id: number): string;
    workspace(id: number): string;
} & ({ runtime: Runtime; settings: Settings; computer?: never } | { computer: ComputerCamofox });

export class CamofoxBackend implements ManagedBrowser {
    readonly downloadPath = undefined;
    readonly #options: Options;
    readonly #listeners = new Set<(id: number, state: BrowserState) => void>();
    readonly #pages = new Map<number, CamofoxTab>();
    readonly #opening = new Map<number, Promise<CamofoxTab>>();
    readonly #problems = new Map<number, string>();
    #running: Promise<Worker> | undefined;
    #startup: AbortController | undefined;
    #closing: Promise<void> | undefined;
    #closed = false;
    #admission = new AbortController();

    constructor(options: Options) {
        this.#options = options;
    }

    subscribe(listener: (id: number, state: BrowserState) => void): () => void {
        this.#listeners.add(listener);

        return () => this.#listeners.delete(listener);
    }

    #update(id: number, saved?: Saved): void {
        if (saved !== undefined) {
            this.#options.save?.(id, saved);
        }

        const state = this.state(id);

        for (const listener of this.#listeners) {
            listener(id, state);
        }
    }

    state(id: number): BrowserState {
        const page = this.page(id);

        if (page !== undefined) {
            return page.state();
        }

        const problem = this.#problems.get(id);

        return {
            available: true,
            open: false,
            url: "",
            title: "",
            loading: this.#opening.has(id),
            viewport: { ...VIEWPORTS.desktop },
            preset: "desktop",
            canGoBack: false,
            canGoForward: false,
            errors: 0,
            logs: 0,
            ...(problem === undefined ? {} : { problem }),
        };
    }

    page(id: number): CamofoxTab | undefined {
        const page = this.#pages.get(id);

        return page?.closed ? undefined : page;
    }

    use<T>(_id: number, work: () => Promise<T>): Promise<T> {
        return this.#options.computer?.use(work) ?? work();
    }

    #worker(): Promise<Worker> {
        if (this.#running !== undefined) {
            return this.#running;
        }

        const options = this.#options;

        if (options.computer) {
            throw new BrowserError("Computer Camofox uses its in-image runtime.");
        }

        const { runtime, settings, log } = options;
        const startup = new AbortController();

        this.#startup = startup;
        const running = startWorker(runtime, settings, log, startup.signal).finally(() => {
            this.#startup = undefined;
        });

        this.#running = running;
        void running.then(
            (worker) => {
                void worker.exited.then(async () => {
                    if (this.#running !== running) {
                        return;
                    }

                    for (const page of this.#pages.values()) {
                        page.ended();
                    }

                    this.#pages.clear();

                    try {
                        await worker.stop();
                    } catch {
                        log?.("Could not remove the Camofox worker's run folder.");
                    }

                    if (this.#running === running) {
                        this.#running = undefined;
                    }
                });
            },
            () => {
                if (this.#running === running) {
                    this.#running = undefined;
                }
            },
        );

        return running;
    }

    async open(id: number, options: OpenOptions = {}): Promise<CamofoxTab> {
        if (this.#closing !== undefined || this.#closed) {
            throw new BrowserError("The Camofox browser is stopping.");
        }

        const old = this.page(id) ?? this.#opening.get(id);

        if (old !== undefined) {
            return old;
        }

        const opening = this.#create(id, options, this.#admission.signal);

        this.#opening.set(id, opening);
        this.#problems.delete(id);
        this.#update(id);

        try {
            return await opening;
        } catch (error) {
            const problem =
                error instanceof BrowserError ? error.message : "Camofox could not open this page.";
            const hint = "Turn off the Camofox extension to use Chromium in this chat.";
            const message =
                this.#options.computer && !problem.includes("Chromium")
                    ? `${problem} ${hint}`
                    : problem;

            if (this.#opening.get(id) === opening) {
                this.#problems.set(id, message);
            }

            throw this.#options.computer ? new BrowserError(message) : error;
        } finally {
            if (this.#opening.get(id) === opening) {
                this.#opening.delete(id);
                this.#update(id);
            }
        }
    }

    async #create(id: number, options: OpenOptions, signal: AbortSignal): Promise<CamofoxTab> {
        const saved = await this.#options.load?.(id).catch(() => undefined);

        signal.throwIfAborted();
        const computer = this.#options.computer;
        const worker = computer ? undefined : await this.#worker();

        signal.throwIfAborted();
        const client = computer ?? new CamofoxClient(worker!.base, worker!.key);
        const key = this.#options.profile(id);
        const group = `chat-${id}-${randomUUID()}`;
        const viewport = saved?.viewport ?? options.viewport ?? { ...VIEWPORTS.desktop };
        const created = await client.call<{ tabId: string }>("/tabs", {
            body: { userId: key, sessionKey: group },
            timeoutMs: 45_000,
            signal,
        });
        const page = new CamofoxTab({
            client,
            key,
            tab: created.tabId,
            group,
            ...(computer
                ? { computer, conversation: id, admission: signal }
                : { folder: worker!.folder }),
            viewport,
            workspace: () => this.#options.workspace(id),
            update: (saved) => this.#update(id, saved),
        });

        try {
            signal.throwIfAborted();
            await page.setViewport(viewport, { signal });
            signal.throwIfAborted();

            if (saved?.url && options.restore !== false) {
                await page.navigate(saved.url, { wait: options.wait, signal });
            }

            signal.throwIfAborted();
            this.#pages.set(id, page);

            return page;
        } catch (error) {
            if (!signal.aborted || computer) {
                await page.close().catch(() => {});
            }

            throw error;
        }
    }

    async close(id: number): Promise<void> {
        const page = this.#pages.get(id) ?? (await this.#opening.get(id)?.catch(() => undefined));

        if (this.#options.computer) {
            await page?.close();
        }

        this.#pages.delete(id);
        this.#problems.delete(id);

        if (!this.#options.computer) {
            await page?.close();
        }
    }

    closeAll(options: { final?: boolean; force?: AbortSignal } = {}): Promise<void> {
        this.#closed ||= options.final === true;
        this.#closing ??= this.#stop(options.force).finally(() => {
            this.#running = undefined;
            this.#admission = new AbortController();
            this.#closing = undefined;
        });

        return this.#closing;
    }

    reset() {
        this.#problems.clear();

        for (const page of this.#pages.values()) {
            page.ended();
        }

        this.#pages.clear();
    }

    async #stop(force?: AbortSignal): Promise<void> {
        const pending = this.#running;
        const stopped = new BrowserError("The Camofox browser is stopping.");

        this.#admission.abort(stopped);
        this.#startup?.abort(stopped);

        if (this.#options.computer) {
            await Promise.allSettled([...this.#opening.values()]);
            // Manual work shares the worker but does not belong to these chat tabs.
            const pages = Array.from(this.#pages.keys());

            await Promise.all(pages.map((id) => this.close(id)));

            return;
        }

        this.#opening.clear();
        this.reset();
        const worker = await pending?.catch(() => undefined);

        await worker?.stop(force);
    }
}
