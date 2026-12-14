/** Local configuration first, then independent, bounded provider catalogs. */
import { classify as classifyWithDecisions } from "@earendil-works/pi-ai/api/openai-decisions";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { Provider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { NadiApp } from "../../app.ts";
import { codexImages, compatibleImageBase, openAiImages } from "./image-apis.ts";
import {
    endpointCatalog,
    type EndpointCatalog,
    EndpointDiscoveryError,
    type EndpointDiscoveryStatus,
    type EndpointFailure,
    endpointRevision,
    endpointSkipReason,
    modelsRevision,
    readEndpointCatalogs,
    type SavedCatalog,
    writeEndpointCatalogs,
} from "./endpoint-catalog.ts";

const ENDPOINT_REFRESH_MS = 5 * 60_000;
const builtinIds = new Set(builtinProviders().map(({ id }) => id));
const endpointDiscoveryOn = () =>
    (process.env.NADI_STATIC_MODEL_CATALOGS ?? process.env.NOID_STATIC_MODEL_CATALOGS) ===
    undefined;

export interface ModelRefreshResult {
    added: number;
    removed: number;
    total: number;
    offline?: true;
    errors: { provider: string; message: string }[];
    discovery?: Record<string, EndpointDiscoveryStatus>;
}

type Bounded<T> =
    | { value: T }
    | { problem: "timed out" | "failed" | "interrupted"; endpointFailure?: EndpointFailure };

/** A refresh is shared by all tabs; it never changes a session's chosen model or waits for its run. */
export class ModelRefresh {
    readonly #app: NadiApp;
    readonly #timeoutMs: number;
    #pending: Promise<ModelRefreshResult> | undefined;
    #queuedManual: Promise<ModelRefreshResult> | undefined;
    #automatic = false;
    #saved = new Map<string, SavedCatalog>();
    #installing = false;
    #timer?: NodeJS.Timeout;
    readonly #endpoints = new Map<string, EndpointCatalog & { discoverable: boolean }>();
    #imageOnly = new Set<string>();
    #closed = false;
    #epoch = 0;
    #refreshRuntime: ModelRuntime["refresh"] | undefined;
    readonly #controllers = new Set<AbortController>();

    constructor(app: NadiApp, timeoutMs = 8_000) {
        this.#app = app;
        this.#timeoutMs = timeoutMs;
    }

    /** Pi suppresses internally cancelled refresh errors. Track outside refreshes and credential changes so we can retry. */
    watch(models: ModelRuntime): void {
        this.#refreshRuntime = models.refresh.bind(models);

        const changed =
            <Args extends unknown[], Result>(run: (...args: Args) => Promise<Result>) =>
            (...args: Args): Promise<Result> => {
                this.#epoch++;

                return run(...args).finally(() => {
                    this.#epoch++;

                    if (!this.#closed) {
                        void this.#app.refreshClassifierModels();
                    }
                });
            };

        // Registration and unregistration also call the public refresh method, including their fire-and-forget passes.
        const outsideRefresh = changed(this.#refreshRuntime);

        models.refresh = (options) =>
            this.#installing
                ? Promise.resolve({ aborted: false, errors: new Map() })
                : outsideRefresh(options);

        models.login = changed(models.login.bind(models));
        models.logout = changed(models.logout.bind(models));
        models.setRuntimeApiKey = changed(models.setRuntimeApiKey.bind(models));
        models.removeRuntimeApiKey = changed(models.removeRuntimeApiKey.bind(models));
    }

    /** Restore membership from disk before the harness can resume work; never wait for an endpoint. */
    async restore(): Promise<void> {
        const models = this.#app.models;

        if (endpointDiscoveryOn()) {
            this.#saved = readEndpointCatalogs(this.#app.dataDir);
        }

        this.#configureEndpoints(models, models, modelsRevision());
        await models.getAvailable().catch(() => []);
        await this.#app.refreshClassifierModels();
    }

    start(): void {
        this.refreshEndpoints();
        this.#timer = setInterval(() => this.refreshEndpoints(), ENDPOINT_REFRESH_MS).unref();
    }

    /** Speech model IDs discovered for an OpenAI-compatible provider endpoint, if its binding still matches. */
    speechIds(provider: string): readonly string[] {
        const endpoint = this.#endpoints.get(provider);

        if (endpoint !== undefined) {
            return endpoint.speechIds;
        }

        return this.#saved.get(provider)?.speechIds ?? [];
    }

    /** Automatic passes only contact configured endpoints, never the built-in catalogs. */
    refreshEndpoints(provider?: string): void {
        if (
            this.#closed ||
            this.#pending ||
            !endpointDiscoveryOn() ||
            process.env.PI_OFFLINE !== undefined ||
            this.#endpoints.size === 0
        ) {
            return;
        }

        if (provider !== undefined) {
            const catalog = this.#endpoints.get(provider);
            const now = Date.now();

            if (!catalog || now - catalog.lastMiss < 60_000) {
                return;
            }

            catalog.lastMiss = now;
        }

        void this.#startRefresh(true, provider).catch(() => {});
    }

    refresh(): Promise<ModelRefreshResult> {
        if (this.#queuedManual) {
            return this.#queuedManual;
        }

        if (this.#pending && this.#automatic) {
            const manual = () => this.#startRefresh(false);

            this.#queuedManual = this.#pending.then(manual, manual).finally(() => {
                this.#queuedManual = undefined;
            });

            return this.#queuedManual;
        }

        return this.#pending ?? this.#startRefresh(false);
    }

    #startRefresh(automatic: boolean, only?: string): Promise<ModelRefreshResult> {
        this.#automatic = automatic;
        this.#pending = this.#refresh(automatic, only).finally(() => {
            this.#pending = undefined;
        });

        return this.#pending;
    }

    #registerEndpoint(models: ModelRuntime, seed: Provider, configRevision: string): boolean {
        const id = seed.id;
        const registered = models.getRegisteredProviderConfig(id);
        const previous = this.#endpoints.get(id);
        const ours = previous && registered?.models === previous.models;

        if (builtinIds.has(id) || this.#nativeReason(seed, models)) {
            return false;
        }

        if (
            ours &&
            previous.configRevision === configRevision &&
            previous.discoverable === endpointDiscoveryOn()
        ) {
            return true;
        }

        const catalog = endpointCatalog(
            seed,
            configRevision,
            endpointDiscoveryOn() ? this.#saved.get(id) : undefined,
        );

        if (catalog) {
            // Pi dispatches a classifier model only through an implementation registered for its API.
            models.registerProvider(id, {
                models: catalog.models,
                classifiers: { "openai-decisions": { classify: classifyWithDecisions } },
                images: openAiImages,
            });
            this.#endpoints.set(id, { ...catalog, discoverable: endpointDiscoveryOn() });
        }

        return catalog !== undefined;
    }

    #configureEndpoints(
        models: ModelRuntime,
        checked: ModelRuntime,
        configRevision: string | undefined,
    ): void {
        const keep = new Set<string>();

        // One validated local pass below instead of Pi's separate fire-and-forget pass for every registration.
        this.#installing = true;

        try {
            if (configRevision) {
                for (const provider of checked.getProviders()) {
                    if (this.#registerEndpoint(models, provider, configRevision)) {
                        keep.add(provider.id);
                    }
                }
            }

            for (const [id, catalog] of this.#endpoints) {
                if (keep.has(id)) {
                    continue;
                }

                if (models.getRegisteredProviderConfig(id)?.models === catalog.models) {
                    models.unregisterProvider(id);
                }

                this.#endpoints.delete(id);
            }

            this.#configureImages(models, checked, keep);
        } finally {
            this.#installing = false;
        }

        this.#pruneSaved();
    }

    #configureImages(models: ModelRuntime, checked: ModelRuntime, catalogIds: Set<string>): void {
        models.registerProvider("openai", { images: openAiImages });
        models.registerProvider("openai-codex", { images: codexImages });
        const custom = checked
            .getProviders()
            .filter(
                (seed) =>
                    !builtinIds.has(seed.id) &&
                    !catalogIds.has(seed.id) &&
                    compatibleImageBase(seed) &&
                    !models.getRegisteredNativeProvider(seed.id),
            );
        const keep = new Set<string>();

        for (const { id } of custom) {
            if (this.#installCustomImages(models, id)) {
                keep.add(id);
            }
        }

        for (const id of this.#imageOnly) {
            const registration = models.getRegisteredProviderConfig(id);

            if (
                !keep.has(id) &&
                registration?.images === openAiImages &&
                Object.keys(registration).length === 1
            ) {
                models.unregisterProvider(id);
            }
        }

        this.#imageOnly = keep;
    }

    /** Extend skipped/static custom endpoints without changing their models or other APIs. */
    #installCustomImages(models: ModelRuntime, id: string): boolean {
        const registered = models.getRegisteredProviderConfig(id);

        if (!registered?.images?.["openai-images"]) {
            models.registerProvider(id, {
                images: registered?.images
                    ? { ...registered.images, ...openAiImages }
                    : openAiImages,
            });
        }

        return registered === undefined || this.#imageOnly.has(id);
    }

    #pruneSaved(): void {
        const before = this.#saved.size;

        for (const [id, entry] of this.#saved) {
            if (this.#endpoints.get(id)?.binding !== entry.binding) {
                this.#saved.delete(id);
            }
        }

        if (this.#saved.size !== before) {
            try {
                writeEndpointCatalogs(this.#app.dataDir, this.#saved);
            } catch {
                // A stale disk entry still cannot load under a different binding.
            }
        }
    }

    #save(entry: SavedCatalog): void {
        const next = new Map(this.#saved).set(entry.provider, entry);

        writeEndpointCatalogs(this.#app.dataDir, next);
        this.#saved = next;
    }

    async #refresh(automatic: boolean, only?: string): Promise<ModelRefreshResult> {
        const models = this.#app.models;
        const keys = () =>
            new Set(models.getAvailableSnapshot().map((model) => `${model.provider}/${model.id}`));

        if (this.#refreshRuntime === undefined) {
            this.watch(models);
        }

        const before = keys();
        const errors = new Map<string, string>();
        const offline = process.env.PI_OFFLINE !== undefined;

        const result = () => {
            const after = keys();

            return {
                added: [...after].filter((key) => !before.has(key)).length,
                removed: [...before].filter((key) => !after.has(key)).length,
                total: after.size,
                ...(offline ? { offline: true as const } : {}),
                errors: [...errors].map(([provider, message]) => ({ provider, message })),
                discovery: this.#discoveryReport(),
            };
        };

        if (automatic || (await this.#reloadLocal(errors))) {
            await this.#refreshProviders(offline, errors, automatic, only);
        }

        return result();
    }

    async #reloadLocal(errors: Map<string, string>): Promise<boolean> {
        // Scope belongs to Pi settings, not models.json. Read it before publishing refreshed choices.
        await this.#app.settings.reload();
        const models = this.#app.models;
        const refreshRuntime = this.#refreshRuntime!;

        // Pi treats an invalid models.json as empty. Check through its public API before reloading the live runtime,
        // so a typo does not remove working custom providers. No credentials, cache restoration or network here.
        const configRevision = modelsRevision();
        const revision = endpointRevision(configRevision);
        const checked = await this.#bounded(() => ModelRuntime.create({ refreshOnCreate: false }));

        if (this.#closed) {
            return false;
        }

        if (!("value" in checked)) {
            errors.set("Configuration", `Model configuration check ${checked.problem}. Try again.`);

            return false;
        }

        if (
            /Failed to (?:load|parse) models.json|Invalid models.json schema/.test(
                checked.value.getError() ?? "",
            )
        ) {
            errors.set(
                "models.json",
                "Could not load model configuration. Check models.json and try again.",
            );

            return false;
        }

        if (revision !== endpointRevision(modelsRevision())) {
            errors.set("Configuration", "Model configuration changed during refresh. Try again.");

            return false;
        }

        this.#configureEndpoints(models, checked.value, configRevision);
        const local = await this.#bounded(
            (signal) => refreshRuntime({ allowNetwork: false, signal }),
            Math.max(this.#timeoutMs, 8_000),
        );

        if (this.#closed) {
            return false;
        }

        if (/Availability refresh:/.test(models.getError() ?? "")) {
            // A corrupt/unreadable credential store otherwise produces the same misleading error for every catalog.
            errors.set("Sign-ins", "Could not read sign-ins. Check auth.json and try again.");
            this.#app.providers.modelsChanged();

            return false;
        }

        if (!("value" in local)) {
            errors.set("Configuration", `Model reload ${local.problem}. Try again.`);
        } else if (local.value.aborted) {
            errors.set("Configuration", "Model reload was interrupted. Try again.");
        } else {
            for (const provider of local.value.errors.keys()) {
                errors.set(provider, "Could not reload cached models. Try again.");
            }
        }

        this.#app.providers.modelsChanged();

        return true;
    }

    async #refreshProviders(
        offline: boolean,
        errors: Map<string, string>,
        automatic: boolean,
        only?: string,
    ): Promise<void> {
        const models = this.#app.models;
        const providers = models.getProviders().filter(({ id }) => models.hasConfiguredAuth(id));

        // Each provider publishes independently, leaving the others alone.
        await Promise.all(
            providers.map(async ({ id }) => {
                const endpoint = endpointDiscoveryOn() ? this.#endpoints.get(id) : undefined;

                if (automatic && (!endpoint || (only && id !== only))) {
                    return;
                }

                const message = endpoint
                    ? await this.#refreshEndpoint(endpoint, offline)
                    : await this.#refreshNative(id, offline);

                if (this.#closed) {
                    return;
                }

                if (message === undefined) {
                    errors.delete(id);
                } else {
                    errors.set(id, message);
                }

                this.#app.providers.modelsChanged();
            }),
        );
    }

    async #refreshNative(id: string, offline: boolean): Promise<string | undefined> {
        const refreshed = await this.#bounded(async (signal) => {
            for (let attempt = 0; attempt < 2; attempt++) {
                const epoch = this.#epoch;
                const value = await this.#refreshRuntime!({
                    providers: [id],
                    allowNetwork: !offline,
                    force: true,
                    signal,
                });

                if (signal.aborted) {
                    return value;
                }

                if (epoch !== this.#epoch) {
                    continue;
                }

                // A sign-in fixed outside Nadi can leave an old needs-sign-in mark in Nadi.
                if (this.#app.providers.needsSignIn(id) !== undefined) {
                    await this.#app.providers.check(id);
                }

                return value;
            }

            return { aborted: true, errors: new Map<string, Error>() };
        });

        if (!("value" in refreshed)) {
            return `Refresh ${refreshed.problem}. Try again.`;
        }

        if (refreshed.value.aborted) {
            return "Refresh was interrupted. Try again.";
        }

        if (refreshed.value.errors.has(id)) {
            return "Could not refresh models. Check the provider and try again.";
        }

        return undefined;
    }

    async #refreshEndpoint(
        endpoint: EndpointCatalog,
        offline: boolean,
    ): Promise<string | undefined> {
        if (offline) {
            return undefined;
        }

        const models = this.#app.models;
        const epoch = this.#epoch;
        const refreshed = await this.#bounded(async (signal) => {
            const count = await endpoint.discover(
                models,
                signal,
                () => epoch === this.#epoch,
                (entry) => this.#save(entry),
            );

            // Republishes the picker snapshot without re-reading models.json.
            await models.getAvailable(undefined, { signal });

            return count;
        });
        const checkedAt = Date.now();

        if ("value" in refreshed) {
            endpoint.discovery = { state: "fresh", checkedAt, models: refreshed.value };

            return undefined;
        }

        const reason =
            refreshed.endpointFailure ??
            (refreshed.problem === "failed" ? "endpoint unavailable" : refreshed.problem);

        endpoint.discovery = { state: "failed", reason, checkedAt };

        return `Refresh ${refreshed.problem}. Try again.`;
    }

    async #bounded<T>(
        run: (signal: AbortSignal) => Promise<T>,
        timeoutMs = this.#timeoutMs,
    ): Promise<Bounded<T>> {
        if (this.#closed) {
            return { problem: "interrupted" };
        }

        const controller = new AbortController();
        let timer: NodeJS.Timeout | undefined;
        let stop: (() => void) | undefined;

        this.#controllers.add(controller);

        try {
            return await Promise.race([
                run(controller.signal).then(
                    (value) => ({ value }),
                    (error: unknown) => ({
                        problem: "failed" as const,
                        ...(error instanceof EndpointDiscoveryError
                            ? { endpointFailure: error.reason }
                            : {}),
                    }),
                ),
                new Promise<Bounded<T>>((resolve) => {
                    stop = () => resolve({ problem: "interrupted" });
                    controller.signal.addEventListener("abort", stop, { once: true });
                    timer = setTimeout(() => {
                        resolve({ problem: "timed out" });
                        controller.abort();
                    }, timeoutMs);
                }),
            ]);
        } finally {
            clearTimeout(timer);

            if (stop !== undefined) {
                controller.signal.removeEventListener("abort", stop);
            }

            controller.abort();
            this.#controllers.delete(controller);
        }
    }

    #nativeReason(seed: Provider, models: ModelRuntime): EndpointDiscoveryStatus["reason"] {
        const registered = models.getRegisteredProviderConfig(seed.id);
        const endpoint = this.#endpoints.get(seed.id);

        if (seed.auth.oauth) {
            return "OAuth provider";
        }

        if (
            seed.refreshModels ||
            models.getRegisteredNativeProvider(seed.id) ||
            (registered &&
                !this.#imageOnly.has(seed.id) &&
                (!endpoint || registered.models !== endpoint.models))
        ) {
            return "uses native refresh";
        }

        return undefined;
    }

    discovery(seed: Provider): EndpointDiscoveryStatus | undefined {
        if (builtinIds.has(seed.id)) {
            return undefined;
        }

        const models = this.#app.models;
        const endpoint = this.#endpoints.get(seed.id);
        const reason = !endpointDiscoveryOn()
            ? "static catalogs enabled"
            : this.#nativeReason(seed, models);

        if (reason !== undefined) {
            return { state: "skipped", reason };
        }

        const incompatible = endpoint === undefined ? endpointSkipReason(seed) : undefined;

        if (incompatible !== undefined) {
            return { state: "skipped", reason: incompatible };
        }

        if (!models.hasConfiguredAuth(seed.id)) {
            return { state: "skipped", reason: "not signed in" };
        }

        return this.#endpointStatus(seed.id, endpoint);
    }

    #endpointStatus(id: string, endpoint: EndpointCatalog | undefined): EndpointDiscoveryStatus {
        const saved = this.#saved.get(id);
        const cached = endpoint && saved?.binding === endpoint.binding ? saved : undefined;

        if (process.env.PI_OFFLINE !== undefined) {
            return cached
                ? { state: "cached", reason: "offline", models: cached.ids.length }
                : { state: "skipped", reason: "offline" };
        }

        return (
            endpoint?.discovery ??
            (cached
                ? { state: "cached", reason: "cached catalog", models: cached.ids.length }
                : { state: "skipped", reason: "not checked yet" })
        );
    }

    #discoveryReport(): Record<string, EndpointDiscoveryStatus> {
        return Object.fromEntries(
            this.#app.models.getProviders().flatMap((provider) => {
                const status = this.discovery(provider);

                return status === undefined ? [] : [[provider.id, status]];
            }),
        );
    }

    close(): void {
        this.#closed = true;
        clearInterval(this.#timer);

        for (const controller of this.#controllers) {
            controller.abort();
        }
    }
}
