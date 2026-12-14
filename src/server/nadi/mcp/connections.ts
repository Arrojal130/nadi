import {
    awaitWithContext,
    BACKGROUND_CONTEXT,
    withAbortSignal,
} from "@earendil-works/chord/context";
import {
    McpAbortError,
    McpAuthRequiredError,
    McpClient,
    McpSessionExpiredError,
    McpTimeoutError,
    StreamableHttpTransport,
    type McpFetch,
} from "@earendil-works/pi-mcp";
import { HttpError } from "../../runtime/errors.ts";
import { createPublicFetch, type Resolve } from "../../access/public-fetch.ts";
import { canonicalAddress, publicMcpAddress, type Bindings, type McpServer } from "./config.ts";
import { catalogMetadata, type McpCatalogTool } from "./grants.ts";

const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_CALL_RESPONSE_BYTES = 1024 * 1024;
const IDLE_TTL_MS = 5 * 60 * 1000;
const MAX_ACTIVE_CALLS = 4;
// listTools paginates; a per-response cap alone still lets a peer accumulate hundreds of MiB.
const MAX_DISCOVERY_POSTS = 8;

type Attempt = { signal: AbortSignal; posts: number };

export type McpDiscovery = {
    state: "discovered" | "auth-required" | "session-expired" | "blocked" | "timeout" | "failed";
    checkedAt: number;
    toolCount?: number;
};

export type McpCatalog = {
    discovery: McpDiscovery;
    summary?: string;
    tools?: McpCatalogTool[];
};

function sanitizeMcpError(
    error: unknown,
    timedOut: boolean,
): Exclude<McpDiscovery["state"], "discovered"> {
    if (
        timedOut ||
        error instanceof McpTimeoutError ||
        (error as Error | undefined)?.name === "TimeoutError"
    ) {
        return "timeout";
    }

    if (error instanceof McpAuthRequiredError) {
        return "auth-required";
    }

    if (error instanceof McpSessionExpiredError) {
        return "session-expired";
    }

    const code = (error as { code?: unknown } | undefined)?.code;

    if (code === "NADI_NOT_PUBLIC" || code === "NADI_REDIRECTS") {
        return "blocked";
    }

    return "failed";
}

/** Private and public traffic both use the actual checked DNS answers for the connection. */
export function mcpHttpFetch(
    server: McpServer,
    bindings: Bindings,
    attempt: () => Attempt | AbortSignal | undefined,
    resolve?: Resolve,
): McpFetch {
    const binding = bindings?.get(server.url);
    const allowedEndpoint =
        bindings !== undefined && (binding !== undefined || server.url.startsWith("https:"));
    const allowed =
        binding === undefined
            ? { isPublic: publicMcpAddress }
            : {
                  isPublic: (address: string) => canonicalAddress(address) === binding.address,
                  networkInterfaces: () => ({}),
              };
    const fetch = createPublicFetch({ ...allowed, ...(resolve === undefined ? {} : { resolve }) });

    return (input, init = {}) => {
        const active = attempt();

        if (active === undefined) {
            throw new Error("No active MCP connection");
        }

        // Refuse every method locally before a retired transport can send its cleanup traffic.
        const execution = active instanceof AbortSignal;
        const lifetime = execution ? active : active.signal;
        const signal = init.signal == null ? lifetime : AbortSignal.any([init.signal, lifetime]);

        signal.throwIfAborted();
        const method = init.method;

        if (!allowedEndpoint || String(input) !== server.url) {
            throw Object.assign(new Error("MCP endpoint blocked by policy"), {
                code: "NADI_NOT_PUBLIC",
            });
        }

        if (method !== "POST" && method !== "DELETE") {
            throw new Error("Unsupported MCP HTTP method");
        }

        if (method === "POST" && !execution && ++active.posts > MAX_DISCOVERY_POSTS) {
            throw new Error("MCP discovery request limit reached");
        }

        const headers = new Headers(init.headers);

        // Do not keep an idle HTTP socket (the MCP protocol session can outlive its socket).
        headers.set("connection", "close");

        return fetch(input, {
            method,
            headers,
            ...(typeof init.body === "string" ? { body: init.body } : {}),
            signal,
            redirect: "error",
            maxBytes: execution ? MAX_CALL_RESPONSE_BYTES : MAX_MESSAGE_BYTES,
            timeoutMs: server.timeout * 1000,
        });
    };
}

export function boundToken(server: McpServer, bindings: Bindings) {
    const bearerEnv = bindings?.get(server.url)?.bearerEnv;

    return bearerEnv === undefined ? undefined : process.env[bearerEnv];
}

function protocol(server: McpServer, bindings: Bindings, fetch: McpFetch, maxMessageBytes: number) {
    const token = boundToken(server, bindings);
    const client = new McpClient({
        name: "Nadi",
        version: "1",
        requestTimeoutMs: server.timeout * 1000,
    });
    const transport = new StreamableHttpTransport({
        url: server.url,
        fetch,
        maxMessageBytes,
        openGetStream: false,
        reconnect: { maxRetries: 0 },
        ...(token ? { authProvider: { token: async () => token } } : {}),
    });

    return {
        client,
        transport,
        credentialMissing: bindings?.get(server.url)?.bearerEnv !== undefined && !token,
        secrets: token ? [token] : [],
    };
}

