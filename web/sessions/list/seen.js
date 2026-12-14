// What this browser has seen: when it last looked at each session, by the server's clock, so a run that ended since
// is new. Peek tiles show those sessions, and the session list's squares turn solid for them. Opening a session is
// looking at it, and so is having it open in sight when its run ends.
//
// Per-key paint cache: simultaneous tabs can mark different sessions without overwriting each other.
import { activeGroupId, api, readBrowserPreference, store, storedJSON } from "../stream/store.js";

const SEEN_PREFIX = "nadi.peekSeen.";
const OLD_SEEN_PREFIX = "pocket.peekSeen.";
const GROUP_SEEN_PREFIX = "nadi.groupSeen.";
/** Marks older than this are forgotten: the run they saw is long over, and the server has likely restarted since. */
const SEEN_KEEP_MS = 30 * 24 * 60 * 60_000;
const SINCE_KEY = "nadi.peekSince";
const GROUP_SINCE_KEY = "nadi.groupSeenSince";

const hidden = () => document.visibilityState === "hidden";

/** How far the server's clock is ahead of this browser's, from its last hello: runs end by the server's clock. */
let clockOffset = 0;

/** Now, by the server's clock. */
export const serverNow = () => Date.now() + clockOffset;

/** A time the server took (its clock), on this device's clock: a phone set a few minutes off still counts right. */
export const fromServer = (ms) => ms - clockOffset;

function seenId(key) {
    for (const prefix of [SEEN_PREFIX, OLD_SEEN_PREFIX]) {
        if (key?.startsWith(prefix)) {
            return key.slice(prefix.length);
        }
    }

    return null;
}

function seenAt(id) {
    const at = Number(readBrowserPreference(localStorage, SEEN_PREFIX + id));

    return at > 0 && Date.now() - at <= SEEN_KEEP_MS ? at : 0;
}

function readSeen() {
    const seen = {};

    for (const key of Object.keys(localStorage)) {
        const id = seenId(key);
        const at = id === null ? 0 : seenAt(id);

        if (at > 0) {
            seen[id] = at;
        }
    }

    return seen;
}

function groupSeenId(key) {
    return key?.startsWith(GROUP_SEEN_PREFIX) ? key.slice(GROUP_SEEN_PREFIX.length) : null;
}

function groupSeenAt(id) {
    const at = Number(localStorage.getItem(GROUP_SEEN_PREFIX + id));

    return at > 0 && Date.now() - at <= SEEN_KEEP_MS ? at : 0;
}

function readGroupSeen() {
    const seen = {};

    for (const key of Object.keys(localStorage)) {
        const id = groupSeenId(key);
        const at = id === null ? 0 : groupSeenAt(id);

        if (at > 0) {
            seen[id] = at;
        }
    }

    return seen;
}

for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(SEEN_PREFIX) && !key.startsWith(GROUP_SEEN_PREFIX)) {
        continue;
    }

    const at = Number(localStorage.getItem(key));

    if (key.startsWith(GROUP_SEEN_PREFIX)) {
        if (at > 0 && Date.now() - at > SEEN_KEEP_MS) {
            localStorage.removeItem(key);
        }

        continue;
    }

    const legacy = OLD_SEEN_PREFIX + key.slice(SEEN_PREFIX.length);

    // Keep an expired canonical mark if removing it would unmask an old value.
    if (at > 0 && Date.now() - at > SEEN_KEEP_MS && localStorage.getItem(legacy) === null) {
        localStorage.removeItem(key);
    }
}

/** Runs that ended before this browser first had these marks are old news. The server's time; null until it said. */
let since = Number(readBrowserPreference(localStorage, SINCE_KEY)) || null;
/** Group messages posted before this browser first tracked group unread are old news. */
let groupSince = Number(localStorage.getItem(GROUP_SINCE_KEY)) || null;

let user;
let owner = storedJSON("nadi.sidebarSync")?.user;
let timer;
let pending = {};
let sending;

function queue(kind, id, at) {
    if (!user) {
        return;
    }

    if (kind !== "groups") {
        delete pending[kind === "restore" ? "sessions" : "restore"]?.[id];
    }

    (pending[kind] ??= {})[id] = at;
    timer ??= setTimeout(flush, 100);
}

