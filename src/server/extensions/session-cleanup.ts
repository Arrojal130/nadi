/** Session cleanup: the owner removes worktrees of archived sessions, removes archived sessions or eligible retired bots, and schedules startup SQLite purges. */
// Types only: what it does is core's (`session-cleanup.ts`), through the host's internal `sessionCleanup`.
import type { ExtensionWeb, NadiHost, WebRequest } from "../extension-runtime/host.ts";

export default function createSessionCleanup(host: NadiHost, web?: ExtensionWeb) {
    // A server running older code that loaded this file as its checkout changed has no cleanup until restart.
    const cleanup = host.sessionCleanup;

    if (web === undefined || typeof cleanup?.plan !== "function") {
        return;
    }

    // Owner-only: both the browser module and every route (`access` is "owner" by default).
    web.client("session-cleanup");

    /** The sessions a request names by id. A change acts only on those its confirm showed. */
    const named = (request: WebRequest): unknown[] => {
        const { ids } = request.body;

        if (!Array.isArray(ids) || ids.length === 0) {
            throw web.error(400, "Choose the sessions.");
        }

        return ids;
    };

    web.route("GET", "job", async (request) => ({
        job: cleanup.jobStatus(request.user.id),
    }));

    web.route("POST", "plan", async (request) => {
        const { ids, olderThanDays, includeRetiredBot } = request.body;
        let chosen: unknown[];
        let bulk = false;

        if (ids !== undefined) {
            chosen = named(request);
        } else {
            if (
                typeof olderThanDays !== "number" ||
                !Number.isInteger(olderThanDays) ||
                olderThanDays < 0 ||
                olderThanDays > 3650
            ) {
                throw web.error(400, "Say how many days old, 0 to 3650.");
            }

            chosen = cleanup.archivedSessionIds(request.user.id, olderThanDays);
            bulk = true;
        }

        return {
            sessions: await cleanup.plan(request.user.id, chosen, {
                bulk,
                includeRetiredBot: includeRetiredBot === true,
            }),
            storage: await cleanup.storageStatus(request.user.id),
            job: cleanup.jobStatus(request.user.id),
        };
    });

    web.route("POST", "clean-up", async (request) => ({
        outcomes: await cleanup.cleanUp(request.user.id, named(request)),
    }));

    web.route("POST", "remove", async (request) => {
        const options = {
            bulk: request.body.bulk === true,
            includeRetiredBot: request.body.includeRetiredBot === true,
        };

        if (request.body.async === true) {
            return { job: cleanup.startRemove(request.user.id, named(request), options) };
        }

        return cleanup.removeWithStats(request.user.id, named(request), options);
    });

    web.route("POST", "remove-bot", async (request) => {
        const { id } = request.body;

        if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
            throw web.error(400, "Choose a retired bot id.");
        }

        return { outcome: await cleanup.removeBot(request.user.id, id) };
    });

    web.route("POST", "schedule-purge", async (request) => {
        const compact = request.body.compact === true;

        return { scheduled: await cleanup.schedulePurge(request.user.id, { compact }) };
    });

    web.route("POST", "cancel-purge", async (request) => cleanup.cancelPurge(request.user.id));
}
