/** Owner-only Read aloud HTTP routes: native HLS (`.m3u8` + `.ts`) for Safari/iOS and MP3 chunks for MSE browsers. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { NadiApp } from "../app.ts";
import {
    HLS_TARGET_DURATION,
    isFfmpegAvailable,
    synthesizeSpeech,
    transcodeChunk,
    TTS_SAMPLE_TEXT,
    TtsError,
    type EncodedChunk,
    type EncodedSegment,
    type TtsFormat,
} from "../nadi/function-models/tts.ts";
import { ttsSettings } from "../nadi/function-models/function-models.ts";
import { isTtsConfigured } from "../models/providers/speech-models.ts";
import { speechChunks } from "../nadi/function-models/tts-text.ts";
import { HttpError } from "../runtime/errors.ts";
import { type ApiRequest, conversationId, json, send } from "./io.ts";

const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_RETAINED_JOBS = 3;
const JOB_TTL_MS = 10 * 60_000;

class PlaybackJob {
    readonly id: string;
    readonly format: TtsFormat;
    readonly chunks: readonly string[];
    readonly ready: (EncodedChunk | undefined)[];
    readonly controller = new AbortController();
    readonly createdAt = Date.now();
    error: TtsError | undefined;
    stopped = false;
    busy = false;
    #targetCount = 1;
    #nextIndex = 0;
    #pumping = false;
    #waiters = new Set<() => void>();
    #pumpDone: Promise<void> = Promise.resolve();
    readonly #app: NadiApp;
    readonly #store: TtsPlaybackStore;

    constructor(
        app: NadiApp,
        store: TtsPlaybackStore,
        id: string,
        format: TtsFormat,
        chunks: string[],
    ) {
        this.#app = app;
        this.#store = store;
        this.id = id;
        this.format = format;
        this.chunks = chunks;
        this.ready = Array.from({ length: chunks.length });
    }

    get done(): boolean {
        return this.#nextIndex >= this.chunks.length && this.error === undefined && !this.stopped;
    }

    get readyCount(): number {
        let count = 0;

        while (count < this.ready.length && this.ready[count] !== undefined) {
            count += 1;
        }

        return count;
    }

    get settled(): Promise<void> {
        return this.#pumpDone;
    }

    requestUpTo(count: number): void {
        if (this.stopped || this.error !== undefined) {
            return;
        }

        const clamped = Math.min(this.chunks.length, Math.max(this.#targetCount, count));

        if (clamped > this.#targetCount) {
            this.#targetCount = clamped;
        }

        this.#startPump();
    }

    stop(): void {
        if (this.stopped) {
            return;
        }

        this.stopped = true;
        this.controller.abort();
        this.#notify();
    }

    async waitForChunk(index: number, reqSignal?: AbortSignal): Promise<EncodedChunk> {
        if (reqSignal?.aborted) {
            throw new HttpError(499, "Request cancelled.");
        }

        this.requestUpTo(index + 2);

        while (
            this.ready[index] === undefined &&
            this.error === undefined &&
            !this.stopped &&
            !reqSignal?.aborted
        ) {
            await this.#waitForUpdate(reqSignal);
        }

        if (reqSignal?.aborted) {
            throw new HttpError(499, "Request cancelled.");
        }

        if (this.ready[index] !== undefined) {
            return this.ready[index]!;
        }

        if (this.error !== undefined) {
            throw this.error;
        }

        throw new HttpError(499, "Playback stopped.");
    }

    /** Flatten ready HLS sub-segments in order, tracking which chunk owns each segment for 1-ahead pacing. */
    hlsSegments(): { chunkIndex: number; discontinuity: boolean; segment: EncodedSegment }[] {
        const list: { chunkIndex: number; discontinuity: boolean; segment: EncodedSegment }[] = [];
        const count = this.readyCount;

        for (let chunkIndex = 0; chunkIndex < count; chunkIndex += 1) {
            const subs = this.ready[chunkIndex]!.segments;

            for (let subIndex = 0; subIndex < subs.length; subIndex += 1) {
                list.push({
                    chunkIndex,
                    discontinuity: chunkIndex > 0 && subIndex === 0,
                    segment: subs[subIndex]!,
                });
            }
        }

        return list;
    }

    #notify(): void {
        for (const wake of this.#waiters) {
            wake();
        }

        this.#waiters.clear();
    }

    #waitForUpdate(reqSignal?: AbortSignal): Promise<void> {
        return new Promise((resolve) => {
            const wake = () => {
                reqSignal?.removeEventListener("abort", wake);
                this.#waiters.delete(wake);
                resolve();
            };

            this.#waiters.add(wake);
            reqSignal?.addEventListener("abort", wake, { once: true });
        });
    }

    #startPump(): void {
        if (this.#pumping || this.stopped || this.error !== undefined) {
            return;
        }

        if (this.#nextIndex >= this.#targetCount) {
            return;
        }

        this.#pumping = true;
        this.#pumpDone = this.#store.enqueue(async () => {
            try {
                while (
                    !this.stopped &&
                    this.error === undefined &&
                    this.#nextIndex < this.#targetCount
                ) {
                    const idx = this.#nextIndex;

                    this.busy = false;
                    const synthesized = await synthesizeSpeech(
                        this.#app,
                        this.chunks[idx]!,
                        {
                            onRetry: () => {
                                this.busy = true;
                            },
                        },
                        this.controller.signal,
                    );

                    this.busy = false;
                    const encoded = await transcodeChunk(
                        synthesized.bytes,
                        this.format,
                        this.controller.signal,
                        ttsSettings(this.#app).speed,
                    );

                    if (this.stopped) {
                        break;
                    }

                    this.ready[idx] = encoded;
                    this.#nextIndex = idx + 1;

                    // Once chunk 0 is ready, immediately prefetch chunk 1 so transitions stay seamless.
                    if (idx === 0 && this.chunks.length > 1 && this.#targetCount < 2) {
                        this.#targetCount = 2;
                    }

                    this.#notify();
                }
            } catch (caught) {
                if (!this.stopped) {
                    this.error =
                        caught instanceof TtsError
                            ? caught
                            : new TtsError("The read-aloud service failed.", 502);
                }

                this.#notify();
            } finally {
                this.busy = false;
                this.#pumping = false;

                if (
                    !this.stopped &&
                    this.error === undefined &&
                    this.#nextIndex < this.#targetCount
                ) {
                    this.#startPump();
                }
            }
        });
    }
}

