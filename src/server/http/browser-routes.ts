/** `/api/c/:id/browser`: the Browser panel. */
import type { ConversationId } from "@earendil-works/pi-durable";
import { type BrowserBackend, BrowserError } from "../browser/backend.ts";
import { VaultError } from "../access/secrets.ts";
import { localServers } from "../browser/local-servers.ts";
import { displayUrl, normalizeUrl } from "../browser/urls.ts";
import { viewportFrom } from "../browser/viewport.ts";
import { HttpError } from "../runtime/errors.ts";
import { type ApiRequest, json, readJson } from "./io.ts";

/** What people may do to a conversation's browser page. */
const BROWSER_ACTIONS = new Set([
    "open",
    "navigate",
    "back",
    "forward",
    "reload",
    "stop",
    "viewport",
    "input",
    "clear",
    "auth",
]);

/** The browser's own failures (none installed, it crashed) are the person's to read, not a server error. */
function readable(error: unknown): never {
    if (error instanceof BrowserError) {
        throw new HttpError(409, error.message);
    }

    throw error;
}

/**
 * The page's HTTP sign-in card. Only the owner answers: the login is theirs, kept in their vault when remembered and
 * only once the site took it. Nothing of it reaches the chat, its activity or the logs.
 */
async function signIn(
    { app, response, user }: ApiRequest,
    browsers: BrowserBackend,
    key: number,
    body: Record<string, unknown>,
): Promise<void> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner signs in to sites.");
    }

    const page = browsers.page(key);
    const auth = browsers.state(key).auth;

    // Only the request the owner saw: the page may have moved on while the card was open.
    if (
        page === undefined ||
        auth === undefined ||
        body.origin !== auth.origin ||
        body.realm !== auth.realm ||
        body.scheme !== auth.scheme
    ) {
        throw new HttpError(409, "The page is no longer asking for that sign-in.");
    }

    if (body.cancel === true) {
        await page.authenticate(undefined).catch(readable);

        return json(response, 200, browsers.state(key));
    }

    const { username, password } = body;

    if (
        typeof username !== "string" ||
        typeof password !== "string" ||
        username === "" ||
        username.length > 256 ||
        password.length > 4096 ||
        /[\0\r\n]/.test(username + password)
    ) {
        throw new HttpError(400, "Enter the username and password, one line each.");
    }

    const login = { username, password };
    const accepted = await page.authenticate(login).catch(readable);
    let remembered = false;

    if (accepted && body.remember !== false) {
        try {
            app.browserLogins.save(auth, login);
            remembered = true;
        } catch (error) {
            if (!(error instanceof VaultError)) {
                throw error;
            }
        }
    }

    return json(response, 200, { ...browsers.state(key), accepted, remembered });
}

async function sendFrame(api: ApiRequest, browsers: BrowserBackend, id: number): Promise<void> {
    const { response, url } = api;
    const page = browsers.page(id);

    if (page === undefined) {
        response.writeHead(204, { "cache-control": "no-store", "x-closed": "1" });
        response.end();

        return;
    }

    const gone = new AbortController();

    response.on("close", () => gone.abort());
    const frame = await page.frame(Number(url.searchParams.get("after") ?? 0) || 0, gone.signal);

    if (response.destroyed) {
        return;
    }

    // A long poll may finish after the panel has switched to a different engine or page.
    if (frame === undefined || browsers.page(id) !== page) {
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();

        return;
    }

    response.writeHead(200, {
        "content-type": "image/jpeg",
        "content-length": String(frame.data.length),
        "cache-control": "no-store",
        "x-seq": String(frame.seq),
        "x-width": String(frame.width),
        "x-height": String(frame.height),
    });
    response.end(frame.data);
}

/**
 * The Browser panel: the conversation's page as frames, its console, and what people do to it. Everyone who can see
 * the conversation watches; using the page takes what steering Pi takes, as the browser reaches what this machine
 * reaches. The addresses people open show in the chat. Only the owner opens files on this machine from the address
 * bar (Pi opens them with its own tool), and only the owner gets the list of servers running here.
 */
