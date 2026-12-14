/** Read-only setup checks. Never start the launcher, open the Nadi store, or resolve provider secrets. */
import { spawnSync } from "node:child_process";
import { accessSync, constants, lstatSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { dataDir } from "../data-dir.ts";
import { formatEssentialsSummary, probeHostEssentials } from "../essentials.ts";
import { refuseDuringRestore } from "../restore-marker.ts";
import { findBrowser } from "../server/browser/discovery.ts";
import { findExecutable, findTailscale, tailscaleInstallHelp } from "./access.ts";
import { checkedPort, defaultPort, fail } from "./options.ts";
import { isNadiRunning } from "./running.ts";

const HELP = `Usage: nadi doctor [--data DIR] [--port N] [--essentials] [--json]
Check a local Nadi setup without starting it or changing its data directory.`;
const INSTALL = "Run install.sh (Linux/macOS) or install.ps1 (Windows) from this folder.";
const PROVIDER_FIX = "Start Nadi and connect a model provider in Settings → Providers.";

type Check = {
    id: string;
    status: "ok" | "missing" | "optional";
    blocking: boolean;
    detail: string;
    fix?: string;
};

const ok = (id: string, detail: string): Check => ({ id, status: "ok", blocking: false, detail });
const missing = (id: string, detail: string, fix: string, blocking = false): Check => ({
    id,
    status: "missing",
    blocking,
    detail,
    fix,
});
const optional = (id: string, detail: string, fix: string): Check => ({
    id,
    status: "optional",
    blocking: false,
    detail,
    fix,
});

function commandWorks(binary: string, args: string[], env = process.env): boolean {
    return (
        spawnSync(binary, args, { stdio: "ignore", timeout: 5000, windowsHide: true, env })
            .status === 0
    );
}

function dependencyReadable(name: string): void {
    try {
        accessSync(fileURLToPath(import.meta.resolve(name)), constants.R_OK);

        return;
    } catch {
        // CLI-only packages (such as samskara) expose bin entries without a JS main entry.
    }

    const manifestPath = fileURLToPath(import.meta.resolve(`${name}/package.json`));

    accessSync(manifestPath, constants.R_OK);
    const pkg = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        bin?: string | Record<string, string>;
    };
    const bins =
        typeof pkg.bin === "string"
            ? [pkg.bin]
            : pkg.bin !== undefined
              ? Object.values(pkg.bin)
              : [];

    if (bins.length === 0) {
        throw new Error(`Dependency ${name} has no main or bin entry.`);
    }

    for (const rel of bins) {
        accessSync(join(dirname(manifestPath), rel), constants.R_OK);
    }
}

async function dependencies() {
    try {
        const { dependencies } = JSON.parse(
            readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
        ) as {
            dependencies: Record<string, string>;
        };

        for (const name of Object.keys(dependencies)) {
            dependencyReadable(name);
        }

        const pi = await import("@earendil-works/pi-coding-agent");

        return { pi, check: ok("dependencies", "npm runtime dependencies found.") };
    } catch {
        return {
            check: missing(
                "dependencies",
                "The npm dependencies are missing or could not load.",
                INSTALL,
                true,
            ),
        };
    }
}

type Pi = typeof import("@earendil-works/pi-coding-agent");

export function shellCheck(pi: Pi | undefined): Check {
    const fix =
        process.platform === "win32"
            ? "Install Git for Windows (includes Git Bash): https://git-scm.com/download/win; reopen PowerShell."
            : "Install Bash with your OS package manager and put it on PATH.";

    if (pi === undefined) {
        return missing("shell", "Could not check the bot shell.", INSTALL);
    }

    try {
        const config = pi.getShellConfig();
        // Git Bash on Windows (Pi 1.8) takes its command in the variable Pi names, not after the arguments.
        const inEnv = config.commandTransport === "env";

        // Match Windows background jobs: the legacy WSL launcher isn't a native Git Bash shell.
        if (
            config.commandTransport !== "stdin" &&
            commandWorks(config.shell, inEnv ? config.args : [...config.args, "exit 0"], {
                ...process.env,
                BASH_ENV: undefined,
                ENV: undefined,
                ...(inEnv ? { [pi.SHELL_COMMAND_ENV_VAR]: "exit 0" } : {}),
            })
        ) {
            return ok("shell", "A usable bot shell was found.");
        }
    } catch {
        // Pi throws if it cannot find a shell on Windows.
    }

    return missing("shell", "No usable shell for bot shell tools.", fix);
}

/** Doctor never opens sign-ins: Nadi shows which providers are connected. */
function providerCheck(): Check {
    return optional("provider", "Provider sign-in is not checked here.", PROVIDER_FIX);
}

function gitCheck(): Check {
    const git = findExecutable("git", (process.env.PATH ?? "").split(delimiter));
    // The macOS /usr/bin/git stub can open the Command Line Tools installer even for --version.
    const macStub = process.platform === "darwin" && git === "/usr/bin/git";

    return git &&
        (!macStub || commandWorks("/usr/bin/xcode-select", ["-p"])) &&
        commandWorks(git, ["--version"])
        ? ok("git", "Git found.")
        : optional(
              "git",
              "Git not found; used for repository tools.",
              "Install Git from https://git-scm.com/downloads and reopen your terminal.",
          );
}

