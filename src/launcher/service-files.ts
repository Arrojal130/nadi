/** systemd user unit and macOS LaunchAgent: only edit registrations bearing our marker. */
import {
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readlinkSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
    DONE,
    launchTarget,
    NOT_INSTALLED,
    OWNER,
    type Action,
    type Control,
    type Execute,
    type Launch,
    type ManagedService,
} from "./service-launch.ts";

const UNIT = "nadi.service";
const LABEL = "com.nadi.launcher";
const TEMPLATE = new URL("../../contrib/systemd/nadi.service", import.meta.url);
const FOREIGN = "Refusing to change an existing registration not managed by nadi service.";
const INSTALLED =
    "Nadi is registered to start at the next login. To remove it, run nadi service uninstall.";

type Manager = {
    file: string;
    marker: string;
    render(launch: Launch): string;
    /** The opposite of `render`. */
    parse(content: string): Pick<ManagedService, "checkout" | "data" | "port">;
    status(): { foreign: boolean; active: boolean; details: string };
    control(action: Control): void;
    enable(): void;
    disable(): void;
    removed(): void;
};

function systemdArg(arg: string): string {
    return (
        '"' +
        arg
            .replaceAll("\\", "\\\\")
            .replaceAll('"', '\\"')
            .replaceAll("%", "%%")
            .replaceAll("$", "$$$$") +
        '"'
    );
}

function systemdUnit({ node, checkout, args }: Launch): string {
    const template = readFileSync(TEMPLATE, "utf8");

    return template
        .replace(/^#.*$/m, () => `# ${OWNER}`)
        .replace(
            /^WorkingDirectory=.*$/m,
            () => `WorkingDirectory=${checkout.replaceAll("%", "%%")}`,
        )
        .replace(/^ExecStart=.*$/m, () => `ExecStart=${[node, ...args].map(systemdArg).join(" ")}`);
}

function parseUnit(unit: string) {
    const command = /^ExecStart=(.*)$/m.exec(unit)?.[1] ?? "";

    return launchTarget(
        /^WorkingDirectory=(.*)$/m.exec(unit)?.[1]?.replaceAll("%%", "%"),
        [...command.matchAll(/"((?:\\.|[^"\\])*)"/g)].map(([, arg]) =>
            arg!.replace(/\\(.)|%%|\$\$/g, (pair, escaped?: string) => escaped ?? pair[0]!),
        ),
    );
}

function linux(execute: Execute): Manager {
    const config = process.env.XDG_CONFIG_HOME;
    const file = join(
        config && isAbsolute(config) ? config : join(homedir(), ".config"),
        "systemd",
        "user",
        UNIT,
    );
    const systemctl = (...args: string[]) => execute("systemctl", ["--user", ...args]);

    const manager = (...args: string[]) => {
        if (systemctl(...args).status !== 0) {
            throw new Error(
                `systemctl --user ${args[0]} failed. Check your systemd user manager. Run nadi service status before retrying.`,
            );
        }
    };

    return {
        file,
        marker: `# ${OWNER}`,
        render: systemdUnit,
        parse: parseUnit,
        status() {
            const result = systemctl(
                "show",
                "-p",
                "LoadState",
                "-p",
                "FragmentPath",
                "-p",
                "DropInPaths",
                "-p",
                "UnitFileState",
                "-p",
                "ActiveState",
                UNIT,
            );
            const values = new Map(
                result.stdout
                    .split("\n")
                    .map((line) => [
                        line.slice(0, line.indexOf("=")),
                        line.slice(line.indexOf("=") + 1),
                    ]),
            );
            const load = values.get("LoadState");
            const fragment = values.get("FragmentPath");
            const state = values.get("ActiveState") || "inactive";

            if (load === undefined || (result.status !== 0 && load !== "not-found")) {
                throw new Error(
                    "Could not query systemd. Start a session with a systemd user manager. See docs/systemd.md.",
                );
            }

            return {
                foreign: Boolean(
                    (load !== "not-found" && fragment !== file) || values.get("DropInPaths"),
                ),
                active: ["active", "activating", "reloading"].includes(state),
                details: `${values.get("UnitFileState") || "not enabled"}; ${state}`,
            };
        },
        // Never `disable`: a stopped Nadi still starts at the next login.
        control(action) {
            manager(action, UNIT);
        },
        enable() {
            manager("daemon-reload");
            manager("enable", UNIT);
        },
        disable() {
            manager("stop", UNIT);

            // `systemctl disable` also removes links the owner added by hand: remove only the one `enable` made.
            const wanted = join(dirname(file), "default.target.wants", UNIT);

            if (linksTo(wanted, file)) {
                unlinkSync(wanted);
            }
        },
        removed() {
            manager("daemon-reload");
        },
    };
}