export async function guardedBrowserRoutes(
    api: ApiRequest,
    id: ConversationId,
    action: string | undefined,
    port: number,
): Promise<void> {
    if (action === "frame" || api.request.method === "POST") {
        return api.app.browsers.use(Number(id), () => browserRoutes(api, id, action, port));
    }

    return browserRoutes(api, id, action, port);
}

async function browserRoutes(
    api: ApiRequest,
    id: ConversationId,
    action: string | undefined,
    port: number,
): Promise<void> {
    const { app, request, response, user } = api;
    const method = request.method ?? "GET";

    if (!app.browserOn()) {
        throw new HttpError(404, "The browser is off. The owner turns it on in Extensions.");
    }

    const browsers: BrowserBackend = app.browsers;
    const key = Number(id);

    if (action === undefined && method === "GET") {
        return json(response, 200, browsers.state(key));
    }

    if (action === "frame" && method === "GET") {
        return sendFrame(api, browsers, key);
    }

    if (action === "console" && method === "GET") {
        return json(response, 200, { entries: browsers.page(key)?.logs() ?? [] });
    }

    if (action === "servers" && method === "GET") {
        // What runs on this machine, and its pages' titles, is the owner's to see.
        if (user.role !== "owner") {
            return json(response, 200, { servers: [] });
        }

        return json(response, 200, { servers: await localServers([port]) });
    }

    if (method !== "POST" || action === undefined || !BROWSER_ACTIONS.has(action)) {
        throw new HttpError(404, "Unknown browser route");
    }

    await app.requireDriver(id, user);
    await app.conversation(id);
    const body = await readJson<Record<string, unknown>>(request);

    if (action === "auth") {
        return signIn(api, browsers, key, body);
    }

    // Typing into, stopping, or clearing a page that is not open opens nothing.
    if (action === "input" || action === "stop" || action === "clear") {
        const page = browsers.page(key);

        if (page === undefined) {
            throw new HttpError(409, "Nothing is open in the browser.");
        }

        if (action === "input") {
            if (!Array.isArray(body.events)) {
                throw new HttpError(400, "events must be a list");
            }

            await page.input(body.events.slice(0, 200)).catch(readable);

            return json(response, 200, { ok: true });
        }

        if (action === "stop") {
            await page.stop().catch(readable);
        } else {
            await Promise.resolve(page.clearLogs()).catch(readable);
        }

        return json(response, 200, browsers.state(key));
    }

    const viewport = viewportFrom(body.viewport);
    const target =
        action === "navigate"
            ? normalizeUrl(String(body.url ?? ""), {
                  trusted: user.role === "owner",
                  cwd: app.cwdOf(id),
              })
            : undefined;

    if (action === "navigate" && target === undefined) {
        throw new HttpError(
            400,
            user.role === "owner"
                ? "That is not an address: try localhost:5173, example.com, or a file path."
                : "That is not a web address: try localhost:5173 or example.com.",
        );
    }

    if (action === "viewport" && viewport === undefined) {
        throw new HttpError(400, "Say mobile, tablet, desktop, or a size such as 1024x768.");
    }

    try {
        // Opening restores the last address without waiting for it: frames show it loading.
        const page = await browsers.open(key, {
            wait: false,
            restore: action !== "navigate",
            ...(viewport === undefined ? {} : { viewport }),
        });

        if (action === "open") {
            return json(response, 200, browsers.state(key));
        }

        if (action === "navigate") {
            // Everyone in the session sees what people open: the browser reaches what this machine reaches.
            void app.collab.activity(
                id,
                user,
                `opened ${displayUrl(target!) || target!} in the browser`,
                false,
            );
            const result = await page.navigate(target!, { wait: false });

            return json(response, 200, {
                ...browsers.state(key),
                ...(result.error === undefined ? {} : { error: result.error }),
            });
        }

        if (action === "back" || action === "forward") {
            await page.go(action === "back" ? -1 : 1, { wait: false });
        } else if (action === "reload") {
            await page.reload({ wait: false });
        } else if (action === "viewport") {
            await page.setViewport(viewport!);
        }

        return json(response, 200, browsers.state(key));
    } catch (error) {
        readable(error);
    }
}
