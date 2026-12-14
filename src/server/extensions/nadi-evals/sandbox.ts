import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { pipeline } from "node:stream/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import type { NadiHost } from "../../extension-runtime/host.ts";
import { EvalError, evalError, sha256, type TrialConfigSummary } from "./config.ts";
import { INPUT_BYTES } from "./inputs.ts";

export const WORKSPACE = "/home/nadi/work";
export const EVALUATOR_DIR = "/home/nadi/evaluator";
const RUN_LABEL = "nadi.eval.run";
const INSTANCE_LABEL = "nadi.eval.instance";
const LIST = ["ps", "-a", "--no-trunc"] as const;

// Quiesce writers in the trial PID namespace; spool opaque bytes without unpacking on the host.
const CAPTURE_WORKSPACE = `kill -STOP -1 2>/dev/null || for p in /proc/[0-9]*; do
        case "\${p#/proc/}" in 1|$$) continue;; esac
        [ ! -e "$p" ] || exit 1
    done
    exec /usr/bin/tar -cf - -C ${WORKSPACE} .`;

type Descriptor = ReturnType<NadiHost["computerDocker"]>;
export type Docker = (args: readonly string[], input?: NodeJS.ReadableStream) => Promise<string>;
export type DockerBinary = (
    args: readonly string[],
    destPath: string,
    signal: AbortSignal,
) => Promise<void>;
type ConnectionLease = { env: ExecutionEnv; close: () => void };
type TrialLaunch = { run: string; trial: string; config: TrialConfigSummary; image: string };
export type SandboxOptions = {
    docker?: Docker;
    dockerBinary?: DockerBinary;
    connect?: typeof connect;
};
const execute = promisify(execFile);

export class SandboxCleanupError extends EvalError {}

export function dockerCommand(binary: string): Docker {
    return (args, input) =>
        new Promise((resolve, reject) => {
            const child = spawn(binary, args, {
                stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            let failure: Error | undefined;

            const stop = (error: Error) => {
                failure ??= error;
                child.kill("SIGKILL");
            };

            const timer = setTimeout(
                () => stop(new Error("Eval Docker command timed out.")),
                60_000,
            );

            child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
                stdout += chunk;

                if (stdout.length > 128 * 1024) {
                    stop(new Error("Eval Docker command returned too much output."));
                }
            });
            child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
                stderr = (stderr + chunk).slice(-2048);
            });
            child.on("error", (error) => {
                failure ??= error;
            });
            child.on("close", (code) => {
                clearTimeout(timer);

                if (failure || code !== 0) {
                    reject(failure ?? new Error(stderr.trim() || "Eval Docker command failed."));
                } else {
                    resolve(stdout.trim());
                }
            });

            if (input) {
                input.once("error", stop);
                child.stdin!.on("error", (error) => {
                    failure ??= error;
                });
                input.pipe(child.stdin!);
                child.once("close", () => child.stdin!.destroy());
            }
        });
}

function dockerBinaryCommand(binary: string): DockerBinary {
    return async (args, destPath, stop) => {
        const signal = AbortSignal.any([stop, AbortSignal.timeout(60_000)]);

        signal.throwIfAborted();
        const child = spawn(binary, args, {
            stdio: ["ignore", "pipe", "ignore"],
            signal,
            killSignal: "SIGKILL",
        });
        const exited = new Promise<number | null>((resolve) => child.on("close", resolve));

        // Spawn/abort errors still emit close. Wait for both the child and the file stream.
        child.on("error", () => {});
        const captured = pipeline(
            child.stdout,
            async function* (source: AsyncIterable<Buffer>) {
                let bytes = 0;

                for await (const chunk of source) {
                    bytes += chunk.length;

                    if (bytes > INPUT_BYTES) {
                        evalError("Captured trial workspace exceeds byte limit.");
                    }

                    yield chunk;
                }
            },
            createWriteStream(destPath, { mode: 0o600, flags: "wx" }),
            { signal },
        ).catch((error: unknown) => {
            child.kill("SIGKILL");

            return error;
        });
        const [code, error] = await Promise.all([exited, captured]);

        if (error) {
            throw error;
        }

        if (code !== 0) {
            evalError("Could not capture trial workspace.");
        }
    };
}

function connect(
    engine: Descriptor,
    id: string,
    cid: string,
    timeoutSeconds: number,
): ConnectionLease {
    const connection = new Connection({
        command: async () => [
            engine.binary,
            ...engine.hostArgs,
            "exec",
            "-i",
            cid,
            "/opt/pi-env/pi-env",
        ],
    });
    const env = new RemoteExecutionEnv({ connection, id, cwd: WORKSPACE });
    const base = env.exec.bind(env);

    // Limit individual tools without changing Pi Durable's coding tools; all paths still belong to this container.
    env.exec = (command, options, ctx) =>
        base(
            command,
            {
                ...options,
                timeout: Math.min(options?.timeout ?? timeoutSeconds, timeoutSeconds),
            },
            ctx,
        );

    return { env, close: () => connection.close() };
}

