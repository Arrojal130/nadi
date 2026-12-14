/**
 * A Chromium page's HTTP sign-ins (Basic, Digest) over CDP `Fetch`. Only the top document's own server is answered:
 * never a proxy, a frame or another host (Bitwarden's and Playwright's rules). A site's request shows as `auth` for
 * the panel's card; the answer stays with the page and answers each load once, so a refused one comes back as failed.
 */
import { authScheme, type HttpAuth, type HttpLogin } from "./backend.ts";
import type { Json } from "./cdp.ts";
import { withoutUserinfo } from "./urls.ts";

/** Document loads only: images and scripts of a signed-in page reuse what the browser caches. */
export const FETCH_SIGN_IN = {
    handleAuthRequests: true,
    patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }],
};

/** A realm past this is no sign-in to offer: it would only fill the panel's state. */
const REALM_MAX = 1024;

/** Requests already answered once, to tell a refused answer from a first request. */
const ANSWERED_MAX = 64;

export function originOf(url: unknown): string | undefined {
    try {
        const parsed = new URL(String(url));

        return /^https?:$/.test(parsed.protocol) ? parsed.origin : undefined;
    } catch {
        return undefined;
    }
}

export const loginKey = ({ origin, realm, scheme }: Omit<HttpAuth, "failed">) =>
    `${origin} ${scheme} ${realm}`;

export class PageSignIn {
    readonly #send: (method: string, params: Record<string, unknown>) => Promise<unknown>;
    readonly #mainFrame: () => string;
    readonly #changed: () => void;
    readonly #logins = new Map<string, HttpLogin>();
    readonly #answered = new Set<string>();
    #auth: HttpAuth | undefined;
    /** The address the site refused, which an answer loads again. */
    #url = "";
    /**
     * A request the site made, shown once its refused page is the one on screen: answered earlier, a reload would
     * load the page before it.
     */
    #pending: { auth: HttpAuth; url: string } | undefined;

    constructor(options: {
        send: (method: string, params: Record<string, unknown>) => Promise<unknown>;
        mainFrame: () => string;
        changed: () => void;
    }) {
        this.#send = options.send;
        this.#mainFrame = options.mainFrame;
        this.#changed = options.changed;
    }

    get auth(): HttpAuth | undefined {
        return this.#auth === undefined ? undefined : { ...this.#auth };
    }

    event(method: string, params: Json): void {
        if (method === "Fetch.requestPaused") {
            void this.#send("Fetch.continueRequest", { requestId: params.requestId }).catch(
                () => {},
            );
        } else if (method === "Fetch.authRequired") {
            this.#challenged(params);
        }
    }

    /** The top frame shows `url`: the refused page shows its request, any other page none. */
    navigated(url: string): void {
        const pending = this.#pending;

        this.#pending = undefined;

        if (pending !== undefined && withoutUserinfo(url) === pending.url) {
            this.#auth = pending.auth;
            this.#url = pending.url;
            this.#changed();
        } else if (this.#auth !== undefined) {
            this.#auth = undefined;
            this.#changed();
        }
    }

    /** Keep the answer for the request showing and clear it: the refused address to load again, if answered. */
    answer(login: HttpLogin | undefined): string | undefined {
        const auth = this.#auth;

        if (auth === undefined) {
            return undefined;
        }

        if (login !== undefined) {
            this.#logins.set(loginKey(auth), { ...login });
        }

        this.#auth = undefined;
        this.#changed();

        return login === undefined ? undefined : this.#url;
    }

    #challenged(params: Json): void {
        const requestId = String(params.requestId ?? "");
        const challenge = params.authChallenge ?? {};
        const scheme = authScheme(challenge.scheme);
        const origin = originOf(params.request?.url);
        const reply = (response: Record<string, unknown>) =>
            void this.#send("Fetch.continueWithAuth", {
                requestId,
                authChallengeResponse: response,
            }).catch(() => {});

        if (
            challenge.source !== "Server" ||
            params.frameId !== this.#mainFrame() ||
            scheme === undefined ||
            origin === undefined ||
            originOf(challenge.origin) !== origin ||
            String(challenge.realm ?? "").length > REALM_MAX
        ) {
            reply({ response: "CancelAuth" });

            return;
        }

        const realm = String(challenge.realm ?? "");
        const key = loginKey({ origin, realm, scheme });
        const login = this.#logins.get(key);
        const refused = this.#answered.has(requestId);

        if (login !== undefined && !refused) {
            if (this.#answered.size >= ANSWERED_MAX) {
                this.#answered.clear();
            }

            this.#answered.add(requestId);
            reply({ response: "ProvideCredentials", ...login });

            return;
        }

        if (refused) {
            this.#logins.delete(key);
        }

        reply({ response: "CancelAuth" });
        this.#pending = {
            auth: { origin, realm, scheme, failed: refused },
            url: withoutUserinfo(String(params.request?.url ?? "")),
        };
    }
}