function retryLater(batch) {
    // A newer look cancels an undo and vice versa, even across batches.
    for (const id of Object.keys(pending.sessions ?? {})) {
        delete batch.restore?.[id];
    }

    for (const id of Object.keys(pending.restore ?? {})) {
        delete batch.sessions?.[id];
    }

    for (const [kind, marks] of Object.entries(batch)) {
        pending[kind] = { ...marks, ...pending[kind] };
    }
}

async function flush() {
    timer = undefined;

    if (sending || !user || user !== storedJSON("nadi.sidebarSync")?.user) {
        return;
    }

    const batch = pending;

    pending = {};
    sending = user;

    try {
        await api("seen", { user, ...batch }, { signal: AbortSignal.timeout(20000) });
    } catch (error) {
        if (sending === user && !(error?.status >= 400 && error.status < 500)) {
            const queued = Object.keys(pending).length;

            retryLater(batch);

            if (!queued) {
                return; // Retry on hello, not in a tight loop.
            }
        }
    } finally {
        sending = null;
    }

    if (Object.keys(pending).length) {
        timer ??= setTimeout(flush, 100);
    }
}

function mergeMarks(kind, local, remote = {}, hello) {
    const prefix = kind === "sessions" ? SEEN_PREFIX : GROUP_SEEN_PREFIX;

    for (const [id, at] of Object.entries(remote)) {
        if (at > (local[id] ?? 0)) {
            local[id] = at;
            localStorage.setItem(prefix + id, String(at));
        }
    }

    if (hello) {
        const newest = Object.entries(local)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 2048);

        for (const [id, at] of newest) {
            if (at > (remote[id] ?? 0)) {
                queue(kind, id, at);
            }
        }
    }

    return local;
}

function identify(me, marks) {
    if (owner && owner !== me.id) {
        pending = {};

        for (const key of Object.keys(localStorage)) {
            if (seenId(key) !== null || groupSeenId(key) !== null) {
                localStorage.setItem(key, "0");
            }
        }
    }

    owner = me.id;
    user = marks && me.id;
}

let lastAttention;

store.subscribe(({ attention, me }) => {
    if (!attention || attention === lastAttention || !me) {
        return;
    }

    lastAttention = attention;
    const { hello, marks } = attention;

    if (!hello && storedJSON("nadi.sidebarSync")?.user !== me.id) {
        return;
    }

    identify(me, marks);

    if (hello && Object.keys(pending).length) {
        timer ??= setTimeout(flush, 100);
    }

    const undo = { ...marks?.restore, ...pending.restore };

    store.set({
        peekSeen: mergeMarks("sessions", readSeen(), marks?.sessions, hello),
        groupSeen: mergeMarks("groups", readGroupSeen(), marks?.groups, hello),
    });

    if (Object.keys(undo).length) {
        restoreSeen(undo, undefined, Boolean(hello));
    }
});

store.set({ peekSeen: readSeen(), groupSeen: readGroupSeen() });

// Another tab of this browser marked a session or group seen (or cleared the storage).
addEventListener("storage", (event) => {
    if (event.key === null || seenId(event.key) !== null) {
        store.set({ peekSeen: readSeen() });
    }

    if (event.key === null || groupSeenId(event.key) !== null) {
        store.set({ groupSeen: readGroupSeen() });
    }
});

/** Remember that this browser looked at a session now: a run that ended before is no longer new. */
export function markSeen(id) {
    const key = SEEN_PREFIX + id;
    const ended = store.state.sessions.find((session) => session.id === id)?.endedAt ?? 0;
    // The latest look counts, whichever tab made it; the run's own end counts too, in case the clocks disagree.
    const at = Math.max(seenAt(id), serverNow(), ended);

    localStorage.setItem(key, String(at));
    queue("sessions", id, at);
    store.set({ peekSeen: { ...store.state.peekSeen, [id]: at } });
}

/** When this browser last looked at each of these sessions (0 for never), to put back with `restoreSeen`. */
export function seenSnapshot(ids) {
    return Object.fromEntries(ids.map((id) => [id, store.state.peekSeen?.[id] ?? 0]));
}

/**
 * Put looks back as `seenSnapshot` took them: what undoes marking sessions read from the list. With `expected` (a
 * snapshot taken just after the marking), only looks still as the marking left them go back: a session looked at since,
 * in this tab or another, stays seen. Returns the ids put back.
 */
