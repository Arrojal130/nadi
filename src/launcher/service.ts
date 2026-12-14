/** Opt-in start at login. A registration belongs to the OS user, not to the Nadi data store. */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { fail } from "./options.ts";
import {
    launchOptions,
    type Action,
    type Control,
    type Execute,
    type Launch,
    type ManagedService,
} from "./service-launch.ts";
import { fileService, inspectFileService } from "./service-files.ts";
import { inspectWindowsService, windowsService } from "./service-windows.ts";

const HELP = `Usage: nadi service install [--data DIR] [--port N]
       nadi service start|stop|restart
       nadi service status
       nadi service uninstall

Install starts Nadi at the next login, on 127.0.0.1 only, without an owner link in the output.
Use a new installation or keep managing your existing service the way you installed it.
Start, stop and restart act now and leave start at login as it is.
Uninstall stops and removes the managed registration, without removing Nadi data.`;

const ACTIONS = ["install", "status", "uninstall", "start", "stop", "restart"];

function isAction(action: string | undefined): action is Action {
    return action !== undefined && ACTIONS.includes(action);
}

function serviceOptions(argv: string[]) {
    try {
        return parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                data: { type: "string" },
                port: { type: "string", short: "p" },
                help: { type: "boolean", short: "h" },
            },
        });
    } catch {
        fail(HELP);
    }
}

const execute: Execute = (binary, args) => {
    const result = spawnSync(binary, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        // Longer than the unit's TimeoutStopSec, so a slow stop is not taken for a failed one.
        timeout: 45_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
    });

    if (result.error || result.status === null) {
        throw new Error(
            `Could not run ${binary}: ${(result.error as NodeJS.ErrnoException | undefined)?.code ?? result.signal ?? "no exit status"}.`,
        );
    }

    return { status: result.status, stdout: result.stdout.trim() };
};

const windowsSystem = () => join(process.env.SystemRoot ?? "C:\\Windows", "System32");

function perform(
    action: Action,
    launch: Launch | undefined,
    run: Execute,
    platform: NodeJS.Platform,
): string {
    switch (platform) {
        case "linux":
        case "darwin":
            return fileService(platform, action, launch, run);
        case "win32":
            return windowsService(action, launch, windowsSystem(), run);
        default:
            throw new Error(
                "Start at login is available only on Linux (systemd user manager), macOS and Windows.",
            );
    }
}

/**
 * What `nadi service install` registered, read from the registration itself. A service manager that cannot
 * answer gives `unknown`, which is not the same as no managed service.
 */
export function inspectManagedService(
    run: Execute = execute,
    platform: NodeJS.Platform = process.platform,
): ManagedService {
    let found: ManagedService | undefined;

    if (platform === "linux" || platform === "darwin") {
        found = inspectFileService(platform, run);
    } else if (platform === "win32") {
        try {
            found = inspectWindowsService(windowsSystem(), run);
        } catch {
            // Only Task Scheduler knows whether there is a registration, so no answer is never "absent".
            found = { managed: false, foreign: false, active: false, unknown: true };
        }
    }

    return found ?? { managed: false, foreign: false, active: false };
}

/** Refuses a registration that is not ours, like every other action. Returns what it did. */
export function controlManagedService(
    action: Control,
    run: Execute = execute,
    platform: NodeJS.Platform = process.platform,
): string {
    return perform(action, undefined, run, platform);
}

export function service(argv: string[]): void {
    const {
        values,
        positionals: [action, ...extra],
    } = serviceOptions(argv);

    if (values.help) {
        console.log(HELP);

        return;
    }

    if (
        !isAction(action) ||
        extra.length ||
        (action !== "install" && (values.data !== undefined || values.port !== undefined))
    ) {
        fail(HELP);
    }

    try {
        const launch = action === "install" ? launchOptions(values) : undefined;

        console.log(perform(action, launch, execute, process.platform));
    } catch (error) {
        fail(error instanceof Error ? error.message : "Could not manage start at login.");
    }
}
