/**
 * Text to speech through the owner's OpenAI-compatible `/audio/speech` service (Settings → Read aloud).
 * Reusable core: serves Read aloud playback routes and any future `tts` bot tool.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NadiApp } from "../../app.ts";
import { speechAuthHeaders, speechModel } from "../../models/providers/speech-models.ts";
import { TTS_DEFAULTS, ttsSettings } from "./function-models.ts";

export const TTS_SAMPLE_TEXT = "Hola. Esta es una prueba de lectura en voz alta.";
export const SYNTHESIS_TIMEOUT_MS = 180_000;
export const HLS_SEGMENT_SECONDS = 6;
export const HLS_TARGET_DURATION = 10;
const MAX_AUDIO_BYTES = 48 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const TRANSCODE_TIMEOUT_MS = 30_000;
const MAX_429_RETRIES = 8;
const MAX_RETRY_AFTER_MS = 5_000;
const MAX_RETRY_BACKOFF_MS = 3_000;
const DEFAULT_RETRY_DELAY_MS = 1_000;

const ACCEPTED_AUDIO_TYPES = new Set([
    "audio/wav",
    "audio/x-wav",
    "audio/wave",
    "audio/mpeg",
    "audio/mp3",
    "audio/ogg",
    "audio/aac",
    "audio/mp4",
    "audio/flac",
    "audio/webm",
]);

export type TtsFormat = "hls" | "mp3";

export type TtsOptions = {
    model?: string;
    voice?: string;
    timeoutMs?: number;
    retryDelayMs?: number;
    onRetry?: (attempt: number, waitMs: number) => void;
};

export type SynthesizedAudio = {
    bytes: Buffer;
    contentType: string;
    ms: number;
};

export type EncodedSegment = {
    bytes: Buffer;
    durationSec: number;
};

export type EncodedChunk = {
    bytes: Buffer;
    durationSec: number;
    segments: EncodedSegment[];
};

export class TtsError extends Error {
    readonly status: number;
    readonly retryAfter?: string;

    constructor(message: string, status = 502, retryAfter?: string) {
        super(message);
        this.name = "TtsError";
        this.status = status;
        this.retryAfter = retryAfter;
    }
}

let cachedFfmpeg: boolean | undefined;
let ffmpegBin = "ffmpeg";

/** Check once whether `ffmpeg` is available on PATH (used to surface a clear notice in Settings). */
export function isFfmpegAvailable(): boolean {
    if (cachedFfmpeg !== undefined) {
        return cachedFfmpeg;
    }

    const probe = spawnSync(ffmpegBin, ["-version"], {
        stdio: "ignore",
        timeout: 3_000,
    });

    cachedFfmpeg = probe.error === undefined && probe.status === 0;

    return cachedFfmpeg;
}

/** Test hook to simulate missing `ffmpeg` or a custom binary without touching PATH. */
export function setFfmpegBinaryForTests(bin: string | undefined): void {
    ffmpegBin = bin ?? "ffmpeg";
    cachedFfmpeg = undefined;
}

const activeSynthesis = new WeakMap<NadiApp, boolean>();

function looksLikeAudio(bytes: Buffer): boolean {
    if (bytes.length < 12) {
        return false;
    }

    const head4 = bytes.toString("ascii", 0, 4);

    if (head4 === "RIFF" && bytes.toString("ascii", 8, 12) === "WAVE") {
        return true;
    }

    if (head4 === "ID3" || head4 === "OggS" || head4 === "fLaC") {
        return true;
    }

    if (bytes.toString("ascii", 4, 8) === "ftyp") {
        return true;
    }

    // Raw MPEG / ADTS frame sync (11 set bits) or EBML/WebM header.
    return (
        (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) ||
        (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3)
    );
}

/** Exact duration from a standard PCM WAV header when available; undefined for non-WAV or streaming WAV. */
export function wavDurationSec(wav: Buffer): number | undefined {
    if (
        wav.length < 44 ||
        wav.toString("ascii", 0, 4) !== "RIFF" ||
        wav.toString("ascii", 8, 12) !== "WAVE"
    ) {
        return undefined;
    }

    let offset = 12;
    let byteRate = 0;
    let dataSize = 0;

    while (offset + 8 <= wav.length) {
        const id = wav.toString("ascii", offset, offset + 4);
        const size = wav.readUInt32LE(offset + 4);
        const body = offset + 8;

        if (id === "fmt " && size >= 16 && body + 12 <= wav.length) {
            byteRate = wav.readUInt32LE(body + 8);
        } else if (id === "data") {
            const available = Math.max(0, wav.length - body);

            dataSize = size === 0xffffffff || size === 0 ? available : Math.min(size, available);
            break;
        }

        const step = size + (size % 2);

        if (step <= 0 && size !== 0) {
            break;
        }

        offset = body + step;
    }

    if (byteRate <= 0 || dataSize <= 0) {
        return undefined;
    }

    return dataSize / byteRate;
}

