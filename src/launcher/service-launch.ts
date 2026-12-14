import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dataDir } from "../data-dir.ts";
import { checkedPort, defaultPort } from "./options.ts";

export const OWNER = "Managed by nadi service (v1)";

/** What an owner can ask of a registration that already exists, without changing it. */
export type Control = "start" | "stop" | "restart";
export type Action = "install" | "status" | "uninstall" | Control;
export type Launch = { node: string; checkout: string; args: string[] };
export type Execute = (binary: string, args: string[]) => { status: number; stdout: string };

/** A registration as the OS has it. The last three come from its own command line. */
export interface ManagedService {
    managed: boolean;
    /** Something else is registered under Nadi's name: never touch it. */
    foreign: boolean;
    active: boolean;
    /** The service manager did not answer, so a registered Nadi may be running. */
    unknown?: true;
    checkout?: string;
    data?: string;
    port?: number;
}

export const DONE: Record<Control, string> = {
    start: "Nadi was started.",
    stop: "Nadi was stopped. It still starts at the next login.",
    restart: "Nadi was restarted.",
};
export const NOT_INSTALLED = "Nadi start at login is not installed.";

/** Read back what `launchOptions` put on a registered command line. */
export function launchTarget(
    checkout: string | undefined,
    args: string[],
): Pick<ManagedService, "checkout" | "data" | "port"> {
    const value = (flag: string) =>
        args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
    const port = Number(value("--port"));

    return { checkout, data: value("--data"), port: Number.isInteger(port) ? port : undefined };
}

export function launchOptions(options: { data?: string; port?: string }): Launch {
    const entry = fileURLToPath(new URL("../../bin/nadi.js", import.meta.url));
    const checkout = dirname(dirname(entry));
    const port = checkedPort(options.port === undefined ? defaultPort() : Number(options.port));
    const launch = {
        node: resolve(process.execPath),
        checkout,
        args: [
            entry,
            "--access",
            "local",
            "--host",
            "127.0.0.1",
            "--no-owner-link",
            "--data",
            dataDir(options.data),
            "--port",
            String(port),
            "--cwd",
            homedir(),
        ],
    };

    if ([launch.node, ...launch.args].some((arg) => /[\u0000-\u001f\u007f]/u.test(arg))) {
        throw new Error("Service paths cannot contain control characters.");
    }

    return launch;
}