export function restoreSeen(snapshot, expected, sync = true) {
    const peekSeen = { ...store.state.peekSeen };
    const back = new Set();

    for (const [id, at] of Object.entries(snapshot)) {
        if (expected !== undefined && seenAt(id) !== (expected[id] ?? 0)) {
            continue;
        }

        back.add(Number(id));

        if (sync) {
            queue("restore", id, at);
        }

        if (at > 0) {
            localStorage.setItem(SEEN_PREFIX + id, String(at));
            peekSeen[id] = at;
        } else {
            localStorage.setItem(SEEN_PREFIX + id, "0");
            delete peekSeen[id];
        }
    }

    store.set({ peekSeen });

    return back;
}

/**
 * A session whose run ended since this browser last had it open. A run older than the marks are kept counts as seen:
 * its mark may be gone, with the server up all that time.
 */
export function finishedUnseen(session, state = store.state) {
    return (
        since !== null &&
        !session.busy &&
        session.endedAt !== undefined &&
        serverNow() - session.endedAt < SEEN_KEEP_MS &&
        session.endedAt > Math.max(since, state.peekSeen?.[session.id] ?? 0)
    );
}

/** Remember that this browser looked at a Group up to `messageAt`: messages through then are no longer unread. */
export function markGroupSeen(id, messageAt = 0) {
    if (!id) {
        return;
    }

    const listedAt = store.state.groups.find((group) => group.id === id)?.last?.at ?? 0;
    const at = Math.max(groupSeenAt(id), listedAt, messageAt);

    if (at <= 0 || (at <= groupSeenAt(id) && store.state.groupSeen?.[id] === at)) {
        return;
    }

    localStorage.setItem(GROUP_SEEN_PREFIX + id, String(at));
    queue("groups", id, at);
    store.set({ groupSeen: { ...store.state.groupSeen, [id]: at } });
}

/** Whether a Group has a newer non-owner message than this browser last saw in it. */
export function isGroupUnread(group, state = store.state) {
    if (!group?.last || group.last.from === "owner" || activeGroupId(state) === group.id) {
        return false;
    }

    return (
        groupSince !== null &&
        typeof group.last.at === "number" &&
        serverNow() - group.last.at < SEEN_KEEP_MS &&
        group.last.at > Math.max(groupSince, state.groupSeen?.[group.id] ?? 0)
    );
}

/** What `finishedUnseen` depends on besides the state: a memo of it keys on this too. */
export const seenSince = () => since;

let previous = store.state.conversationId;
/** When the open session's last run ended, as this tab last marked it seen. */
let openEnded;
let previousGroup = activeGroupId(store.state);
/** When the open group's last message arrived, as this tab last marked it seen. */
let openGroupAt;
let lastServer;

/** A run that ends while its session is open in sight is seen as it ends. */
function seeOpen(state) {
    const id = state.conversationId;
    const ended = state.sessions.find((session) => session.id === id)?.endedAt;

    if (id !== null && ended !== undefined && ended !== openEnded && !hidden()) {
        openEnded = ended;
        markSeen(id);
    }

    const groupId = activeGroupId(state);
    const lastAt = state.groups.find((group) => group.id === groupId)?.last?.at;

    if (groupId !== null && lastAt !== undefined && lastAt !== openGroupAt && !hidden()) {
        openGroupAt = lastAt;
        markGroupSeen(groupId, lastAt);
    }
}

store.subscribe((state) => {
    if (state.server !== lastServer) {
        lastServer = state.server;

        if (typeof state.server?.now === "number") {
            clockOffset = state.server.now - Date.now();

            if (since === null) {
                since = state.server.now;
                localStorage.setItem(SINCE_KEY, String(since));
            }

            if (groupSince === null) {
                groupSince = state.server.now;
                localStorage.setItem(GROUP_SINCE_KEY, String(groupSince));
            }
        }
    }

    // Leaving a session sees it as it was left; opening one sees it.
    if (state.conversationId !== previous) {
        const left = previous;

        previous = state.conversationId;
        openEnded = undefined;

        if (left !== null && !hidden()) {
            markSeen(left);
        }

        if (state.conversationId !== null && !hidden()) {
            markSeen(state.conversationId);
        }
    }

    const groupId = activeGroupId(state);

    if (groupId !== previousGroup) {
        previousGroup = groupId;
        openGroupAt = undefined;
    }

    seeOpen(store.state);
});

document.addEventListener("visibilitychange", () => seeOpen(store.state));