function parseRetryAfterMs(header: string | null, fallbackMs: number): number {
    if (header === null) {
        return fallbackMs;
    }

    const trimmed = header.trim();

    if (/^\d{1,6}$/.test(trimmed)) {
        return Math.max(100, Math.min(Number(trimmed) * 1_000, MAX_RETRY_AFTER_MS));
    }

    const dateMs = Date.parse(trimmed);

    if (Number.isFinite(dateMs)) {
        return Math.max(100, Math.min(dateMs - Date.now(), MAX_RETRY_AFTER_MS));
    }

    return fallbackMs;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    }

    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);

        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        };

        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

async function readBoundedAudio(response: Response): Promise<Buffer> {
    const contentLength = Number(response.headers.get("content-length"));

    if (Number.isFinite(contentLength) && contentLength > MAX_AUDIO_BYTES) {
        void response.body?.cancel().catch(() => {});

        throw new TtsError("The read-aloud service returned too much audio for one request.", 502);
    }

    const reader = response.body?.getReader();

    if (!reader) {
        throw new TtsError("The read-aloud service returned no audio.", 502);
    }

    const parts: Uint8Array[] = [];
    let total = 0;

    try {
        for (;;) {
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            total += value.byteLength;

            if (total > MAX_AUDIO_BYTES) {
                throw new TtsError(
                    "The read-aloud service returned too much audio for one request.",
                    502,
                );
            }

            parts.push(value);
        }
    } finally {
        void reader.cancel().catch(() => {});
        reader.releaseLock();
    }

    return Buffer.concat(parts, total);
}

function checkAudioResponse(response: Response): string {
    const rawType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";

    if (
        response.ok &&
        (ACCEPTED_AUDIO_TYPES.has(rawType) || rawType === "application/octet-stream")
    ) {
        return rawType;
    }

    void response.body?.cancel().catch(() => {});

    if (response.status === 429) {
        const retryAfter = response.headers.get("retry-after") ?? undefined;

        throw new TtsError("The read-aloud service is busy. Try again shortly.", 429, retryAfter);
    }

    if (response.status === 401 || response.status === 403) {
        throw new TtsError(
            "The read-aloud service refused the request. Check its API key setting.",
            502,
        );
    }

    throw new TtsError(
        `The read-aloud service answered ${response.status} instead of audio. Check the URL, model, and voice.`,
        502,
    );
}

