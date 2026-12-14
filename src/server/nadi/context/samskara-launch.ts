import { accessSync, constants, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, resolve } from "node:path";

const require = createRequire(import.meta.url);

export const BUNDLED_SAMSKARA_BIN = join(
    dirname(require.resolve("samskara/package.json")),
    "bin",
    "samsk",
);

export type SamskaraLaunch = { file: string; args: readonly string[]; verbatim?: true };

function windowsEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
    // Like Node's Windows spawn, prefer the first case-insensitive key in sorted order.
    const name = Object.keys(env)
        .sort()
        .find((name) => name.toUpperCase() === key);

    return name === undefined ? undefined : env[name];
}

const WINDOWS_EXTENSIONS = new Set([".com", ".exe", ".bat", ".cmd"]);

function windowsSamskaraOnPath(env: NodeJS.ProcessEnv, cwd: string): string | undefined {
    const path = windowsEnvValue(env, "PATH") ?? process.env.PATH ?? "";
    const extensions = (
        windowsEnvValue(env, "PATHEXT") ??
        process.env.PATHEXT ??
        ".COM;.EXE;.BAT;.CMD"
    )
        .toLowerCase()
        .split(";")
        .filter((extension) => WINDOWS_EXTENSIONS.has(extension));

    for (const entry of path.split(";")) {
        if (entry === "") {
            continue;
        }

        const directory = resolve(cwd, entry.replace(/^"(.*)"$/, "$1"));

        for (const extension of extensions) {
            const file = join(directory, `samsk${extension}`);

            try {
                if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
                    return file;
                }
            } catch {
                // An inaccessible PATH entry cannot provide a command.
            }
        }
    }

    return undefined;
}

function windowsBatchLaunch(file: string, args: readonly string[]): SamskaraLaunch | undefined {
    const systemRoot = process.env.SystemRoot;

    // A batch shim can re-expand its arguments when forwarding them. Do not send it
    // quotes, expansion tokens, or shell operators. Spaces are safe inside quotes.
    if (
        systemRoot === undefined ||
        /[\u0000-\u001f"%!]/u.test(file) ||
        args.some((arg) => /[\u0000-\u001f"%!^&|<>()]/u.test(arg))
    ) {
        return undefined;
    }

    // Double trailing slashes so the shim's native child sees the closing quote.
    const quoted = args.map((arg) => `"${arg.replace(/\\+$/, "$&$&")}"`);
    const command = [`"${file}"`, ...quoted].join(" ");

    return {
        file: join(systemRoot, "System32", "cmd.exe"),
        args: ["/d", "/s", "/v:off", "/c", `"${command}"`],
        verbatim: true,
    };
}

function posixSamskaraOnPath(env: NodeJS.ProcessEnv, cwd: string): string | undefined {
    for (const entry of (env.PATH ?? "/usr/bin:/bin").split(":")) {
        const file = resolve(cwd, entry, "samsk");

        try {
            accessSync(file, constants.X_OK);

            if (statSync(file).isFile()) {
                return file;
            }
        } catch {
            // An inaccessible PATH entry cannot provide a command.
        }
    }

    return undefined;
}

/** Spawn can report ENOENT for a present script with a missing interpreter, too. */
export function posixSamskaraMissing(env: NodeJS.ProcessEnv, cwd: string): boolean {
    return posixSamskaraOnPath(env, cwd) === undefined;
}

export function resolveSamskaraBinary(env: NodeJS.ProcessEnv, cwd: string): string {
    if (process.platform === "win32") {
        return windowsSamskaraOnPath(env, cwd) ?? BUNDLED_SAMSKARA_BIN;
    }

    return posixSamskaraOnPath(env, cwd) ?? BUNDLED_SAMSKARA_BIN;
}

export function bundledSamskaraLaunch(args: readonly string[]): SamskaraLaunch {
    return { file: process.execPath, args: [BUNDLED_SAMSKARA_BIN, ...args] };
}

export function resolveSamskaraLaunch(
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    cwd: string,
): SamskaraLaunch {
    if (process.platform !== "win32") {
        return { file: "samsk", args };
    }

    const file = windowsSamskaraOnPath(env, cwd);

    if (file === undefined) {
        return bundledSamskaraLaunch(args);
    }

    const extension = extname(file);

    if (extension === ".cmd" || extension === ".bat") {
        return windowsBatchLaunch(file, args) ?? bundledSamskaraLaunch(args);
    }

    return { file, args };
}
