/** The launcher's command line: its options, from arguments and the environment, and its help. */
import { resolve } from "node:path";
import { dataDir } from "../data-dir.ts";
import { ACCESS_MODES, type AccessMode, isAccessMode } from "./access.ts";
import { restoreTerminal } from "./term.ts";

const HELP = `Nadi: a durable, multiplayer, mobile-first web app for Pi agents.

Usage: nadi [options]
       nadi phone [--port N] [--qr]   Open a running Nadi on your phone over Tailscale
       nadi doctor [--data DIR] [--port N] [--json]   Check the local setup
       nadi service install|start|stop|restart|status|uninstall   Manage start at login
       nadi backup [--to DIR]       Verify a stopped installation's backup
       nadi restore <backup>        Restore while stopped, keeping the previous data
       nadi update [--check]        Update Nadi, restarting its managed service (see update --help)

  -a, --access MODE   How other devices reach this server (or set NADI_ACCESS):
                        local            this device only
                        lan              devices on the same network (http)
                        cloudflare       anywhere, through a Cloudflare quick tunnel (https)
                        tailscale        devices on your tailnet
                        tailscale-serve  your tailnet over https (tailscale 1.52+, tailscale serve)
                      Without an access or host override, a menu asks (in a terminal) or
                      the last choice is used.
  -y, --yes           Use the last choice without asking
  -p, --port N        Port (default 8787)
      --cwd DIR       Folder for new sessions (default: the current folder)
      --data DIR      Data folder (default ~/.nadi, or ~/.noid for an existing install)
      --host HOST     Listen on this address instead of the mode's default. A host override
                      cannot be combined with tailscale-serve, which requires 127.0.0.1.
      --no-owner-link Hide the owner sign-in link and QR code from launcher output
      --rotate-token  Replace the owner sign-in link, signing out the devices that used it
  -h, --help          Show this help

Flags override NADI_ACCESS, NADI_PORT, NADI_DIR and NADI_HOST.
Legacy fallbacks: PI_POCKET_ACCESS, PI_POCKET_PORT, NOID_DIR then PI_POCKET_DIR, PI_POCKET_HOST.
NADI_GUARD=off disables Lancet Guard (legacy: PI_POCKET_GUARD=off).`;

export interface Options {
    access: AccessMode | undefined;
    yes: boolean;
    host: string | undefined;
    port: number;
    cwd: string;
    data: string;
    noOwnerLink: boolean;
    rotateToken: boolean;
}

const TOGGLES = new Map<string, "yes" | "noOwnerLink" | "rotateToken">([
    ["--yes", "yes"],
    ["-y", "yes"],
    ["--no-owner-link", "noOwnerLink"],
    ["--rotate-token", "rotateToken"],
]);

export function defaultPort(): number {
    return Number(process.env.NADI_PORT ?? process.env.PI_POCKET_PORT ?? 8787);
}

export function checkedPort(port: number): number {
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
        fail("--port must be a port number");
    }

    return port;
}

function environmentDefaults(): Omit<Options, "data"> {
    const envAccess = process.env.NADI_ACCESS ?? process.env.PI_POCKET_ACCESS;
    const envHost = process.env.NADI_HOST ?? process.env.PI_POCKET_HOST;

    return {
        access: isAccessMode(envAccess) ? envAccess : undefined,
        yes: false,
        host: envHost || undefined,
        port: defaultPort(),
        cwd: process.cwd(),
        noOwnerLink: false,
        rotateToken: false,
    };
}

/** Report a store-selection refusal through the launcher, without changing direct server errors. */
function launcherData(explicit: string | undefined): string {
    try {
        return dataDir(explicit);
    } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
    }
}

export function parseArgs(argv: string[]): Options {
    const options = environmentDefaults();
    let data: string | undefined;

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index]!;
        const toggle = TOGGLES.get(arg);

        const value = () => {
            const next = argv[++index];

            if (next === undefined) {
                fail(`${arg} needs a value`);
            }

            return next!;
        };

        if (toggle !== undefined) {
            options[toggle] = true;
        } else if (arg === "--access" || arg === "-a") {
            const mode = value();

            if (!isAccessMode(mode)) {
                fail(`--access must be one of: ${ACCESS_MODES.join(", ")}`);
            }

            options.access = mode as AccessMode;
        } else if (arg === "--host") {
            options.host = value();
        } else if (arg === "--port" || arg === "-p") {
            options.port = Number(value());
        } else if (arg === "--cwd") {
            options.cwd = resolve(value());
        } else if (arg === "--data") {
            data = value();
        } else if (arg === "--help" || arg === "-h") {
            console.log(HELP);
            process.exit(0);
        } else {
            fail(`Unknown argument: ${arg}\n\n${HELP}`);
        }
    }

    return { ...options, port: checkedPort(options.port), data: launcherData(data) };
}

export function fail(message: string): never {
    restoreTerminal();
    console.error(message);
    process.exit(1);
}