/** Synthesize one text chunk via OpenAI-compatible `POST {baseUrl}/audio/speech`. */
export async function synthesizeSpeech(
    app: NadiApp,
    text: string,
    options: TtsOptions = {},
    signal?: AbortSignal,
): Promise<SynthesizedAudio> {
    const settings = ttsSettings(app);
    const providerTarget =
        settings.model !== undefined ? speechModel(app, settings.model) : undefined;
    const baseUrl = providerTarget?.baseUrl ?? settings.baseUrl;

    if (baseUrl === undefined) {
        throw new TtsError(
            "Read aloud is off: choose a Read aloud model in Settings → Models → Voice.",
            400,
        );
    }

    const trimmed = text.trim();

    if (trimmed === "") {
        throw new TtsError("Nothing to read aloud.", 400);
    }

    if (trimmed.length > settings.maxChars) {
        throw new TtsError(
            `Text exceeds the configured ${settings.maxChars}-character limit.`,
            400,
        );
    }

    let headers: Headers;

    if (providerTarget !== undefined) {
        const resolved = await speechAuthHeaders(app, providerTarget.provider, signal);

        if (resolved === undefined) {
            throw new TtsError(
                `Sign in to ${providerTarget.provider} in Settings → Providers to use Read aloud.`,
                502,
            );
        }

        headers = resolved;
    } else {
        headers = new Headers({ "content-type": "application/json" });

        if (settings.keyEnv !== undefined) {
            const key = process.env[settings.keyEnv];

            try {
                if (key === undefined || key === "") {
                    throw new Error("unset");
                }

                headers.set("authorization", `Bearer ${key}`);
            } catch {
                // Fixed wording: neither the key nor the reason it was refused is quoted.
                throw new TtsError(
                    `The read-aloud key in ${settings.keyEnv} is missing or unusable on the server.`,
                    502,
                );
            }
        }
    }

    if (activeSynthesis.get(app) === true) {
        throw new TtsError("The read-aloud service is busy. Try again shortly.", 429);
    }

    activeSynthesis.set(app, true);

    const started = Date.now();
    const timeoutMs = options.timeoutMs ?? SYNTHESIS_TIMEOUT_MS;
    const retryBaseMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    const payload = JSON.stringify({
        model: options.model ?? providerTarget?.id ?? settings.model ?? TTS_DEFAULTS.model,
        input: trimmed,
        voice: options.voice ?? settings.voice,
        response_format: "wav",
    });

    try {
        for (let attempt = 0; ; attempt += 1) {
            const deadline = AbortSignal.timeout(timeoutMs);
            const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
            let response: Response;

            let contentType: string;
            let bytes: Buffer;

            try {
                response = await fetch(`${baseUrl}/audio/speech`, {
                    method: "POST",
                    headers,
                    body: payload,
                    redirect: "error",
                    signal: combined,
                });

                if (response.status === 429 && attempt < MAX_429_RETRIES) {
                    const waitMs = parseRetryAfterMs(
                        response.headers.get("retry-after"),
                        Math.min(retryBaseMs * (attempt + 1), MAX_RETRY_BACKOFF_MS),
                    );

                    void response.body?.cancel().catch(() => {});
                    options.onRetry?.(attempt + 1, waitMs);
                    await abortableSleep(waitMs, signal);
                    continue;
                }

                contentType = checkAudioResponse(response);
                bytes = await readBoundedAudio(response);
            } catch (error) {
                if (error instanceof TtsError || signal?.aborted) {
                    throw error;
                }

                throw new TtsError(
                    deadline.aborted
                        ? "The read-aloud service took too long to answer."
                        : "The read-aloud service could not be reached. Is it running?",
                    deadline.aborted ? 504 : 502,
                );
            }

            if (!looksLikeAudio(bytes)) {
                throw new TtsError("The read-aloud service returned invalid audio.", 502);
            }

            return { bytes, contentType, ms: Date.now() - started };
        }
    } finally {
        activeSynthesis.delete(app);
    }
}

function parseFfmpegDuration(stderr: string): number | undefined {
    const match = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].at(-1);

    if (!match) {
        return undefined;
    }

    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

function parseHlsSegments(dir: string): EncodedSegment[] {
    const manifest = readFileSync(join(dir, "index.m3u8"), "utf8");
    const segments: EncodedSegment[] = [];
    let pendingDur: number | undefined;
    let totalBytes = 0;

    for (const rawLine of manifest.split(/\r?\n/)) {
        const line = rawLine.trim();

        if (line.startsWith("#EXTINF:")) {
            const parsed = Number.parseFloat(line.slice(8).split(",")[0] ?? "");

            pendingDur = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
        } else if (line !== "" && !line.startsWith("#")) {
            if (!/^seg-\d+\.ts$/.test(line)) {
                throw new TtsError(
                    "Could not encode HLS segments from the read-aloud service.",
                    502,
                );
            }

            const bytes = readFileSync(join(dir, line));

            totalBytes += bytes.byteLength;

            if (totalBytes > MAX_AUDIO_BYTES) {
                throw new TtsError("Encoded audio exceeded the size limit.", 502);
            }

            segments.push({ bytes, durationSec: Math.max(0.1, pendingDur ?? 1) });
            pendingDur = undefined;
        }
    }

    if (segments.length === 0) {
        throw new TtsError("Could not encode HLS segments from the read-aloud service.", 502);
    }

    return segments;
}

function appendTrailingStderr(current: string, chunk: Buffer): string {
    const combined = current + chunk.toString("utf8");

    return combined.length > MAX_STDERR_BYTES
        ? combined.slice(combined.length - MAX_STDERR_BYTES)
        : combined;
}

