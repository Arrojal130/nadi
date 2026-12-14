import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { copyFile, mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { prependPath, resolveNpm } from "../../../../npm-cli.ts";
import {
    BROWSER_RELEASE,
    BROWSER_VERSION,
    camofoxChildEnv,
    ublockDirectory,
} from "../dependencies.ts";
import pins from "./pins.json" with { type: "json" };

// Sum of the registry tarballs in the lockfile; registry metadata and network framing aren't included.
export const PACKAGE_DOWNLOAD_BYTES = 55_111_320;
const PACKAGE_AND_ADDON_DISK_ESTIMATE = 125_000_000;

export type Asset = { url: string; bytes: number; sha256: string };
export type Target = { browser: Asset; sqlite: Asset; ublock: Asset; estimatedDiskBytes: number };
export type Phase =
    "preparing" | "browser" | "ublock" | "sqlite" | "packages" | "activating" | "cancelling";

export function installTarget(): Target | string {
    const key = `${process.platform}-${process.arch}`;
    const browser = (pins.browser as Record<string, (typeof pins.browser)["linux-x64"]>)[key];
    const native = (pins.sqlite as Record<string, Record<string, Asset>>)[key];

    if (!browser || !native) {
        return `Camofox is not available on ${process.platform}/${process.arch}.`;
    }

    const sqlite = native[process.versions.modules];

    if (!sqlite) {
        return `Camofox is not available for Node ${process.versions.node} (ABI ${process.versions.modules}) on this platform.`;
    }

    return {
        browser,
        sqlite,
        ublock: pins.ublock,
        estimatedDiskBytes: browser.extractedBytes + PACKAGE_AND_ADDON_DISK_ESTIMATE,
    };
}

const DOWNLOAD_RETRY_MS = [500, 1500] as const;

class NonRetryableDownloadError extends Error {}

function retryableStatus(status: number): boolean {
    return status === 408 || status === 429 || status >= 500;
}

/** Release size bounds disk use and the pin is checked before any extractor sees the file. */
async function download(
    asset: Asset,
    file: string,
    signal: AbortSignal,
    count: (n: number) => void,
) {
    for (let attempt = 0; ; attempt += 1) {
        let received = 0;

        try {
            const response = await fetch(asset.url, { signal });
            const hash = createHash("sha256");

            if (!response.ok) {
                await response.body?.cancel();
                const message = `Publisher download failed (HTTP ${response.status}).`;

                throw retryableStatus(response.status)
                    ? new Error(message)
                    : new NonRetryableDownloadError(message);
            }

            if (response.body === null) {
                throw new Error(`Publisher download failed (HTTP ${response.status}).`);
            }

            await pipeline(
                Readable.from(response.body),
                async function* (source: AsyncIterable<Buffer>) {
                    for await (const chunk of source) {
                        received += chunk.length;

                        if (received > asset.bytes) {
                            throw new NonRetryableDownloadError(
                                "Download exceeded its pinned size.",
                            );
                        }

                        hash.update(chunk);
                        count(chunk.length);
                        yield chunk;
                    }
                },
                createWriteStream(file, { flags: "wx", mode: 0o600 }),
                { signal },
            );

            if (received !== asset.bytes || hash.digest("hex") !== asset.sha256) {
                throw new NonRetryableDownloadError(
                    "Download did not match its pinned size and SHA-256.",
                );
            }

            return;
        } catch (error) {
            const delay = DOWNLOAD_RETRY_MS[attempt];

            if (
                error instanceof NonRetryableDownloadError ||
                signal.aborted ||
                delay === undefined
            ) {
                throw error;
            }

            if (received > 0) {
                count(-received);
            }

            await rm(file, { force: true });
            await sleep(delay, undefined, { signal });
        }
    }
}

/** No shell, lifecycle scripts or inherited npm config. Reap the command before its staging folder can be removed. */
function run(
    command: string,
    args: string[],
    cwd: string,
    signal: AbortSignal,
    env = camofoxChildEnv(),
) {
    signal.throwIfAborted();

    return new Promise<void>((done, fail) => {
        const child = spawn(command, args, {
            cwd,
            env,
            signal,
            shell: false,
            killSignal: "SIGKILL",
            stdio: ["ignore", "ignore", "pipe"],
            windowsHide: true,
        });
        let error: Error | undefined;
        let tail = "";

        child.stderr.setEncoding("utf8").on("data", (text: string) => {
            tail = (tail + text).slice(-600);
        });
        child.once("error", (cause) => {
            error = cause;
        });
        child.once("close", (code) => {
            if (error !== undefined) {
                fail(error);
            } else if (code === 0) {
                done();
            } else {
                fail(new Error(`${command} failed (exit ${code ?? "unknown"}). ${tail.trim()}`));
            }
        });
    });
}

function extractZip(file: string, cwd: string, signal: AbortSignal) {
    switch (process.platform) {
        case "win32":
            return run("tar.exe", ["-xf", file], cwd, signal);
        case "darwin":
            return run("/usr/bin/ditto", ["-x", "-k", file, cwd], cwd, signal);
        default:
            return run("unzip", ["-q", file], cwd, signal);
    }
}

async function installPackages(stage: string, runtime: string, signal: AbortSignal) {
    for (const name of ["package.json", "package-lock.json"]) {
        await copyFile(new URL(`./manifest/${name}`, import.meta.url), join(runtime, name));
    }

    const env = camofoxChildEnv();

    prependPath(env, dirname(process.execPath));
    const { command, prefixArgs } = resolveNpm({ env, posixOrder: "bundled-first" });

    Object.assign(env, {
        HOME: stage,
        USERPROFILE: stage,
        APPDATA: stage,
        LOCALAPPDATA: stage,
        TMP: stage,
        TEMP: stage,
        TMPDIR: stage,
    });
    await run(
        command,
        [
            ...prefixArgs,
            "ci",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            "--omit=dev",
            "--no-update-notifier",
            "--registry=https://registry.npmjs.org",
            `--userconfig=${join(stage, "user.npmrc")}`,
            `--globalconfig=${join(stage, "global.npmrc")}`,
            `--cache=${join(stage, "npm-cache")}`,
        ],
        runtime,
        signal,
        env,
    );
}

async function installSqlite(archive: string, runtime: string, signal: AbortSignal) {
    const sqlite = join(runtime, "node_modules", "better-sqlite3");

    await run(process.platform === "win32" ? "tar.exe" : "tar", ["-xf", archive], sqlite, signal);
    await run(
        process.execPath,
        ["-e", 'new (require(process.argv[1]))(":memory:").close()', sqlite],
        runtime,
        signal,
    );
}

/** Let Node check a legacy binding's ABI without importing the runtime's JavaScript or starting a browser. */
export function probeSqliteBinding(binary: string): Promise<void> {
    return run(
        process.execPath,
        [
            "-e",
            'if (typeof require(process.argv[1]).Database !== "function") process.exit(1)',
            binary,
        ],
        dirname(binary),
        AbortSignal.timeout(15_000),
    );
}

export async function buildRuntime(options: {
    stage: string;
    target: Target;
    signal: AbortSignal;
    phase: (phase: Phase) => void;
    count: (bytes: number) => void;
}): Promise<string> {
    const { stage, target, signal, phase, count } = options;
    const runtime = join(stage, "runtime");
    const browser = join(runtime, "camoufox");
    const addons = ublockDirectory(browser);
    const archive = join(stage, "asset.zip");
    const native = join(stage, "sqlite.tar.gz");

    await mkdir(browser, { recursive: true });
    phase("browser");
    await download(target.browser, archive, signal, count);
    await extractZip(archive, browser, signal);
    await writeFile(
        join(browser, "version.json"),
        JSON.stringify({ version: BROWSER_VERSION, release: BROWSER_RELEASE }),
    );
    await unlink(archive);

    phase("ublock");
    await download(target.ublock, archive, signal, count);
    await mkdir(addons, { recursive: true });
    await extractZip(archive, addons, signal);

    phase("packages");
    await installPackages(stage, runtime, signal);
    phase("sqlite");
    await download(target.sqlite, native, signal, count);
    await installSqlite(native, runtime, signal);

    return runtime;
}