/** One explicit Connect owns the protocol session, including best-effort remote close. */
export class McpDiscoveryConnection {
    readonly lifetime = new AbortController();
    readonly server: McpServer;
    readonly #protocol: ReturnType<typeof protocol>;
    #attempt: Attempt | undefined;
    #discovery: Promise<McpCatalog> | undefined;

    constructor(server: McpServer, bindings: Bindings) {
        this.server = server;
        this.#protocol = protocol(
            server,
            bindings,
            mcpHttpFetch(server, bindings, () => this.#attempt),
            MAX_MESSAGE_BYTES,
        );
    }

    discover(signal: AbortSignal): Promise<McpCatalog> {
        this.#discovery = this.#discover(signal);

        return this.#discovery;
    }

    async #discover(signal: AbortSignal): Promise<McpCatalog> {
        const { client, transport, credentialMissing, secrets } = this.#protocol;
        const done = new AbortController();
        const deadline = AbortSignal.timeout(this.server.timeout * 1000);
        const attempt = AbortSignal.any([signal, this.lifetime.signal, deadline, done.signal]);

        this.#attempt = { signal: attempt, posts: 0 };

        try {
            attempt.throwIfAborted();

            if (credentialMissing) {
                return { discovery: { state: "auth-required", checkedAt: Date.now() } };
            }

            await client.connect(transport);

            const tools = await client.listTools({ signal: attempt });

            attempt.throwIfAborted();

            return {
                discovery: { state: "discovered", toolCount: tools.length, checkedAt: Date.now() },
                ...catalogMetadata(this.server, client.instructions, tools, secrets),
            };
        } catch (error) {
            return {
                discovery: {
                    state: sanitizeMcpError(error, deadline.aborted),
                    checkedAt: Date.now(),
                },
            };
        } finally {
            await client.close();
            done.abort();
            this.#attempt = undefined;
        }
    }

    async close(): Promise<void> {
        // Save and shutdown can only cancel and wait for the Connect that owns the client.
        this.lifetime.abort();
        await this.#discovery;
    }
}

/** Execution shares one lazy handshake per generation. Retirement never contacts the peer. */
export class McpExecConnection {
    readonly lifetime = new AbortController();
    readonly server: McpServer;
    readonly #protocol: ReturnType<typeof protocol>;
    #ready?: Promise<unknown>;
    #timer?: NodeJS.Timeout;
    #active = 0;

    constructor(server: McpServer, bindings: Bindings) {
        this.server = server;
        this.#protocol = protocol(
            server,
            bindings,
            mcpHttpFetch(server, bindings, () => this.lifetime.signal),
            MAX_CALL_RESPONSE_BYTES,
        );
    }

    async call(
        name: string,
        args: Record<string, unknown>,
        signal: AbortSignal | undefined,
        authorize: (signal: AbortSignal) => Promise<void>,
    ) {
        if (this.#active >= MAX_ACTIVE_CALLS) {
            throw new Error("MCP server is busy (4 active calls).");
        }

        const { client, credentialMissing, transport, secrets } = this.#protocol;
        const deadline = AbortSignal.timeout(this.server.timeout * 1000);
        const active = AbortSignal.any([
            this.lifetime.signal,
            deadline,
            ...(signal === undefined ? [] : [signal]),
        ]);

        if (credentialMissing) {
            throw new Error("MCP credentials are not available on the host.");
        }

        clearTimeout(this.#timer);
        this.#active++;

        try {
            active.throwIfAborted();
            this.#ready ??= client.connect(transport);
            await awaitWithContext(this.#ready, withAbortSignal(active, BACKGROUND_CONTEXT));
            await authorize(active);
            active.throwIfAborted();

            return { result: await client.callTool(name, args, { signal: active }), secrets };
        } catch (error) {
            if (client.connectionState === "closed" || error instanceof McpSessionExpiredError) {
                void this.retire();
            }

            throw callError(error, deadline, active);
        } finally {
            if (--this.#active === 0 && !this.lifetime.signal.aborted) {
                this.#timer = setTimeout(() => void this.retire(), IDLE_TTL_MS).unref();
            }
        }
    }

    retire() {
        this.lifetime.abort();
        clearTimeout(this.#timer);

        return this.#protocol.client.close();
    }
}

export const deniedCall = () => new HttpError(403, "MCP tool is no longer granted or available.");

function callError(error: unknown, deadline: AbortSignal, active: AbortSignal) {
    if (error instanceof HttpError) {
        return error;
    }

    const state = sanitizeMcpError(error, deadline.aborted);
    const messages = {
        "session-expired": "MCP session expired; retry only if safe.",
        "auth-required": "MCP authentication required.",
        blocked: "MCP endpoint blocked by policy.",
        timeout: "MCP call timed out; its outcome may be unknown.",
    };

    if (state !== "failed") {
        return new Error(messages[state]);
    }

    return new Error(
        active.aborted || error instanceof McpAbortError
            ? "MCP call stopped; its outcome may be unknown."
            : "MCP call failed; its outcome may be unknown.",
    );
}