class TtsPlaybackStore {
    readonly jobs = new Map<string, PlaybackJob>();
    readonly errors = new Map<string, string>();
    readonly #stoppedIds = new Set<string>();
    readonly #pending = new Map<string, Promise<PlaybackJob>>();
    activeId: string | undefined;
    #serial: Promise<void> = Promise.resolve();

    recordError(id: string, message: string): void {
        this.errors.set(id, message);

        while (this.errors.size > 8) {
            const oldest = this.errors.keys().next().value;

            if (oldest === undefined) {
                break;
            }

            this.errors.delete(oldest);
        }
    }

    enqueue(task: () => Promise<void>): Promise<void> {
        const next = this.#serial.then(task, task);

        this.#serial = next.catch(() => {});

        return next;
    }

    prune(): void {
        const now = Date.now();

        for (const [id, job] of this.jobs) {
            if (id !== this.activeId && now - job.createdAt > JOB_TTL_MS) {
                job.stop();
                this.jobs.delete(id);
            }
        }

        while (this.jobs.size > MAX_RETAINED_JOBS) {
            const oldest = [...this.jobs.keys()].find((id) => id !== this.activeId);

            if (oldest === undefined) {
                break;
            }

            this.jobs.get(oldest)?.stop();
            this.jobs.delete(oldest);
        }
    }

    getOrCreate(
        app: NadiApp,
        id: string,
        format: TtsFormat,
        resolveChunks: () => Promise<string[]>,
    ): Promise<PlaybackJob> {
        const existing = this.jobs.get(id);

        if (existing !== undefined) {
            if (existing.format !== format) {
                throw new HttpError(409, "Playback job format mismatch.");
            }

            return Promise.resolve(existing);
        }

        const inflight = this.#pending.get(id);

        if (inflight !== undefined) {
            return inflight;
        }

        const created = this.#create(app, id, format, resolveChunks).finally(() => {
            this.#pending.delete(id);
        });

        this.#pending.set(id, created);

        return created;
    }

    async #create(
        app: NadiApp,
        id: string,
        format: TtsFormat,
        resolveChunks: () => Promise<string[]>,
    ): Promise<PlaybackJob> {
        const chunks = await resolveChunks();

        if (this.#stoppedIds.delete(id)) {
            throw new HttpError(499, "Playback stopped.");
        }

        if (this.activeId !== undefined && this.activeId !== id) {
            this.jobs.get(this.activeId)?.stop();
        }

        const job = new PlaybackJob(app, this, id, format, chunks);

        this.jobs.set(id, job);
        this.activeId = id;
        this.prune();

        return job;
    }

    stop(id: string): void {
        if (this.#pending.has(id)) {
            this.#stoppedIds.add(id);

            while (this.#stoppedIds.size > 16) {
                const oldest = this.#stoppedIds.values().next().value;

                if (oldest === undefined) {
                    break;
                }

                this.#stoppedIds.delete(oldest);
            }
        }

        this.jobs.get(id)?.stop();

        if (this.activeId === id) {
            this.activeId = undefined;
        }
    }

    close(): void {
        for (const job of this.jobs.values()) {
            job.stop();
        }

        this.jobs.clear();
        this.activeId = undefined;
    }
}