function linksTo(link: string, file: string): boolean {
    try {
        return resolve(dirname(link), readlinkSync(link)) === file;
    } catch {
        return false;
    }
}

function xml(text: string): string {
    return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function parseAgent(plist: string) {
    const text = (value: string) =>
        value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    const checkout = /<key>WorkingDirectory<\/key><string>([^<]*)</.exec(plist)?.[1];
    const args = /<key>ProgramArguments<\/key>\s*<array>([^]*?)<\/array>/.exec(plist)?.[1] ?? "";

    return launchTarget(
        checkout && text(checkout),
        [...args.matchAll(/<string>([^<]*)<\/string>/g)].map(([, arg]) => text(arg!)),
    );
}

function launchAgent({ node, checkout, args }: Launch): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!-- ${OWNER} -->
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>${LABEL}</string>
    <key>RunAtLoad</key><true/>
    <key>WorkingDirectory</key><string>${xml(checkout)}</string>
    <key>ProgramArguments</key>
    <array>
${[node, ...args].map((arg) => `        <string>${xml(arg)}</string>`).join("\n")}
    </array>
</dict>
</plist>
`;
}

function mac(execute: Execute): Manager {
    const filename = `${LABEL}.plist`;
    const file = join(homedir(), "Library", "LaunchAgents", filename);
    const domain = `gui/${process.getuid!()}`;
    const target = `${domain}/${LABEL}`;
    const launchctl = (...args: string[]) => execute("/bin/launchctl", args);
    const query = () => launchctl("print", target);
    const absent = ({ status }: ReturnType<Execute>) => status === 3 || status === 113;
    const stateOf = ({ stdout }: ReturnType<Execute>) => /^\s*state = (.+)$/m.exec(stdout)?.[1];

    const change = (...args: string[]) => {
        const { status } = launchctl(...args);

        // EINPROGRESS: launchd accepted the bootout and is still ending Nadi.
        if (status !== 0 && !(args[0] === "bootout" && status === 36)) {
            throw new Error(
                `launchctl ${args[0]} failed. Run nadi service status from your login session before retrying.`,
            );
        }
    };

    return {
        file,
        marker: `<!-- ${OWNER} -->`,
        render: launchAgent,
        parse: parseAgent,
        status() {
            if (launchctl("print-disabled", domain).status !== 0) {
                throw new Error(
                    "Could not query launchd. Run from the macOS user's graphical login session.",
                );
            }

            const result = query();

            if (result.status !== 0 && !absent(result)) {
                throw new Error(
                    "Could not query the Nadi LaunchAgent. Check launchctl in your login session.",
                );
            }

            const path = result.stdout.match(/^\s*path = (.+)$/m)?.[1];

            return {
                foreign:
                    (result.status === 0 && path !== file) ||
                    ["/Library/LaunchAgents", "/System/Library/LaunchAgents"].some((dir) =>
                        lstatSync(join(dir, filename), { throwIfNoEntry: false }),
                    ),
                active: result.status === 0 && stateOf(result) === "running",
                details: result.status === 0 ? (stateOf(result) ?? "loaded") : "not loaded",
            };
        },
        control(action) {
            const job = query();

            if (absent(job)) {
                if (action !== "stop") {
                    change("bootstrap", domain, file);
                }
            } else if (action === "stop") {
                // The plist stays, so launchd loads it again at the next login.
                change("bootout", target);
            } else if (action === "restart") {
                change("kickstart", "-k", target);
            } else if (stateOf(job) !== "running") {
                change("kickstart", target);
            }
        },
        enable() {
            if (launchctl("enable", target).status !== 0) {
                throw new Error(
                    "Could not enable the LaunchAgent. Run nadi service status before retrying.",
                );
            }
        },
        disable() {
            if (!absent(query()) && launchctl("bootout", target).status !== 0) {
                throw new Error(
                    "Could not unload the LaunchAgent; the plist was kept. Check launchctl before retrying.",
                );
            }
        },
        removed() {},
    };
}

/** Never read a linked or special file, or more bytes than a unit/plist can reasonably need. */
function registration(file: string): string | undefined {
    const entry = lstatSync(file, { throwIfNoEntry: false });

    if (entry === undefined) {
        return undefined;
    }

    if (!entry.isFile()) {
        throw new Error(FOREIGN);
    }

    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

    try {
        const info = fstatSync(fd);

        if (!info.isFile() || info.size > 64 * 1024) {
            throw new Error(FOREIGN);
        }

        return readFileSync(fd, "utf8");
    } finally {
        closeSync(fd);
    }
}

const ours = (content: string, marker: string) => content.split(/\r?\n/, 3).includes(marker);

/** Asks the service manager only about a file that is ours, so nothing else is ever queried. */
export function inspectFileService(
    platform: "linux" | "darwin",
    execute: Execute,
): ManagedService | undefined {
    const manager = platform === "linux" ? linux(execute) : mac(execute);
    let content: string | undefined;

    try {
        content = registration(manager.file);
    } catch {
        return { managed: false, foreign: true, active: false };
    }

    if (content === undefined) {
        return undefined;
    }

    if (!ours(content, manager.marker)) {
        return { managed: false, foreign: true, active: false };
    }

    const target = manager.parse(content);

    try {
        const { foreign, active } = manager.status();

        return foreign
            ? { managed: false, foreign, active }
            : { managed: true, foreign, active, ...target };
    } catch {
        return { managed: true, foreign: false, active: false, unknown: true, ...target };
    }
}

export function fileService(
    platform: "linux" | "darwin",
    action: Action,
    launch: Launch | undefined,
    execute: Execute,
): string {
    const manager = platform === "linux" ? linux(execute) : mac(execute);
    const { file, marker } = manager;
    const current = registration(file);
    const native = manager.status();
    const foreign = native.foreign || (current !== undefined && !ours(current, marker));

    if (action === "status") {
        if (foreign) {
            return "A registration exists but is not managed by nadi service.";
        }

        return current === undefined
            ? NOT_INSTALLED
            : `Managed registration: ${file} (${native.details}).`;
    }

    if (foreign) {
        throw new Error(FOREIGN);
    }

    if (action === "uninstall") {
        if (current === undefined) {
            return NOT_INSTALLED;
        }

        manager.disable();
        unlinkSync(file);
        manager.removed();

        return "Removed the Nadi start-at-login registration. Nadi data was not removed.";
    }

    if (action !== "install") {
        if (current === undefined) {
            throw new Error(`${NOT_INSTALLED} Run nadi service install first.`);
        }

        manager.control(action);

        return DONE[action];
    }

    const content = manager.render(launch!);

    if (current === undefined) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content, { flag: "wx", mode: 0o600 });
    } else if (current !== content) {
        throw new Error(
            "Nadi start at login is already installed with different settings. Uninstall it before changing them.",
        );
    }

    manager.enable();

    return INSTALLED;
}
