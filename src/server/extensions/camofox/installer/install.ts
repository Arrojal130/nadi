import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, HttpError } from "../../../runtime/errors.ts";
import { renameWithRetry } from "../../../runtime/paths.ts";
import {
    loadSettings,
    readSettingsFile,
    runtimeAt,
    type Settings,
    ublockDirectory,
} from "../runtime.ts";
import {
    buildRuntime,
    installTarget,
    PACKAGE_DOWNLOAD_BYTES,
    type Phase,
    probeSqliteBinding,
    type Target,
} from "./assets.ts";
import manifest from "./manifest/package.json" with { type: "json" };

export const CAMOFOX_FILE = "camofox.ts";
const INSTALL_MS = 30 * 60_000;
const RECEIPT = "nadi-install.json";

export type BrowserSettings = Pick<Settings, "disableDefaultAddons" | "isolateBots">;

type Progress = { phase: Phase; downloadedBytes: number };
type RuntimeStatus = {
    state: "not-installed" | "installing" | "installed" | "broken" | "unavailable";
    reason?: string;
    diskBytes?: number;
} & Partial<Progress>;

type Job = {
    controller: AbortController;
    progress: Progress;
    committed?: boolean;
    settled?: Promise<void>;
};

function fileAt(path: string) {
    try {
        return lstatSync(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
    }
}

function directoryAt(path: string): boolean {
    const info = fileAt(path);

    if (info !== undefined && !info.isDirectory()) {
        throw new HttpError(
            409,
            "Camofox's managed paths must be directories, not files or links.",
        );
    }

    return info !== undefined;
}

function installedSize(path: string): number | undefined {
    const file = join(path, RECEIPT);

    if (fileAt(file) === undefined) {
        return undefined; // A manually supplied runtime has no installer receipt.
    }

    const value = JSON.parse(readFileSync(file, "utf8")) as { abi?: unknown; diskBytes?: number };

    if (value.abi !== process.versions.modules) {
        throw new Error(
            "Camofox was installed for a different Node ABI. Reinstall it for this Node version.",
        );
    }

    return value.diskBytes;
}

function requirePackage(
    modules: string,
    name: keyof typeof manifest.overrides,
    entry: string,
): void {
    const pkg = join(modules, name);
    const packageFile = join(pkg, "package.json");

    if (!fileAt(packageFile)?.isFile() || !fileAt(join(pkg, entry))?.isFile()) {
        throw new Error(`Camofox's pinned ${name} files are missing. Repair the runtime.`);
    }

    if (JSON.parse(readFileSync(packageFile, "utf8")).version !== manifest.overrides[name]) {
        throw new Error(`Camofox's ${name} version is wrong. Repair the runtime.`);
    }
}

async function checkManagedPackages(path: string): Promise<void> {
    const modules = join(path, "node_modules");
    const binary = join("build", "Release", "better_sqlite3.node");

    requirePackage(modules, "playwright-core", "index.mjs");
    requirePackage(modules, "better-sqlite3", "lib/index.js");

    const binding = join(modules, "better-sqlite3", binary);

    if (!fileAt(binding)?.isFile()) {
        throw new Error("Camofox's pinned SQLite binary is missing. Repair the runtime.");
    }

    if (fileAt(join(path, RECEIPT)) === undefined) {
        try {
            await probeSqliteBinding(binding);
        } catch {
            throw new Error(
                `Camofox's SQLite binary does not load on Node ${process.versions.node} (ABI ${process.versions.modules}). Repair the runtime.`,
            );
        }
    }
}

function checkLayout(dataDir: string, path: string): void {
    const runtime = runtimeAt(dataDir, path);

    if (!runtime || !fileAt(join(ublockDirectory(runtime.cache), "manifest.json"))?.isFile()) {
        throw new Error(
            "The pinned Camofox browser, server or uBlock Origin is missing or damaged.",
        );
    }
}

async function sizeOf(root: string) {
    let total = 0;

    for (const entry of await readdir(root, { withFileTypes: true, recursive: true })) {
        if (entry.isFile()) {
            total += (await lstat(join(entry.parentPath, entry.name))).size;
        }
    }

    return total;
}

/** Private per-data-directory installer, independent of whether the optional extension is on. */
export class CamofoxInstall {
    readonly #dataDir: string;
    readonly #root: string;
    readonly #runtime: string;
    readonly #previous: string;
    readonly #removed: string;
    readonly #external = process.env.NADI_CAMOFOX_RUNTIME;
    readonly #target = installTarget();
    #job: Job | undefined;
    #lastError: string | undefined;
    #closed = false;

    constructor(dataDir: string) {
        this.#dataDir = dataDir;
        this.#root = resolve(dataDir, "camofox");
        this.#runtime = join(this.#root, "runtime");
        this.#previous = join(this.#root, ".runtime-previous");
        this.#removed = join(this.#root, ".runtime-removed");
    }

    /** Repair the only gap in a directory swap before the extension can select its runtime. */
    recover(): void {
        if (this.#external !== undefined || !directoryAt(this.#root)) {
            return;
        }

        if (!directoryAt(this.#runtime) && directoryAt(this.#previous)) {
            renameWithRetry(this.#previous, this.#runtime);
        }
    }

    async status(enabled: boolean) {
        const target = this.#target;
        const downloadBytes =
            typeof target === "string"
                ? null
                : target.browser.bytes + target.ublock.bytes + target.sqlite.bytes;

        return {
            ...(await this.#runtimeStatus()),
            enabled,
            managed: this.#external === undefined,
            platform: process.platform,
            arch: process.arch,
            downloadBytes,
            estimatedDownloadBytes:
                downloadBytes === null ? null : downloadBytes + PACKAGE_DOWNLOAD_BYTES,
            estimatedDiskBytes: typeof target === "string" ? null : target.estimatedDiskBytes,
        };
    }

    async #runtimeStatus(): Promise<RuntimeStatus> {
        if (this.#job !== undefined) {
            return { state: "installing", ...this.#job.progress };
        }

        try {
            return await this.#inspectRuntime();
        } catch (error) {
            return { state: "broken", reason: this.#lastError ?? describe(error) };
        }
    }

    async #inspectRuntime(): Promise<RuntimeStatus> {
        const path = resolve(this.#external ?? this.#runtime);

        if (this.#external === undefined) {
            directoryAt(this.#root);
        }

        if (this.#external === undefined && !directoryAt(path)) {
            if (this.#lastError !== undefined) {
                return { state: "broken", reason: this.#lastError };
            }

            if (typeof this.#target === "string") {
                return { state: "unavailable", reason: this.#target };
            }

            return { state: "not-installed" };
        }

        checkLayout(this.#dataDir, path);

        if (this.#external === undefined) {
            await checkManagedPackages(path);
        }

        return { state: "installed", diskBytes: installedSize(path), reason: this.#lastError };
    }

    async start(publish: (commit: () => void) => Promise<void>): Promise<void> {
        this.#requireManaged();
        this.recover();

        if (this.#job || (await this.#runtimeStatus()).state === "installed") {
            return;
        }

        if (typeof this.#target === "string") {
            throw new HttpError(409, this.#target);
        }

        if (this.#closed) {
            throw new HttpError(503, "Nadi is shutting down.");
        }

        const job: Job = {
            controller: new AbortController(),
            progress: { phase: "preparing", downloadedBytes: 0 },
        };

        this.#lastError = undefined;
        this.#job = job;
        job.settled = this.#install(job, this.#target, publish).finally(() => {
            this.#job = undefined;
        });
    }

    cancel(): void {
        if (this.#job && !this.#job.committed) {
            this.#job.progress.phase = "cancelling";
            this.#job.controller.abort();
        }
    }

    close(): Promise<void> | undefined {
        this.#closed = true;
        this.#job?.controller.abort();

        return this.#job?.settled;
    }

    async #install(job: Job, target: Target, publish: (commit: () => void) => Promise<void>) {
        const signal = AbortSignal.any([job.controller.signal, AbortSignal.timeout(INSTALL_MS)]);
        let stage: string | undefined;

        try {
            mkdirSync(this.#root, { recursive: true, mode: 0o700 });
            await this.#cleanAbandoned();
            signal.throwIfAborted();
            stage = await mkdtemp(join(this.#root, ".install-"));
            const staged = await buildRuntime({
                stage,
                target,
                signal,
                phase: (phase) => {
                    signal.throwIfAborted();
                    job.progress.phase = phase;
                },
                count: (bytes) => {
                    job.progress.downloadedBytes += bytes;
                },
            });

            checkLayout(this.#dataDir, staged);

            const diskBytes = await sizeOf(staged);

            await writeFile(
                join(staged, RECEIPT),
                JSON.stringify({ abi: process.versions.modules, diskBytes }),
            );
            signal.throwIfAborted();
            job.progress.phase = "activating";
            await publish(() => {
                signal.throwIfAborted();
                this.#commit(staged);
                job.committed = true;
            });
        } catch (error) {
            if (!job.controller.signal.aborted) {
                this.#lastError = `Camofox ${job.progress.phase}: ${describe(error)}`;
            }
        } finally {
            await this.#cleanupAfterInstall(stage);
        }
    }

    #commit(staged: string): void {
        if (directoryAt(this.#runtime)) {
            renameWithRetry(this.#runtime, this.#previous);
        }

        try {
            renameWithRetry(staged, this.#runtime);
        } catch (error) {
            this.recover();

            throw error;
        }
    }

    async #cleanupAfterInstall(stage?: string) {
        try {
            if (stage !== undefined) {
                await rm(stage, { recursive: true, force: true });
            }

            if (directoryAt(this.#runtime)) {
                await rm(this.#previous, { recursive: true, force: true });
            }
        } catch (error) {
            this.#lastError ??= `Camofox could not clean its staging files: ${describe(error)}`;
        }
    }

    async #cleanAbandoned() {
        const names = await readdir(this.#root);

        for (const name of names) {
            if (
                /^\.install-[A-Za-z0-9]{6}$/.test(name) ||
                name === ".runtime-removed" ||
                name === ".runtime-previous"
            ) {
                await rm(join(this.#root, name), { recursive: true, force: true });
            }
        }
    }

    #requireManaged() {
        if (this.#external !== undefined) {
            throw new HttpError(
                409,
                "Camofox uses NADI_CAMOFOX_RUNTIME. Unset it to manage the runtime here.",
            );
        }
    }

    async remove(disable: () => Promise<void>) {
        this.#requireManaged();

        if (this.#job) {
            throw new HttpError(
                409,
                "Cancel the Camofox install and wait for it to stop before removing it.",
            );
        }

        this.recover();
        await disable();

        if (directoryAt(this.#runtime)) {
            await rm(this.#removed, { recursive: true, force: true });
            renameWithRetry(this.#runtime, this.#removed);
        }

        if (directoryAt(this.#root)) {
            await this.#cleanAbandoned();
        }

        this.#lastError = undefined;
    }

    settings(): BrowserSettings {
        directoryAt(this.#root);
        const { disableDefaultAddons, isolateBots } = loadSettings(this.#root);

        return { disableDefaultAddons, isolateBots };
    }

    writeSettings(settings: BrowserSettings) {
        directoryAt(this.#root);
        mkdirSync(this.#root, { recursive: true, mode: 0o700 });
        const old = readSettingsFile(this.#root);
        const tmp = join(this.#root, `.settings-${randomUUID()}.tmp`);

        try {
            writeFileSync(tmp, JSON.stringify({ ...old, ...settings }, null, 4) + "\n", {
                flag: "wx",
                mode: 0o600,
            });
            renameSync(tmp, join(this.#root, "settings.json"));
        } finally {
            rmSync(tmp, { force: true });
        }
    }
}