function dockerCheck(): Check {
    const cli = process.env.NADI_DOCKER ?? process.env.NOID_DOCKER ?? "docker";
    const host = process.env.NADI_DOCKER_HOST ?? process.env.NOID_DOCKER_HOST;
    const args = host ? ["-H", host] : [];

    return commandWorks(cli, [...args, "info", "--format", "{{.ServerVersion}}"])
        ? ok("docker", "Docker engine reachable (does not test Computer compatibility).")
        : optional(
              "docker",
              "Docker engine not reachable; needed for the Computer.",
              "Install/start Docker Engine or Docker Desktop and check docker info.",
          );
}

function tryPort(port: number): Promise<string | undefined> {
    return new Promise((resolve) => {
        const listener = createServer();

        listener.once("error", (error: NodeJS.ErrnoException) =>
            resolve(error.code ?? "unknown error"),
        );
        listener.listen(port, "127.0.0.1", () => listener.close(() => resolve(undefined)));
    });
}

async function portCheck(port: number): Promise<Check> {
    const address = `127.0.0.1:${port}`;
    const error = await tryPort(port);

    if (error === undefined) {
        return ok("port", `${address} is free.`);
    }

    if (error === "EADDRINUSE" && (await isNadiRunning(port))) {
        return ok(
            "port",
            `A Nadi is already running on ${address}. Another install needs a different --port.`,
        );
    }

    return missing(
        "port",
        `Cannot listen on ${address} (${error}).`,
        "Free the port or pass a different --port when checking and starting Nadi.",
        true,
    );
}

/** A missing directory needs a writable ancestor. A dangling symlink isn't a missing directory. */
function usableDirectory(path: string): boolean {
    for (let folder = path; ; folder = dirname(folder)) {
        try {
            if (lstatSync(folder, { throwIfNoEntry: false }) !== undefined) {
                accessSync(folder, constants.R_OK | constants.W_OK | constants.X_OK);

                return statSync(folder).isDirectory();
            }
        } catch {
            return false;
        }

        if (folder === dirname(folder)) {
            return false;
        }
    }
}

function dataCheck(explicit: string | undefined): Check {
    let folder: string;

    try {
        folder = dataDir(explicit);
    } catch {
        return missing(
            "data",
            "Could not select the default data folder.",
            "Pass the intended writable directory with --data.",
            true,
        );
    }

    if (!usableDirectory(folder)) {
        return missing(
            "data",
            `Directory is not usable: ${folder}`,
            "Fix directory access or choose a writable --data directory.",
            true,
        );
    }

    try {
        refuseDuringRestore(folder);
    } catch (error) {
        return missing(
            "data",
            "Nadi cannot start on this data directory.",
            error instanceof Error ? error.message : "Check the data folder before starting.",
            true,
        );
    }

    return ok("data", `Directory is usable or can be created: ${folder}`);
}

function doctorOptions(argv: string[]) {
    try {
        return parseArgs({
            args: argv,
            options: {
                data: { type: "string" },
                port: { type: "string", short: "p" },
                essentials: { type: "boolean" },
                json: { type: "boolean" },
                help: { type: "boolean", short: "h" },
            },
        }).values;
    } catch {
        fail(HELP);
    }
}

function piShellConfig(pi: Pi | undefined) {
    try {
        return pi?.getShellConfig();
    } catch {
        return undefined;
    }
}

export async function doctor(argv: string[]): Promise<void> {
    const options = doctorOptions(argv);

    if (options.help) {
        console.log(HELP);

        return;
    }

    const port = checkedPort(options.port === undefined ? defaultPort() : Number(options.port));
    const { pi, check } = await dependencies();
    const checks = [
        ok("node", `Node.js ${process.versions.node} (requires 22.19 or newer).`),
        check,
        gitCheck(),
        shellCheck(pi),
        providerCheck(),
        findBrowser()
            ? ok("browser", "Chromium-family browser found.")
            : optional(
                  "browser",
                  "No Chromium-family browser found.",
                  "Install Chrome, Chromium, Brave or Edge, or set NADI_BROWSER_PATH to its executable.",
              ),
        dockerCheck(),
        findTailscale()
            ? ok("tailscale", "Tailscale CLI found (connection not tested).")
            : optional(
                  "tailscale",
                  "Tailscale not found; needed only for Tailscale phone access.",
                  tailscaleInstallHelp(),
              ),
        await portCheck(port),
        dataCheck(options.data),
    ];
    const passed = !checks.some(({ blocking }) => blocking);
    const snap = options.essentials
        ? await probeHostEssentials({ shellConfig: piShellConfig(pi) })
        : undefined;
    const essentials = snap && {
        ...snap,
        summary: formatEssentialsSummary(snap),
        note: "Host CLI diagnosis only; bot permissions and project virtualenvs can differ.",
    };

    if (options.json) {
        console.log(JSON.stringify({ ok: passed, checks, essentials }, null, 2));
    } else {
        for (const { id, status, detail, fix } of checks) {
            const message = fix ? `${detail} ${fix}` : detail;

            console.log(`${status} ${id}: ${message.replace(/[\u0000-\u001f\u007f]+/gu, " ")}`);
        }

        if (essentials) {
            console.log(essentials.summary);
        }
    }

    process.exitCode = passed ? 0 : 1;
}