/** Normalize upstream audio into a playback chunk (`hls` ~6 s MPEG-TS AAC sub-segments or `mp3` raw CBR frames). */
export async function transcodeChunk(
    audio: Buffer,
    format: TtsFormat,
    signal?: AbortSignal,
    speed = 1,
): Promise<EncodedChunk> {
    if (!isFfmpegAvailable()) {
        throw new TtsError("ffmpeg is required on the server for Read aloud audio playback.", 503);
    }

    if (signal?.aborted) {
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }

    const effectiveSpeed = Number.isFinite(speed) ? Math.min(2, Math.max(0.5, speed)) : 1;
    const speedFilter =
        Math.abs(effectiveSpeed - 1) > 0.005 ? ["-af", `atempo=${effectiveSpeed.toFixed(2)}`] : [];

    if (format === "hls") {
        const dir = mkdtempSync(join(tmpdir(), "nadi-tts-hls-"));
        const args = [
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            "pipe:0",
            "-vn",
            ...speedFilter,
            "-c:a",
            "aac",
            "-b:a",
            "64k",
            "-ar",
            "24000",
            "-ac",
            "1",
            "-f",
            "hls",
            "-hls_time",
            String(HLS_SEGMENT_SECONDS),
            "-hls_playlist_type",
            "vod",
            "-hls_segment_filename",
            join(dir, "seg-%04d.ts"),
            join(dir, "index.m3u8"),
        ];

        try {
            return await new Promise<EncodedChunk>((resolve, reject) => {
                const child = spawn(ffmpegBin, args, { stdio: ["pipe", "ignore", "pipe"] });
                let settled = false;

                const finish = (err?: unknown) => {
                    if (settled) {
                        return;
                    }

                    settled = true;
                    clearTimeout(timer);
                    signal?.removeEventListener("abort", onAbort);

                    if (err !== undefined) {
                        child.kill("SIGKILL");
                        reject(err);

                        return;
                    }

                    try {
                        const segments = parseHlsSegments(dir);
                        const durationSec = segments.reduce((sum, seg) => sum + seg.durationSec, 0);

                        resolve({ bytes: segments[0]!.bytes, durationSec, segments });
                    } catch (parseErr) {
                        reject(parseErr);
                    }
                };

                const onAbort = () =>
                    finish(signal?.reason ?? new DOMException("Aborted", "AbortError"));
                const timer = setTimeout(
                    () => finish(new TtsError("Audio encoding timed out on the server.", 504)),
                    TRANSCODE_TIMEOUT_MS,
                );

                signal?.addEventListener("abort", onAbort, { once: true });
                child.stdin.on("error", () => {});
                child.stderr.resume();

                child.on("error", () => {
                    cachedFfmpeg = false;
                    finish(
                        new TtsError(
                            "ffmpeg is required on the server for Read aloud audio playback.",
                            503,
                        ),
                    );
                });

                child.on("close", (code) => {
                    if (code === 0) {
                        finish();
                    } else {
                        finish(
                            new TtsError(
                                "Could not encode audio from the read-aloud service.",
                                502,
                            ),
                        );
                    }
                });

                child.stdin.end(audio);
            });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }

    const args = [
        "-hide_banner",
        "-loglevel",
        "info",
        "-i",
        "pipe:0",
        "-vn",
        ...speedFilter,
        "-c:a",
        "libmp3lame",
        "-b:a",
        "64k",
        "-ar",
        "24000",
        "-ac",
        "1",
        "-write_xing",
        "0",
        "-id3v2_version",
        "0",
        "-f",
        "mp3",
        "pipe:1",
    ];

    return new Promise<EncodedChunk>((resolve, reject) => {
        const child = spawn(ffmpegBin, args, { stdio: ["pipe", "pipe", "pipe"] });
        const stdout: Buffer[] = [];
        let stderrTail = "";
        let outBytes = 0;
        let settled = false;

        const finish = (err?: unknown) => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);

            if (err !== undefined) {
                child.kill("SIGKILL");
                reject(err);

                return;
            }

            const bytes = Buffer.concat(stdout, outBytes);
            const rawWav = wavDurationSec(audio);
            const durationSec = Math.max(
                0.1,
                parseFfmpegDuration(stderrTail) ??
                    (rawWav !== undefined ? rawWav / effectiveSpeed : 1),
            );

            resolve({ bytes, durationSec, segments: [{ bytes, durationSec }] });
        };

        const onAbort = () => finish(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        const timer = setTimeout(
            () => finish(new TtsError("Audio encoding timed out on the server.", 504)),
            TRANSCODE_TIMEOUT_MS,
        );

        signal?.addEventListener("abort", onAbort, { once: true });

        child.stdout.on("data", (chunk: Buffer) => {
            outBytes += chunk.byteLength;

            if (outBytes > MAX_AUDIO_BYTES) {
                finish(new TtsError("Encoded audio exceeded the size limit.", 502));

                return;
            }

            stdout.push(chunk);
        });

        child.stderr.on("data", (chunk: Buffer) => {
            stderrTail = appendTrailingStderr(stderrTail, chunk);
        });

        child.stdin.on("error", () => {});

        child.on("error", () => {
            cachedFfmpeg = false;
            finish(
                new TtsError(
                    "ffmpeg is required on the server for Read aloud audio playback.",
                    503,
                ),
            );
        });

        child.on("close", (code) => {
            if (code === 0 && outBytes > 0) {
                finish();
            } else {
                finish(new TtsError("Could not encode audio from the read-aloud service.", 502));
            }
        });

        child.stdin.end(audio);
    });
}
