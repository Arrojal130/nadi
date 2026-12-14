import { join } from "node:path";

export const BROWSER_VERSION = "152.0.4";
export const BROWSER_RELEASE = "beta.30";

/** Mirrors camoufox-js 0.11.5's getPath(join("addons", "UBO")). */
export function ublockDirectory(cache: string, platform = process.platform): string {
    const base =
        platform === "darwin" ? join(cache, "Camoufox.app", "Contents", "Resources") : cache;

    return join(base, "addons", "UBO");
}

/** Never pass Nadi's model/connector environment, proxy settings, or NODE_OPTIONS to the child. */
export function camofoxChildEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};

    for (const [name, value] of Object.entries(process.env)) {
        if (/^(path|systemroot|windir|comspec|pathext|lang|lc_all|tz)$/i.test(name)) {
            env[name] = value;
        }
    }

    return env;
}
