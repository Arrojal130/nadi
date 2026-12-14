/** What `nadi update` remembers, in `<data>/update.json` and `<data>/update.log`. Both are private. */
import { randomUUID } from "node:crypto";
import {
    closeSync,
    constants,
    existsSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { refuseDuringRestore } from "../../restore-marker.ts";
import { readJson } from "./backup.ts";
import type { UpdateCheckResult } from "./update-git.ts";

export const CHANNELS = ["stable", "main"] as const;

export type Channel = (typeof CHANNELS)[number];

export interface LastUpdate {
    ok: boolean;
    at: string;
    channel: Channel;
    fromSha: string;
    toSha: string;
    targetRef: string;
    computerChanged: boolean;
    launcherChanged: boolean;
    /** The Computer paused for an installed update that could not be started again: its container id. */
    computerDown?: string;
    backup?: string;
    /** Local edits that could not be put back: the stash commit that still holds them. */
    stash?: string;
    error?: string;
    /** The checkout is as it was before the update. */
    rolledBack?: boolean;
    /** The checkout is halfway, so nothing may start from it. Also set while an update is changing it. */
    unrecoverable?: boolean;
}

/** The updater's last message to the launcher that runs it. */
export interface UpdateOutcome {
    type: "update-outcome";
    /** The new build is installed, nothing was changed, or everything was put back. */
    runnable: boolean;
    installed: boolean;
    launcherChanged?: boolean;
}

export interface UpdateState {
    channel: Channel;
    lastCheck?: UpdateCheckResult;
    lastUpdate?: LastUpdate;
}

const STATE_FILE = "update.json";
const LOG_FILE = "update.log";
const LOG_LIMIT = 256 * 1024;

export function isChannel(value: unknown): value is Channel {
    return CHANNELS.includes(value as Channel);
}

/** The end of `text`, starting on a whole line (empty when one line is over the limit). */
function lastLines(text: string, limit: number): string {
    if (text.length <= limit) {
        return text;
    }

    const start = text.indexOf("\n", text.length - limit);

    return start < 0 ? "" : text.slice(start + 1);
}

/** Command output that is safe to show and store: no credentials or control characters, only its end. */
export function sanitize(text: string, limit = 2000): string {
    // Cut by whole lines first: half a URL could hide the credentials in it from the patterns below.
    const clean = lastLines(text, 64 * 1024)
        .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
        .replace(/\b([a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/]+@/gi, "$1***@")
        // A presigned URL carries its signature there.
        .replace(/\b(https?:\/\/[^\s?#]*)[?#]\S*/gi, "$1")
        .replace(/\b((?:proxy-)?authorization["']?\s*[:=])[^\n]*/gi, "$1 ***")
        .replace(/\b(bearer\s+)[\w.~+/=-]{8,}/gi, "$1***")
        .replace(
            /([\w-]{0,40}(?:token|password|secret|_auth|api[_-]?key)["']?\s*[=:]\s*)[^\s&]+/gi,
            "$1***",
        )
        .replace(/\b(?:gh[a-z]_|github_pat_|glpat-|npm_)[\w-]{16,}/g, "***")
        .trim();

    return clean.length > limit ? `…${clean.slice(-limit)}` : clean;
}

function replaceFile(data: string, name: string, text: string): void {
    const temporary = join(data, `.${name}.${randomUUID()}.tmp`);

    refuseDuringRestore(data);

    try {
        writeFileSync(temporary, text, { flag: "wx", mode: 0o600, flush: true });
        renameSync(temporary, join(data, name));
    } catch (error) {
        rmSync(temporary, { force: true });

        throw error;
    }
}

/** The end of the log. A link, a special file or an unreadable log counts as no history. */
function readLog(file: string): Buffer {
    let fd: number | undefined;

    try {
        // Windows has no O_NOFOLLOW, so look at the name first. O_NONBLOCK: a pipe must not hang this.
        if (!lstatSync(file).isFile()) {
            return Buffer.alloc(0);
        }

        fd = openSync(
            file,
            constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
        );
        const info = fstatSync(fd);

        if (!info.isFile()) {
            return Buffer.alloc(0);
        }

        const end = Buffer.alloc(Math.min(info.size, LOG_LIMIT));

        return end.subarray(0, readSync(fd, end, 0, end.length, info.size - end.length));
    } catch {
        return Buffer.alloc(0);
    } finally {
        if (fd !== undefined) {
            closeSync(fd);
        }
    }
}

export function readUpdateState(data: string): UpdateState {
    try {
        const state = readJson(join(data, STATE_FILE), 1024 * 1024) as Partial<UpdateState> | null;

        return { ...state, channel: isChannel(state?.channel) ? state.channel : "stable" };
    } catch {
        return { channel: "stable" };
    }
}

function writeUpdateState(data: string, change: Partial<UpdateState>): void {
    const state = { ...readUpdateState(data), ...change };

    replaceFile(data, STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

/** The owner's choice, so it may come before the first start creates the data folder. */
export function saveChannel(data: string, channel: Channel): void {
    refuseDuringRestore(data);
    mkdirSync(data, { recursive: true, mode: 0o700 });
    const { lastCheck } = readUpdateState(data);

    // What another channel offers says nothing about this one.
    writeUpdateState(data, {
        channel,
        lastCheck: lastCheck?.channel === channel ? lastCheck : undefined,
    });
}

/** Before an update changes the checkout. Without this record a crash halfway would leave no trace, so it must work. */
export function recordUpdateStart(data: string, lastUpdate: LastUpdate): void {
    if (!existsSync(data)) {
        return;
    }

    try {
        writeUpdateState(data, { lastUpdate });
    } catch (error) {
        throw new Error(
            `Update refused: could not write ${join(data, STATE_FILE)}, so nothing was changed. ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
        );
    }
}

/** Record a check or an update. It never fails the operation it describes, nor creates a data folder. */
export function recordUpdate(data: string, change: Partial<UpdateState>, log?: string): void {
    if (!existsSync(data)) {
        return;
    }

    try {
        writeUpdateState(data, change);

        if (log !== undefined) {
            const entry = `${new Date().toISOString()} ${sanitize(log, 8000)}\n`;
            const kept = Buffer.concat([
                readLog(join(data, LOG_FILE)),
                Buffer.from(entry),
            ]).subarray(-LOG_LIMIT);
            const start = kept.length < LOG_LIMIT ? 0 : kept.indexOf("\n") + 1;

            replaceFile(data, LOG_FILE, kept.subarray(start).toString("utf8"));
        }
    } catch (error) {
        console.error(
            `Could not record this in ${data}: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}