const stores = new WeakMap<NadiApp, TtsPlaybackStore>();

function storeFor(app: NadiApp): TtsPlaybackStore {
    let store = stores.get(app);

    if (store === undefined) {
        store = new TtsPlaybackStore();
        stores.set(app, store);
    }

    return store;
}

/** Stop any active TTS synthesis and ffmpeg processes when the app closes. */
export function closeTtsPlayback(app: NadiApp): void {
    stores.get(app)?.close();
}

async function resolveTargetBlocks(route: ApiRequest): Promise<readonly string[]> {
    const { app, url, user } = route;

    if (url.searchParams.get("test") === "1") {
        return [TTS_SAMPLE_TEXT];
    }

    const session = url.searchParams.get("session");
    const entryParam = url.searchParams.get("entry");

    if (session !== null && entryParam !== null) {
        if (!/^\d+$/.test(entryParam)) {
            throw new HttpError(400, "Invalid entry ID.");
        }

        const id = conversationId(session);
        const entry = await app.transcripts.fullEntry(id, Number(entryParam), true);

        if (entry === undefined || entry.kind !== "assistant") {
            throw new HttpError(404, "No such reply.");
        }

        return entry.blocks.flatMap((block) => (block.type === "text" ? [block.text] : []));
    }

    const groupId = url.searchParams.get("group");
    const messageId = url.searchParams.get("message");

    if (groupId !== null && messageId !== null) {
        const group = await app.groups.get(user, groupId);
        const message = group.messages.find(
            (item) => item.id === messageId && item.from !== "owner" && item.kind !== "roster",
        );

        if (message === undefined) {
            throw new HttpError(404, "No such group reply.");
        }

        return [message.text];
    }

    throw new HttpError(400, "Specify a session entry, group message, or test sample.");
}

async function resolveTargetChunks(route: ApiRequest): Promise<string[]> {
    const settings = ttsSettings(route.app);

    if (!isTtsConfigured(route.app)) {
        throw new HttpError(
            400,
            "Read aloud is off: choose a Read aloud model in Settings → Models → Voice.",
        );
    }

    if (!isFfmpegAvailable()) {
        throw new HttpError(503, "ffmpeg is required on the server for Read aloud audio playback.");
    }

    const blocks = await resolveTargetBlocks(route);
    const chunks = speechChunks(blocks, settings.maxChars);

    if (chunks.length === 0) {
        throw new HttpError(422, "Nothing to read aloud in this reply.");
    }

    return chunks;
}

function serveBytesWithRange(
    request: IncomingMessage,
    response: ServerResponse,
    bytes: Buffer,
    contentType: string,
    extraHeaders: Record<string, string> = {},
): void {
    const range = request.headers.range;
    const baseHeaders: Record<string, string> = {
        "accept-ranges": "bytes",
        "cache-control": "no-store",
        ...extraHeaders,
    };

    if (typeof range === "string") {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);

        if (match && (match[1] !== "" || match[2] !== "")) {
            let start: number;
            let end: number;

            if (match[1] === "") {
                // RFC 7233 suffix-byte-range-spec (`bytes=-500`): last N bytes.
                const suffix = Number(match[2]);

                start = Math.max(0, bytes.length - suffix);
                end = bytes.length - 1;
            } else {
                start = Number(match[1]);
                end =
                    match[2] === ""
                        ? bytes.length - 1
                        : Math.min(Number(match[2]), bytes.length - 1);
            }

            if (start <= end && start < bytes.length) {
                const slice = bytes.subarray(start, end + 1);

                response.writeHead(206, {
                    "content-type": contentType,
                    "content-range": `bytes ${start}-${end}/${bytes.length}`,
                    "content-length": String(slice.length),
                    ...baseHeaders,
                });
                response.end(slice);

                return;
            }
        }

        response.writeHead(416, { "content-range": `bytes */${bytes.length}`, ...baseHeaders });
        response.end();

        return;
    }

    send(response, 200, bytes, contentType, baseHeaders);
}

function forwardError(response: ServerResponse, error: unknown): never {
    if (error instanceof TtsError) {
        if (error.retryAfter !== undefined && /^\d{1,6}$/.test(error.retryAfter.trim())) {
            response.setHeader("retry-after", error.retryAfter.trim());
        }

        throw new HttpError(error.status, error.message);
    }

    throw error;
}

function requestSignal(_request: IncomingMessage, response: ServerResponse): AbortSignal {
    const controller = new AbortController();

    const onClose = () => {
        if (!response.writableEnded) {
            controller.abort();
        }
    };

    response.once("close", onClose);
    response.once("finish", () => response.off("close", onClose));

    return controller.signal;
}

