import type { Browsers, BrowsersOptions } from "../browser.ts";
import {
    type BrowserBackend,
    BrowserError,
    type BrowserState,
    type OpenOptions,
} from "./backend.ts";

export type BrowserPersistence = Pick<BrowsersOptions, "load" | "save" | "log">;
export type ManagedBrowser = BrowserBackend &
    Pick<Browsers, "subscribe" | "close"> & {
        closeAll(options?: { final?: boolean; force?: AbortSignal }): Promise<void>;
    };
export type BrowserEngine = (persistence: BrowserPersistence) => ManagedBrowser;

type Listener = (id: number, state: BrowserState) => void;

type ComputerLane = {
    engine: ManagedBrowser;
    eligible(id: number): boolean;
    enabled(): boolean;
    available(): boolean;
    prepare(): Promise<unknown>;
    reset(): void;
};

/** Keeps the core route as the fallback; optional engine eligibility is independent of that route. */
export class BrowserEngines implements ManagedBrowser {
    readonly #core: Browsers;
    readonly #persistence: BrowserPersistence;
    readonly #alternateEligible: (id: number) => boolean;
    readonly #listeners = new Set<Listener>();
    readonly #hostPages = new Set<number>();
    readonly #computer?: ComputerLane;
    readonly #computerPages = new Set<number>();
    #computerRetiring = Promise.resolve();
    #computerReady = true;
    #alternate: ManagedBrowser | undefined;
    #factory: BrowserEngine | undefined;
    #unsubscribe: (() => void) | undefined;
    #retiring = Promise.resolve();
    readonly #force = new AbortController();
    #closed = false;

