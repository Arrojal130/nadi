/** Camofox: an optional engine for the Browser panel and browser tool on the Host. */
import { createHash } from "node:crypto";
import type { ConversationId } from "@earendil-works/pi-durable";
import { BrowserError } from "../browser/backend.ts";
import type { ManagedBrowser } from "../browser/engine.ts";
import { VIEWPORTS } from "../browser/viewport.ts";
import type { BuiltInExtensionWeb, NadiHost } from "../extension-runtime/host.ts";
import { describe } from "../runtime/errors.ts";
import { CamofoxBackend } from "./camofox/backend.ts";
import { loadSettings, probeRuntime, type Settings } from "./camofox/runtime.ts";

export function brokenCamofox(reason: string): ManagedBrowser {
    return {
        downloadPath: undefined,
        state: () => ({
            available: true,
            open: false,
            url: "",
            title: "",
            loading: false,
            viewport: { ...VIEWPORTS.desktop },
            preset: "desktop",
            canGoBack: false,
            canGoForward: false,
            errors: 0,
            logs: 0,
            problem: reason,
        }),
        page: () => undefined,
        open: async () => {
            throw new BrowserError(reason);
        },
        use: (_id, work) => work(),
        subscribe: () => () => {},
        close: async () => {},
        closeAll: async () => {},
    };
}

export default async function createCamofox(host: NadiHost, web: BuiltInExtensionWeb) {
    const provide = web.provideBrowser;

    if (provide === undefined) {
        return [];
    }

    const probed = probeRuntime(host.dataDir);

    if (probed.status === "absent") {
        return [];
    }

    if (probed.status === "invalid") {
        provide(() => brokenCamofox(probed.reason));

        return [];
    }

    let settings: Settings;

    try {
        settings = loadSettings(probed.runtime.root);
    } catch (error) {
        provide(() => brokenCamofox(describe(error)));

        return [];
    }

    provide(
        (persistence) =>
            new CamofoxBackend({
                ...persistence,
                runtime: probed.runtime,
                settings,
                workspace: (id) => host.cwdOf(id as unknown as ConversationId),
                profile: (id) => {
                    const bot = host.botOf(id as unknown as ConversationId);

                    if (bot !== undefined && settings.isolateBots.includes(bot.id)) {
                        return `bot-${createHash("sha256").update(bot.id).digest("hex")}`;
                    }

                    return "host";
                },
            }),
    );

    return [];
}