function buildPlaylist(job: PlaybackJob): string {
    const entries = job.hlsSegments();
    const lines = [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        `#EXT-X-TARGETDURATION:${HLS_TARGET_DURATION}`,
        "#EXT-X-MEDIA-SEQUENCE:0",
        "#EXT-X-PLAYLIST-TYPE:EVENT",
    ];

    for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;

        if (entry.discontinuity) {
            lines.push("#EXT-X-DISCONTINUITY");
        }

        lines.push(`#EXTINF:${entry.segment.durationSec.toFixed(3)},`);
        lines.push(`seg/${i}.ts`);
    }

    if (job.done) {
        lines.push("#EXT-X-ENDLIST");
    }

    return `${lines.join("\n")}\n`;
}

/** `/api/tts/jobs/:jobId/{playlist.m3u8, seg/:idx.ts, part/:idx.mp3, status, stop}` — unrestricted owner only. */
export async function ttsRoutes(route: ApiRequest, parts: string[], method: string): Promise<void> {
    const { app, request, response, user } = route;

    if (user.role !== "owner" || user.sessions !== undefined) {
        throw new HttpError(403, "Only the owner can use Read aloud.");
    }

    if (parts[1] !== "jobs" || parts[2] === undefined || !JOB_ID.test(parts[2])) {
        throw new HttpError(404, "Unknown Read aloud route.");
    }

    const jobId = parts[2];
    const action = parts[3];
    const store = storeFor(app);

    if (action === "stop" && parts[4] === undefined && method === "POST") {
        store.stop(jobId);

        return json(response, 200, { ok: true });
    }

    if (action === "status" && parts[4] === undefined && method === "GET") {
        const job = store.jobs.get(jobId);

        if (job === undefined) {
            const recorded = store.errors.get(jobId);

            if (recorded !== undefined) {
                return json(response, 200, {
                    ready: 0,
                    total: 0,
                    done: false,
                    stopped: true,
                    busy: false,
                    error: recorded,
                });
            }

            throw new HttpError(404, "No such playback job.");
        }

        return json(response, 200, {
            ready: job.readyCount,
            total: job.chunks.length,
            done: job.done,
            stopped: job.stopped,
            busy: job.busy,
            error: job.error?.message ?? null,
        });
    }

    if (action === "playlist.m3u8" && parts[4] === undefined && method === "GET") {
        try {
            const job = await store.getOrCreate(app, jobId, "hls", () =>
                resolveTargetChunks(route),
            );
            const sig = requestSignal(request, response);

            await job.waitForChunk(0, sig);

            if (job.error !== undefined) {
                throw job.error;
            }

            if (job.stopped) {
                throw new HttpError(499, "Playback stopped.");
            }

            const body = buildPlaylist(job);

            return send(response, 200, body, "application/vnd.apple.mpegurl", {
                "cache-control": "no-store",
            });
        } catch (error) {
            if (error instanceof HttpError || error instanceof TtsError) {
                store.recordError(jobId, error.message);
            }

            return forwardError(response, error);
        }
    }

    if (action === "seg" && parts[4] !== undefined && parts[5] === undefined && method === "GET") {
        const match = /^(\d+)\.ts$/.exec(parts[4]);

        if (!match) {
            throw new HttpError(404, "Unknown segment.");
        }

        const job = store.jobs.get(jobId);
        const index = Number(match[1]);

        if (job === undefined || job.format !== "hls") {
            throw new HttpError(404, "Segment not found.");
        }

        const entries = job.hlsSegments();
        const entry = entries[index];

        if (entry === undefined) {
            throw new HttpError(404, "Segment not found.");
        }

        // Advance 1-ahead prefetch based on the chunk owning this segment.
        job.requestUpTo(entry.chunkIndex + 2);

        return serveBytesWithRange(request, response, entry.segment.bytes, "video/mp2t");
    }

    if (action === "part" && parts[4] !== undefined && parts[5] === undefined && method === "GET") {
        const match = /^(\d+)\.mp3$/.exec(parts[4]);

        if (!match) {
            throw new HttpError(404, "Unknown audio part.");
        }

        const index = Number(match[1]);

        try {
            const job =
                index === 0
                    ? await store.getOrCreate(app, jobId, "mp3", () => resolveTargetChunks(route))
                    : store.jobs.get(jobId);

            if (job === undefined || job.format !== "mp3" || index >= job.chunks.length) {
                throw new HttpError(404, "Audio part not found.");
            }

            const chunk = await job.waitForChunk(index, requestSignal(request, response));

            return serveBytesWithRange(request, response, chunk.bytes, "audio/mpeg", {
                "x-tts-total": String(job.chunks.length),
                "x-tts-duration": chunk.durationSec.toFixed(3),
            });
        } catch (error) {
            return forwardError(response, error);
        }
    }

    throw new HttpError(404, "Unknown Read aloud route.");
}
