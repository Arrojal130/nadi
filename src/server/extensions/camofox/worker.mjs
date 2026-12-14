import { realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const entry = pathToFileURL(realpathSync(process.argv[2])).href;
const pluginOptions = {
    pluginsDir: fileURLToPath(new URL("./plugin/", import.meta.url)),
    configPath: fileURLToPath(new URL("./plugin/config.json", import.meta.url)),
    env: {},
};

// 1.19.0 accepts these loader options but does not pass them from server.js. Adapt that one import in this
// child, without modifying an installed package or its allow-list. Keep VNC and the stock persistence plugin out.
function bridge(url, body) {
    return {
        url: `data:text/javascript,${encodeURIComponent(`export * from ${JSON.stringify(url)};\n${body}`)}`,
        shortCircuit: true,
    };
}

let bridged = false;

registerHooks({
    resolve(specifier, context, next) {
        if (context.parentURL === entry && specifier === "./lib/plugins.js") {
            bridged = true;
            const url = new URL(specifier, entry).href;

            return bridge(
                url,
                `import {loadPlugins as load} from ${JSON.stringify(url)};
                export async function loadPlugins(app, ctx) {
                    const names = await load(app, ctx, ${JSON.stringify(pluginOptions)});
                    if (names.length !== 1 || names[0] !== "nadi") throw new Error("Camofox could not load its Nadi plugin.");
                    return names;
                }`,
            );
        }

        if (context.parentURL === entry && specifier === "camoufox-js") {
            // Default downloads are off. Supply only the staged add-on, using upstream's own presence check on each launch.
            const { url } = next(specifier, context);
            const ublock = process.env.NADI_CFX_UBLOCK_PATH;
            const downloadsPath = process.env.NADI_CFX_DOWNLOADS;
            // With a separate scratch folder, which may be in memory, cap the page cache (KB) at 128 MB.
            const cache = downloadsPath && {
                "browser.cache.disk.smart_size.enabled": false,
                "browser.cache.disk.capacity": 131_072,
            };

            return bridge(
                url,
                `import {launchOptions as build} from ${JSON.stringify(url)};
                export async function launchOptions(opts) {
                    const options = await build({...opts, addons: ${JSON.stringify(ublock ? [ublock] : [])}});
                    Object.assign(options.firefoxUserPrefs, ${JSON.stringify(cache || {})});
                    return Object.assign(options, ${JSON.stringify(downloadsPath ? { downloadsPath } : {})});
                }`,
            );
        }

        if (context.parentURL === entry && specifier === "./lib/downloads.js") {
            // Nadi streams bounded downloads to its chat-owned staging folder. Do not also buffer an unbounded stock copy.
            return bridge(
                new URL(specifier, entry).href,
                "export function attachDownloadListener() {}",
            );
        }

        return next(specifier, context);
    },
});

let ready = false;
let closing = false;

function stop() {
    closing = true;

    if (ready) {
        process.emit("SIGTERM", "SIGTERM");
    }
}

process.on("message", (message) => {
    if (message === "close") {
        stop();
    }
});
process.on("disconnect", stop);

try {
    await import(entry);

    if (!bridged) {
        throw new Error("Camofox did not apply its Nadi plugin bridge.");
    }
} catch (error) {
    console.error(error);
    const startupError =
        /Camofox (?:did not apply its Nadi plugin bridge|could not load its Nadi plugin)\./.exec(
            String(error),
        )?.[0];

    if (startupError && process.connected) {
        process.send({ startupError }, () => process.exit(1));
    } else {
        process.exit(1);
    }
}

ready = true;

if (closing || !process.connected) {
    stop();
}
