import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";

interface NpmOptions {
    env?: NodeJS.ProcessEnv;
    execPath?: string;
    platform?: NodeJS.Platform;
    posixOrder?: "path-first" | "bundled-first";
}

interface NpmInvocation {
    command: string;
    prefixArgs: string[];
    resolvedFrom: "bundled" | "env" | "path-cli" | "path-exe" | "path-posix";
}

const NPM_CLI = join("node_modules", "npm", "bin", "npm-cli.js");

export function envPathKey(env: NodeJS.ProcessEnv, platform = process.platform): string {
    if (platform !== "win32") {
        return "PATH";
    }

    // Match Node's choice if a copied environment contains multiple casings of the same key.
    return (
        Object.keys(env)
            .sort()
            .find((key) => key.toLowerCase() === "path") ?? "PATH"
    );
}

export function prependPath(
    env: NodeJS.ProcessEnv,
    dir: string,
    platform = process.platform,
): void {
    const key = envPathKey(env, platform);

    env[key] = [dir, env[key]].filter(Boolean).join(platform === "win32" ? ";" : ":");
}

export function appendPath(env: NodeJS.ProcessEnv, dir: string, platform = process.platform): void {
    const key = envPathKey(env, platform);

    env[key] = [env[key], dir].filter(Boolean).join(platform === "win32" ? ";" : ":");
}

/** Match the launcher's update environment without changing the order of the inherited PATH. */
export function updaterEnv(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    const bin = dirname(process.execPath);

    if (process.platform === "win32") {
        appendPath(env, bin);
    } else {
        env.PATH = [env.PATH, bin].filter(Boolean).join(delimiter);
    }

    return env;
}

function isFile(path: string, executable = false): boolean {
    try {
        if (executable) {
            accessSync(path, constants.X_OK);
        }

        return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
    } catch {
        return false;
    }
}

function bundledCli(execPath: string, windows: boolean): string | undefined {
    const pathFor = (node: string) => {
        const bin = dirname(node);

        return windows ? join(bin, NPM_CLI) : join(bin, "..", "lib", NPM_CLI);
    };

    const besideNode = pathFor(execPath);

    if (isFile(besideNode)) {
        return besideNode;
    }

    try {
        const besideRealNode = pathFor(realpathSync(execPath));

        return isFile(besideRealNode) ? besideRealNode : undefined;
    } catch {
        return undefined;
    }
}

function resolveWindowsNpm(env: NodeJS.ProcessEnv, path: string, execPath: string): NpmInvocation {
    const cli = bundledCli(execPath, true);

    if (cli) {
        return { command: execPath, prefixArgs: [cli], resolvedFrom: "bundled" };
    }

    const npmExecPath = env.npm_execpath;

    if (
        npmExecPath &&
        isAbsolute(npmExecPath) &&
        basename(npmExecPath) === "npm-cli.js" &&
        isFile(npmExecPath)
    ) {
        return { command: execPath, prefixArgs: [npmExecPath], resolvedFrom: "env" };
    }

    const visited = new Set<string>();
    let opaqueShim = false;

    for (const entry of path.split(";")) {
        const dir = entry.trim().replace(/^"(.*)"$/, "$1");

        if (!isAbsolute(dir)) {
            continue;
        }

        const key = resolve(dir).toLowerCase();

        if (visited.has(key)) {
            continue;
        }

        visited.add(key);
        const hasCmd = isFile(join(dir, "npm.cmd"));

        if (hasCmd || isFile(join(dir, "npm"))) {
            const pathCli = [join(dir, NPM_CLI), join(dir, "..", NPM_CLI)].find((file) =>
                isFile(file),
            );

            if (pathCli) {
                return { command: execPath, prefixArgs: [pathCli], resolvedFrom: "path-cli" };
            }
        }

        opaqueShim ||= hasCmd;
        const exe = join(dir, "npm.exe");

        if (isFile(exe)) {
            return { command: exe, prefixArgs: [], resolvedFrom: "path-exe" };
        }
    }

    const detail = opaqueShim
        ? " An npm.cmd shim on PATH has no nearby npm-cli.js and cannot be launched without a shell."
        : "";

    throw new Error(
        `Could not find npm.${detail} Install Node.js with npm, or add npm's installation directory to PATH.`,
    );
}

/** Resolve an executable and literal arguments for a subprocess without a shell. */
export function resolveNpm({
    env = process.env,
    execPath = process.execPath,
    platform = process.platform,
    posixOrder = "path-first",
}: NpmOptions = {}): NpmInvocation {
    const path = env[envPathKey(env, platform)] ?? "";

    if (platform === "win32") {
        return resolveWindowsNpm(env, path, execPath);
    }

    const fromPath = (): NpmInvocation | undefined => {
        const npm = path
            .split(":")
            .filter(Boolean)
            .map((dir) => resolve(dir, "npm"))
            .find((file) => isFile(file, true));

        return npm ? { command: npm, prefixArgs: [], resolvedFrom: "path-posix" } : undefined;
    };

    const fromBundled = (): NpmInvocation | undefined => {
        const cli = bundledCli(execPath, false);

        return cli ? { command: execPath, prefixArgs: [cli], resolvedFrom: "bundled" } : undefined;
    };

    const npm =
        posixOrder === "path-first" ? (fromPath() ?? fromBundled()) : (fromBundled() ?? fromPath());

    if (!npm) {
        throw new Error("Could not find npm. Install Node.js with npm, or add npm to PATH.");
    }

    return npm;
}
