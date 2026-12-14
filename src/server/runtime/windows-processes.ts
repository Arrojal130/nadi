import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { win32 } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { Signal, TaskProcesses, TaskRef } from "./processes.ts";

const exec = promisify(execFile);
const HELPER_TIMEOUT = 15_000;
const STDERR_BYTES = 4096;

interface WindowsJobs {
    shell(): Promise<string>;
    probe(): Promise<void>;
    launch(input: Launch, authorize?: () => void | Promise<void>): Promise<number>;
    member(name: string): Promise<number>;
    stop(name: string): Promise<void>;
}

type Launch = { name: string; shell: string; script: string; cwd: string; env: NodeJS.ProcessEnv };

const jobName = (task: TaskRef) =>
    isJobId(task.windowsJob) ? `Global\\NadiBackground-${task.windowsJob}` : undefined;

function isJobId(value: unknown): value is string {
    // A v1 job could lose its name while it still had members. Its absence is not evidence of termination.
    return (
        typeof value === "string" && /^v2-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
    );
}

function pidFrom(text: string): number {
    const value = Number(text);

    if (!/^\d+$/.test(text) || !Number.isInteger(value) || value > 0xffffffff) {
        throw new Error("Windows did not return valid background job evidence.");
    }

    return value;
}

// CreateProcess takes a command line, not an argv array. Quote as Node/libuv does on Windows.
function winArg(text: string): string {
    const escaped = text.replace(/(\\*)"/g, (_match, slashes: string) => `${slashes}${slashes}\\"`);

    return `"${escaped.replace(/\\+$/g, "$&$&")}"`;
}

function powerShell(): { exe: string; args: string[]; env: NodeJS.ProcessEnv } {
    const root = process.env.SystemRoot;

    if (!root || !win32.isAbsolute(root)) {
        throw new Error("Windows SystemRoot is not set.");
    }

    const script = readFileSync(new URL("./windows-job.ps1", import.meta.url), "utf8");

    return {
        exe: win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        args: [
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            Buffer.from(script, "utf16le").toString("base64"),
        ],
        env: { SystemRoot: root, TEMP: process.env.TEMP, TMP: process.env.TMP },
    };
}

async function jobCommand(action: "probe" | "member" | "stop", name?: string): Promise<string> {
    const ps = powerShell();
    const { stdout } = await exec(ps.exe, ps.args, {
        env: { ...ps.env, NADI_WIN_ACTION: action, NADI_WIN_JOB: name },
        timeout: HELPER_TIMEOUT,
        maxBuffer: 8 * 1024,
        windowsHide: true,
    }).catch((error: NodeJS.ErrnoException & { stderr?: string; signal?: string }) => {
        // execFile's default error message includes the full PowerShell command line.
        const detail = windowsLaunchStderr(error.stderr?.slice(-STDERR_BYTES) ?? "");

        throw new Error(detail || `PowerShell exit: ${error.code ?? error.signal ?? "unknown"}`);
    });

    return stdout.trim();
}

export function windowsLaunchStderr(tail: string): string {
    // Constrained Language can report errors in CLIXML. Keep error text, not progress records.
    return tail
        .replace(/#< CLIXML[^\r\n]*(?:\r?\n)?/gi, "")
        .replace(/<Objs\b[\s\S]*?<\/Objs>/gi, (record) =>
            Array.from(record.matchAll(/<S\b[^>]*\bS="Error"[^>]*>([^<]*)<\/S>/gi), (match) =>
                match[1]!
                    .replace(/_x000[DA]_/gi, " ")
                    .replace(/&quot;/g, '"')
                    .replace(/&amp;/g, "&"),
            ).join("\n"),
        )
        .replace(/^[^\r\n]*<\/Objs>/i, "") // the bounded tail may start inside a record
        .replace(/<Objs\b[\s\S]*$/i, "")
        .trim();
}

async function launch(input: Launch, authorize?: () => void | Promise<void>): Promise<number> {
    const ps = powerShell();
    const child = spawn(ps.exe, ps.args, {
        cwd: input.cwd,
        env: {
            ...ps.env,
            ...input.env,
            NADI_WIN_ACTION: "launch",
            NADI_WIN_JOB: input.name,
            NADI_WIN_SHELL: input.shell,
            NADI_WIN_COMMAND: `${winArg(input.shell)} -c ${winArg(input.script)}`,
        },
        // PowerShell needs its standard pipes; the suspended Bash child breaks away explicitly.
        detached: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        signal: AbortSignal.timeout(HELPER_TIMEOUT),
    });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    let spawnError: string | undefined;
    let stderr = Buffer.alloc(0);

    child.stderr.on("data", (chunk: Buffer) => {
        const last = chunk.subarray(-STDERR_BYTES);
        const overflow = Math.max(0, stderr.length + last.length - STDERR_BYTES);

        stderr = Buffer.concat([stderr.subarray(overflow), last]);
    });
    child.on("error", (error) => {
        spawnError = error.message;
    });
    child.stdin.on("error", () => {});
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let pid = 0;

    try {
        for await (const line of lines) {
            if (line === "ready") {
                await authorize?.();
                child.stdin.end("launch\n");
            } else {
                pid = pidFrom(line);
            }
        }
    } finally {
        child.stdin.end();
        lines.close();
        await closed;
    }

    if (pid === 0) {
        const message = windowsLaunchStderr(stderr.toString("utf8"));
        const detail =
            message ||
            spawnError ||
            `PowerShell exit: ${child.exitCode ?? child.signalCode ?? "unknown"}`;

        throw new Error(`Could not start Git Bash in a Windows background job: ${detail}`);
    }

    return pid;
}

const windowsJobs: WindowsJobs = {
    async shell() {
        const { getShellConfig } = await import("@earendil-works/pi-coding-agent");
        const config = getShellConfig();

        if (config.commandTransport === "stdin" || !win32.isAbsolute(config.shell)) {
            throw new Error(
                "Install Git for Windows to run background tasks (not the WSL bash launcher).",
            );
        }

        return config.shell;
    },
    async probe() {
        pidFrom(await jobCommand("probe"));
    },
    launch,
    async member(name) {
        return pidFrom(await jobCommand("member", name));
    },
    async stop(name) {
        await jobCommand("stop", name);
    },
};

export class WindowsProcesses implements TaskProcesses {
    readonly boot = undefined;
    readonly #jobs: WindowsJobs;
    #shell: string | undefined;
    #observed = new Map<string, { pid: number; at: number }>();

    constructor(jobs: WindowsJobs = windowsJobs) {
        this.#jobs = jobs;
    }

    async unsupported(): Promise<string | undefined> {
        if (this.#shell !== undefined) {
            return undefined;
        }

        try {
            const shell = await this.#jobs.shell();

            await this.#jobs.probe();
            this.#shell = shell;

            return undefined;
        } catch (error) {
            const detail = error instanceof Error ? error.message.slice(0, 512) : "unknown error";

            return `Windows background tasks need Git Bash and Windows PowerShell with access to Job Objects: ${detail}`;
        }
    }

    shell(): string | undefined {
        return this.#shell;
    }

    async spawn(
        script: string,
        cwd: string,
        env: NodeJS.ProcessEnv,
        task: TaskRef,
        authorize?: () => void | Promise<void>,
    ): Promise<{ pid: number }> {
        const name = jobName(task);
        const shell = this.#shell;

        if (name === undefined || shell === undefined) {
            throw new Error("No verified Windows background job or shell.");
        }

        const pid = await this.#jobs.launch({ name, shell, script, cwd, env }, authorize);

        return { pid };
    }

    async #member(task: TaskRef, fresh: boolean): Promise<number | undefined> {
        const name = jobName(task);

        if (name === undefined) {
            return undefined;
        }

        const previous = this.#observed.get(name);

        if (!fresh && previous && Date.now() - previous.at < 1000) {
            return previous.pid;
        }

        try {
            const pid = await this.#jobs.member(name);

            if (this.#observed.size >= 64) {
                this.#observed.clear();
            }

            this.#observed.set(name, { pid, at: Date.now() });

            return pid;
        } catch {
            this.#observed.delete(name);

            return undefined;
        }
    }

    async members(task: TaskRef, fresh = false): Promise<number[] | undefined> {
        const pid = await this.#member(task, fresh);

        if (pid === undefined) {
            return undefined;
        }

        return pid === 0 ? [] : [pid];
    }

    aliveSync(task: TaskRef): boolean {
        return (this.#observed.get(jobName(task) ?? "")?.pid ?? 0) > 0;
    }

    async signal(task: TaskRef, _signal: Signal, authorize?: () => void): Promise<void> {
        const name = jobName(task);

        if (name === undefined) {
            return;
        }

        // Do not feed even a recently verified PID to taskkill. The kernel applies the stop to a job handle.
        authorize?.();
        this.#observed.delete(name);
        await this.#jobs.stop(name);
    }

    async killSpawned(task: TaskRef): Promise<void> {
        await this.signal(task, "SIGKILL");
    }

    async find(task: TaskRef): Promise<{ pid: number } | null | undefined> {
        const pid = await this.#member(task, true);

        if (pid === undefined) {
            return undefined;
        }

        return pid === 0 ? null : { pid };
    }

    // Members cannot leave a Windows job; no POSIX-style process groups or marker scan.
    async left(): Promise<number[]> {
        return [];
    }

    async stillLeft(): Promise<number[]> {
        return [];
    }

    close(): void {
        this.#observed.clear();
    }
}