function launchArgs(launch: TrialLaunch, instance: string, name: string, verifier: boolean) {
    const { run, trial, config, image } = launch;
    const volume = verifier ? WORKSPACE : "/home/nadi";

    return [
        "run",
        "-d",
        "--rm",
        "--pull=never",
        "--name",
        name,
        "--label",
        "nadi.eval=1",
        "--label",
        `${INSTANCE_LABEL}=${instance}`,
        "--label",
        `${RUN_LABEL}=${run}`,
        "--label",
        `nadi.eval.trial=${trial}`,
        "--tmpfs",
        `${volume}:rw,uid=1000,gid=1000,size=512m`,
        ...(verifier
            ? [
                  "-e",
                  `NADI_EVALUATOR=${EVALUATOR_DIR}`,
                  "--tmpfs",
                  `${EVALUATOR_DIR}:rw,nodev,nosuid,mode=0755,size=20m`,
              ]
            : ["--entrypoint", "/usr/bin/env"]),
        `--network=${verifier || config.network === "deny" ? "none" : "bridge"}`,
        "--user",
        "1000:1000",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=256",
        `--memory=${config.sandbox.memoryMax}`,
        `--cpus=${config.sandbox.cpuQuota / 100}`,
        "--read-only",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=256m",
        image,
        "sh",
        "-c",
        verifier ? "exec sleep infinity" : `mkdir -p ${WORKSPACE} && exec sleep infinity`,
    ];
}

async function streamArchive(docker: Docker, cid: string, archive: string, destDir: string) {
    const input = createReadStream(archive);

    try {
        const user = destDir === EVALUATOR_DIR ? ["--user", "0:0"] : [];

        await docker(
            ["exec", "-i", ...user, cid, "tar", "-xpf", "-", "--no-same-owner", "-C", destDir],
            input,
        );
    } finally {
        input.destroy();
    }
}

async function loadWorkspace(docker: Docker, cid: string, workspace: string, signal: AbortSignal) {
    const archive = join(dirname(workspace), "input.tar");

    await execute("tar", ["-cf", archive, "-C", workspace, "."], { timeout: 30_000, signal });
    signal.throwIfAborted();
    await streamArchive(docker, cid, archive, WORKSPACE);
    signal.throwIfAborted();
    const baseRef = (
        await docker([
            "exec",
            cid,
            "sh",
            "-c",
            `cd ${WORKSPACE} && git init -q && git add -A -f && git -c user.name=nadi-eval -c user.email=eval@local commit --allow-empty -qm 'Frozen eval start' && git rev-parse HEAD`,
        ])
    ).trim();

    if (!/^[a-f0-9]{40}$/.test(baseRef)) {
        evalError("Could not record the eval container's baseline commit.");
    }

    return baseRef;
}

export class EvalSandbox {
    readonly #engine: Descriptor;
    readonly #docker: Docker;
    readonly #dockerBinary: DockerBinary;
    readonly #connect: typeof connect;
    readonly #instance: string;

    constructor(host: Pick<NadiHost, "computerDocker" | "dataDir">, options: SandboxOptions = {}) {
        const engine = host.computerDocker();
        const docker = options.docker ?? dockerCommand(engine.binary);
        const dockerBinary = options.dockerBinary ?? dockerBinaryCommand(engine.binary);

        this.#engine = engine;
        this.#docker = (args, input) => docker([...engine.hostArgs, ...args], input);
        this.#dockerBinary = (args, dest, signal) =>
            dockerBinary([...engine.hostArgs, ...args], dest, signal);
        this.#connect = options.connect ?? connect;
        this.#instance = sha256(host.dataDir).slice(0, 12);
    }

    async #image(): Promise<string> {
        const engine = this.#engine;
        let image: string | undefined;

        try {
            image = engine.currentImage
                ? await engine.currentImage()
                : await this.#docker(["image", "inspect", "--format", "{{.Id}}", engine.image]);
        } catch {
            // A configured canonical resolver is authoritative even when it cannot answer.
        }

        if (!image || !/^sha256:[a-f0-9]{64}$/.test(image)) {
            return evalError(
                "The current Computer image is unavailable for Evals. Start or reconcile Computer first.",
            );
        }

