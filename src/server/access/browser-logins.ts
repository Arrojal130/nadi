/**
 * HTTP sign-ins the owner remembers from the Browser panel. Each is an ordinary vault secret that no bot may use
 * (`bots: []`): every vault reader understands it, and Settings → Secrets lists it and deletes it (forget). Keyed by
 * the exact origin, scheme and realm, as browsers key theirs, so a login never goes to another site or realm.
 */
import { createHash } from "node:crypto";
import type { HttpAuth, HttpLogin } from "../browser/backend.ts";
import { BROWSER_LOGIN_PREFIX, type SecretVault } from "./secrets.ts";

type Site = Pick<HttpAuth, "origin" | "scheme" | "realm">;

export function loginName({ origin, scheme, realm }: Site): string {
    const hash = createHash("sha256").update(`${origin}\n${scheme}\n${realm}`).digest("hex");

    return `${BROWSER_LOGIN_PREFIX}${hash.slice(0, 16).toUpperCase()}`;
}

export class BrowserLogins {
    readonly #vault: Pick<SecretVault, "read" | "storeUnshared">;

    constructor(vault: Pick<SecretVault, "read" | "storeUnshared">) {
        this.#vault = vault;
    }

    find(site: Site): HttpLogin | undefined {
        const entry = this.#vault.read()[loginName(site)];

        if (entry?.kind !== "secret") {
            return undefined;
        }

        try {
            const saved = JSON.parse(entry.value) as Partial<Site & HttpLogin>;
            const same =
                saved.origin === site.origin &&
                saved.scheme === site.scheme &&
                saved.realm === site.realm;

            return same && typeof saved.username === "string" && typeof saved.password === "string"
                ? { username: saved.username, password: saved.password }
                : undefined;
        } catch {
            return undefined;
        }
    }

    save(site: Site, login: HttpLogin): void {
        const where = site.realm === "" ? site.origin : `${site.origin} (${site.realm})`;
        const note = `Browser sign-in: ${where}`.replace(/\s+/g, " ");
        const { origin, scheme, realm } = site;

        this.#vault.storeUnshared(
            loginName(site),
            JSON.stringify({ origin, scheme, realm, ...login }),
            note.slice(0, 400),
        );
    }
}