    constructor(
        core: Browsers,
        persistence: BrowserPersistence,
        alternateEligible = (id: number) => core.usesHostProfile(id),
        computer?: ComputerLane,
    ) {
        this.#core = core;
        this.#persistence = persistence;
        this.#alternateEligible = alternateEligible;
        core.subscribe((id, state) => this.#update(id, core, state));
        this.#computer = computer;
        computer?.engine.subscribe((id, state) => this.#update(id, computer.engine, state));
    }

    setEngine(factory: BrowserEngine | undefined): void {
        const previous = this.#alternate;
        const next = this.#closed ? undefined : factory?.(this.#persistence);

        if (previous === next) {
            this.#factory = next === undefined ? undefined : factory;

            return;
        }

        this.#unsubscribe?.();
        this.#alternate = next;
        this.#factory = next === undefined ? undefined : factory;
        this.#unsubscribe = next?.subscribe((id, state) => this.#update(id, next, state));

        if (previous !== undefined) {
            // A reloaded engine must not open the same on-disk profile while the old one is saving it.
            const close = previous
                .closeAll({ final: true, force: this.#force.signal })
                .catch(() => {
                    this.#persistence.log?.("The extension browser did not stop cleanly.");
                });

            this.#retiring = Promise.all([this.#retiring, close]).then(() => {});
        }

        for (const id of this.#hostPages) {
            const engine = this.#engine(id);

            if (engine !== this.#core) {
                void this.#core.close(id);
            }

            this.#update(id, engine, engine.state(id));
        }
    }

    #engine(id: number): ManagedBrowser {
        const computer = this.#computer;

        if (computer?.eligible(id) && computer.enabled() && computer.available()) {
            return computer.engine;
        }

        return this.#alternate !== undefined && this.#alternateEligible(id)
            ? this.#alternate
            : this.#core;
    }

    #update(id: number, engine: ManagedBrowser, state: BrowserState): void {
        if (this.#engine(id) !== engine) {
            return;
        }

        if (this.#alternateEligible(id) && (state.open || state.loading)) {
            this.#hostPages.add(id);
        } else {
            this.#hostPages.delete(id);
        }

        if (this.#computer?.eligible(id)) {
            if (state.open || state.loading) {
                this.#computerPages.add(id);
            } else {
                this.#computerPages.delete(id);
            }
        }

        for (const listener of this.#listeners) {
            listener(id, state);
        }
    }

    subscribe(listener: Listener): () => void {
        this.#listeners.add(listener);

        return () => this.#listeners.delete(listener);
    }

    state(id: number): BrowserState {
        return this.#engine(id).state(id);
    }

    page(id: number) {
        const engine = this.#engine(id);

        if (engine === this.#computer?.engine && !this.#computerReady) {
            return undefined;
        }

        return engine.page(id);
    }

    async open(id: number, options?: OpenOptions) {
        const computer = this.#computer;

        if (computer?.eligible(id) && computer.enabled()) {
            await computer.prepare();
        }

        const engine = this.#engine(id);

        if (engine !== this.#core) {
            if (engine === computer?.engine) {
                await this.#computerRetiring;
                this.#requireEngine(id, engine);
                await this.#core.close(id);
            } else {
                await this.#retiring;
            }

            this.#requireEngine(id, engine);
        }

        const page = await engine.open(id, options);

        // The switch can happen while a browser is still starting. Do not hand out the old page.
        if (this.#engine(id) !== engine && engine.page(id) === page) {
            await engine.close(id);
        }

        this.#requireEngine(id, engine);

        if (page.closed) {
            throw new BrowserError("The browser page closed. Open the browser again.");
        }

        if (this.#alternateEligible(id)) {
            this.#hostPages.add(id);
        }

        return page;
    }

    #requireEngine(id: number, engine: ManagedBrowser): void {
        if (
            this.#closed ||
            this.#engine(id) !== engine ||
            (engine === this.#computer?.engine && !this.#computerReady)
        ) {
            throw new BrowserError("The browser engine changed. Open the browser again.");
        }
    }

    use<T>(id: number, work: () => Promise<T>): Promise<T> {
        return this.#engine(id).use(id, work);
    }

    usesHostProfile(id: number): boolean {
        const engine = this.#engine(id);

        return (
            engine === this.#alternate || (engine === this.#core && this.#core.usesHostProfile(id))
        );
    }

    get downloadPath() {
        return this.#core.downloadPath;
    }

    get computerBrowserWatched() {
        return this.#core.computerBrowserWatched;
    }

    resetComputer(): void {
        this.#core.resetComputer();
    }

    async close(id: number): Promise<void> {
        const alternate = this.#alternateEligible(id) ? this.#alternate : undefined;

        await Promise.all([
            this.#core.close(id),
            alternate?.close(id),
            this.#computer?.engine.close(id),
        ]);
    }

    resetComputerCamofox(): void {
        this.#computer?.reset();
    }

    /** Settings/choice changes retire chat tabs. Manual tabs are not owned by the route. */
    retireComputer(after: () => Promise<void>): Promise<void> {
        const computer = this.#computer;

        if (!computer) {
            return after();
        }

        this.#computerReady = false;
        const previous = this.#computerRetiring;

        this.#computerRetiring = previous
            .catch(() => {})
            .then(async () => {
                await computer.engine.closeAll();
                await after();

                for (const id of this.#computerPages) {
                    if (this.#engine(id) === computer.engine) {
                        await this.#core.close(id);
                    }
                }

                this.#computerReady = true;
            })
            .finally(() => {
                for (const id of this.#computerPages) {
                    const engine = this.#engine(id);

                    this.#update(id, engine, engine.state(id));
                }
            });

        return this.#computerRetiring;
    }

    /** Detach the optional engine and wait for its checkpoint before changing its runtime files. */
    retireAlternate(replacement?: BrowserEngine): Promise<void> {
        this.setEngine(replacement);

        return this.#retiring;
    }

    /** Clear a temporary placeholder engine if reload did not register a replacement. */
    clearEngine(factory: BrowserEngine): void {
        if (this.#factory === factory) {
            this.setEngine(undefined);
        }
    }

    /** Begin the extension's checkpoint while the app closes its other resources, with its lock still held. */
    stopExtension(force = false): Promise<void> {
        if (force) {
            this.#force.abort();
        }

        this.#closed = true;

        return this.retireAlternate();
    }

    async closeAll(options: { final?: boolean } = {}): Promise<void> {
        const alternate = options.final
            ? this.stopExtension()
            : this.#alternate?.closeAll({ ...options, force: this.#force.signal });

        const computer = options.final ? undefined : this.#computer?.engine.closeAll(options);

        await Promise.all([this.#core.closeAll(options), alternate, computer, this.#retiring]);
    }
}
