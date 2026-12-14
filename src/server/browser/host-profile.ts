/** Selection for the managed Host profile, not the user's everyday Chrome profile. */
import { statSync } from "node:fs";
import { delimiter, join, resolve, sep } from "node:path";

/** Explicit browser selection wins over the older WSL Chrome bridge. Unset keeps auto-selection. */
export function browserMode(
    env: NodeJS.ProcessEnv = process.env,
): "host" | "computer" | "chrome" | undefined {
    const mode = env.NADI_BROWSER;

    if (mode === "host" || mode === "computer") {
        return mode;
    }

    return (env.NADI_BROWSER_MODE ?? env.NOID_BROWSER) === "chrome" ? "chrome" : undefined;
}

/** A stopped or unhealthy Docker engine is not an absent one. Never probe/start the daemon here. */
export function hasComputerEngine(binary: string, hostArgs: readonly string[]): boolean {
    if (hostArgs.length > 0) {
        return true;
    }

    const explicit = binary.includes(sep) || (process.platform === "win32" && binary.includes("/"));
    const candidates = explicit
        ? [resolve(binary)]
        : (process.env.PATH ?? "").split(delimiter).map((folder) => join(folder, binary));

    return candidates.some((file) => {
        const executable =
            process.platform === "win32" && !/\.(exe|com)$/i.test(file) ? `${file}.exe` : file;

        try {
            return statSync(executable).isFile();
        } catch (error) {
            // An inaccessible engine is not evidence that the Computer was not installed.
            return !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
        }
    });
}

/** Provisional policy: the owner signs in through a bot's Browser panel; Host bots share that profile. */
export function hostProfileKey(_botId: string): string {
    return "host";
}
