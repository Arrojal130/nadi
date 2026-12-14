/** Owner-only settings for Streamable HTTP MCP servers and their tools. Bots can call only tools granted to their own sessions. */
import { defineExtension } from "@earendil-works/pi-durable";
import { HttpError } from "../runtime/errors.ts";
import type { ExtensionWeb, NadiHost, WebHandler } from "../extension-runtime/host.ts";

export default function createMcpSettings(host: NadiHost, web: ExtensionWeb) {
    const mcp = (host as Partial<NadiHost>).mcp;
    const owner = { access: "owner" } as const;

    if (mcp === undefined) {
        web.route(
            "GET",
            "servers",
            () => {
                throw web.error(503, "Restart the server to use MCP Servers.");
            },
            owner,
        );
    } else {
        const handle =
            (run: WebHandler): WebHandler =>
            async (request) => {
                try {
                    return await run(request);
                } catch (error) {
                    if (error instanceof HttpError) {
                        throw web.error(error.status, error.message);
                    }

                    throw web.error(500, "MCP settings could not complete the request.");
                }
            };

        web.route(
            "GET",
            "servers",
            handle(() => mcp.list()),
            owner,
        );
        web.route(
            "POST",
            "save",
            handle(({ body, signal }) => mcp.save(body, signal)),
            owner,
        );
        web.route(
            "POST",
            "remove",
            handle(({ body, signal }) => mcp.remove(body, signal)),
            owner,
        );
        web.route(
            "POST",
            "connect",
            handle(({ body, signal }) => mcp.connect(body, signal)),
            owner,
        );
    }

    web.client("nadi-mcp.js", owner);

    return defineExtension({ name: "noid-mcp" });
}