        return image;
    }

    async #remove(id: string) {
        try {
            await this.#docker(["rm", "-f", id]);
        } catch (error) {
            if (!/no such container/i.test(String(error))) {
                throw new SandboxCleanupError(
                    "Could not remove an eval container. Check Docker and reload Evals before starting more trials.",
                );
            }
        }
    }

    /** Read only an exact pre-cutover run. Never send these IDs to the canonical reaper. */
    async #hasLegacyRun(run: string): Promise<boolean> {
        const output = await this.#docker([
            ...LIST,
            "--filter",
            "label=noid.eval=1",
            "--filter",
            `label=noid.eval.instance=${this.#instance}`,
            "--filter",
            `label=noid.eval.run=${run}`,
            "--format",
            '{{.ID}} {{.Label "noid.eval"}} {{.Label "noid.eval.instance"}} {{.Label "noid.eval.run"}}',
        ]);

        return output.split("\n").some((line) => {
            const [id, flag, instance, reportedRun] = line.trim().split(/\s+/);

            return (
                /^[a-f0-9]{64}$/.test(id!) &&
                flag === "1" &&
                instance === this.#instance &&
                reportedRun === run
            );
        });
    }

    /** A stop tears down the connection and container even while a tool or verifier is still waiting. */
    async open(
        run: string,
        trial: string,
        config: TrialConfigSummary,
        workspace: string,
        signal: AbortSignal,
    ) {
        signal.throwIfAborted();

        if (await this.#hasLegacyRun(run)) {
            evalError(
                `Eval run ${run} still has a pre-cutover container. Settle it before retrying.`,
            );
        }

        const launch = { run, trial, config, image: await this.#image() };
        const container = await this.#launch(launch, signal, (id) =>
            loadWorkspace(this.#docker, id, workspace, signal),
        );

        return {
            env: container.env,
            baseRef: container.data,
            close: container.close,
            verify: (grader: string | undefined, stop: AbortSignal) =>
                this.#verify(launch, container, grader, stop),
        };
    }

    async #launch<T>(
        launch: TrialLaunch,
        signal: AbortSignal,
        prepare: (id: string) => Promise<T>,
        verifier = false,
    ) {
        signal.throwIfAborted();
        const suffix = verifier ? "-v" : "";
        const name = `nadi-eval-${launch.run.slice(0, 8)}-${launch.trial}${suffix}-${randomUUID().slice(0, 8)}`;
        let id = name;
        let lease: ConnectionLease | undefined;
        let detached: Promise<void> | undefined;
        let closing: Promise<void> | undefined;
        const detach = () => (detached ??= this.#detach(lease));
        const close = () =>
            (closing ??= detach()
                .finally(() => this.#remove(id))
                .finally(disarmAbort));

        const abort = () => {
            void close().catch(() => {});
        };

        const disarmAbort = () => signal.removeEventListener("abort", abort);

        try {
            const cid = await this.#docker(launchArgs(launch, this.#instance, name, verifier));

            if (!/^[a-f0-9]{64}$/.test(cid)) {
                evalError("Docker did not return an eval container id.");
            }

            id = cid;
            signal.addEventListener("abort", abort, { once: true });
            signal.throwIfAborted();
            const data = await prepare(id);

            signal.throwIfAborted();
            lease = this.#connect(
                this.#engine,
                `nadi:eval:${launch.run}:${launch.trial}`,
                id,
                launch.config.sandbox.timeoutSeconds,
            );

            // Setup timeout must not act as the opened trial's lifetime signal.
            if (!verifier) {
                disarmAbort();
            }

            return { id, detach, close, env: lease.env, data };
        } catch (error) {
            await close();

            throw error;
        }
    }

    async #verify(
        launch: TrialLaunch,
        parent: { id: string; detach: () => Promise<void>; close: () => Promise<void> },
        graderDir: string | undefined,
        signal: AbortSignal,
    ) {
        signal.throwIfAborted();
        const temp = await mkdtemp(join(tmpdir(), "nadi-eval-verify-"));
        const workArchive = join(temp, "work.tar");

        try {
            await parent.detach();
            const capture = ["exec", parent.id, "sh", "-c", CAPTURE_WORKSPACE];

            await this.#dockerBinary(capture, workArchive, signal);
            await parent.close();
            const container = await this.#launch(
                launch,
                signal,
                async (id) => {
                    await streamArchive(this.#docker, id, workArchive, WORKSPACE);

                    if (graderDir !== undefined) {
                        const archive = join(temp, "grader.tar");

                        await execute(
                            "tar",
                            ["-cf", archive, "--mode=a=rX", "-C", graderDir, "."],
                            { timeout: 30_000, signal },
                        );
                        signal.throwIfAborted();
                        await streamArchive(this.#docker, id, archive, EVALUATOR_DIR);
                    }
                },
                true,
            );

            return { env: container.env, image: launch.image, close: container.close };
        } finally {
            await rm(temp, { recursive: true, force: true });
        }
    }

    async #detach(lease: ConnectionLease | undefined) {
        try {
            await lease?.env.cleanup(BACKGROUND_CONTEXT);
        } finally {
            lease?.close();
        }
    }

    async reap(activeRuns: () => Promise<ReadonlySet<string>>, forRun?: string) {
        const output = await this.#docker([
            ...LIST,
            "--filter",
            "label=nadi.eval=1",
            "--filter",
            `label=${INSTANCE_LABEL}=${this.#instance}`,
            ...(forRun === undefined ? [] : ["--filter", `label=${RUN_LABEL}=${forRun}`]),
            "--format",
            `{{.ID}} {{.Label "${RUN_LABEL}"}}`,
        ]);
        const active = await activeRuns();

        for (const line of output.split("\n")) {
            const [id, run] = line.trim().split(/\s+/);

            if (
                /^[a-f0-9]{64}$/.test(id!) &&
                run &&
                !active.has(run) &&
                (forRun === undefined || run === forRun)
            ) {
                await this.#remove(id!);
            }
        }

        return forRun !== undefined && (await this.#hasLegacyRun(forRun));
    }
}
