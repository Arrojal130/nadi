import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { NadiApp } from "../../app.ts";
import type { User } from "../../runtime/config.ts";
import { HttpError } from "../../runtime/errors.ts";
import { UserAttentionDoc } from "../../storage/docs.ts";
import { canSync, record } from "./sidebar-layout.ts";

type Marks = Record<string, number>;
const MAX = 2048;
const SEEN_KEEP_MS = 30 * 24 * 60 * 60_000;

function recent(marks: Marks = {}, incoming: Marks = {}, restore: Marks = {}) {
    const next = { ...marks };

    for (const [id, at] of Object.entries(incoming)) {
        next[id] = Math.max(next[id] ?? 0, at);
    }

    const cutoff = Date.now() - SEEN_KEEP_MS;

    return Object.fromEntries(
        Object.entries({ ...next, ...restore })
            .filter(([, at]) => at > cutoff)
            .sort((a, b) => b[1] - a[1])
            .slice(0, MAX),
    );
}

function marks(value: unknown = {}, groups = false): Marks {
    if (!record(value) || Object.keys(value).length > MAX) {
        throw new HttpError(400, "Invalid attention marks.");
    }

    const result: Marks = {};
    const latest = Date.now() + 60_000;

    for (const [id, at] of Object.entries(value)) {
        const valid = groups
            ? /^[\w.:-]{1,128}$/.test(id) && !(id in Object.prototype)
            : /^[1-9]\d{0,15}$/.test(id);

        if (!valid || typeof at !== "number" || !Number.isSafeInteger(at) || at < 0) {
            throw new HttpError(400, "Invalid attention mark.");
        }

        result[id] = Math.min(at, latest);
    }

    return result;
}

export class UserAttention {
    readonly #app: NadiApp;
    constructor(app: NadiApp) {
        this.#app = app;
    }

    async hello(user: User) {
        if (!canSync(user)) {
            return {};
        }

        const doc = await this.#app.harness.snapshot(UserAttentionDoc, context);
        const saved = doc?.users[user.id];

        return canSync(this.#app.config.userById(user.id))
            ? { seen: { sessions: recent(saved?.seen), groups: recent(saved?.groupSeen) } }
            : {};
    }

    async update(user: User, body: Record<string, unknown>) {
        const { sidebarLayout, harness } = this.#app;

        sidebarLayout.requireAccess(user);

        if (body.user !== undefined && body.user !== user.id) {
            throw new HttpError(409, "The signed-in person changed.");
        }

        const sessions = marks(body.sessions);
        const groups = marks(body.groups, true);
        const restore = marks(body.restore);

        await harness.commit(async (tx) => {
            const doc = await tx.doc(UserAttentionDoc);

            sidebarLayout.requireAccess(user);
            const before = doc.users[user.id];

            doc.users[user.id] = {
                seen: recent(before?.seen, sessions, restore),
                groupSeen: recent(before?.groupSeen, groups),
            };
        }, context);

        const delta = body.restore ? { sessions, groups, restore } : { sessions, groups };

        sidebarLayout.broadcast(user, delta, "seen");

        return { ok: true };
    }
}
