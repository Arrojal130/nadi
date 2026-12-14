/**
 * Speech to text through the owner's OpenAI-compatible transcription service (Settings → Transcription; by default the
 * local service on 127.0.0.1:8786). There is no other provider: a service that is down or misconfigured is an error the
 * person sees, never a silent switch to another one. The audio and its text are never logged.
 */
import type { NadiApp } from "../../app.ts";
import { transcriptionSettings } from "./function-models.ts";

export type Transcript = { text: string; model: string; ms: number };
type Options = { model?: string; language?: string };

/** What the service's file name needs from the recording's type: its extension. */
const EXTENSIONS: Readonly<Record<string, string>> = {
    webm: "webm",
    ogg: "ogg",
    mp4: "m4a",
    mpeg: "mp3",
    wav: "wav",
    "x-wav": "wav",
    aac: "aac",
    flac: "flac",
};

/** A failure the caller may show as it is: it names no audio, text or key. */
export class TranscriptionError extends Error {}

function fileName(mime: string): string {
    const subtype = mime.split(";")[0]!.split("/")[1] ?? "";

    return `audio.${Object.hasOwn(EXTENSIONS, subtype) ? EXTENSIONS[subtype] : "bin"}`;
}

/** Fixed wording for a service's error code, when it names one we know. */
const CODE_MESSAGES: Readonly<Record<string, string>> = {
    model_not_found: "The service does not have that model.",
    timeout: "The service timed out on this recording.",
    busy: "The service is busy: try again shortly.",
    too_large: "The recording is too large for the service.",
};
const STATUS_MESSAGES: Readonly<Record<number, string>> = {
    400: "The service could not read this recording.",
    401: "The service refused the key.",
    403: "The service refused the key.",
    404: "The service has no such model or endpoint.",
    413: "The recording is too large for the service.",
    429: "The service is busy: try again shortly.",
};

/**
 * What a failed answer means, in words of ours: never the service's own text, which can quote the audio's content or the
 * key it was sent. Only its error code, from a fixed list, and its status choose the message.
 */
async function serviceFailure(response: Response): Promise<string> {
    let code: unknown;

    try {
        const body = (await response.json()) as { error?: { code?: unknown } };

        code = body.error?.code;
    } catch {
        code = undefined;
    }

    const byCode =
        typeof code === "string" && Object.hasOwn(CODE_MESSAGES, code)
            ? CODE_MESSAGES[code]
            : undefined;
    const detail = byCode ?? STATUS_MESSAGES[response.status] ?? "The service failed.";

    return `The transcription service answered ${response.status}. ${detail}`;
}

/** One multipart request to `{base}/audio/transcriptions`. An empty text means nothing was heard. */
export async function transcribe(
    app: NadiApp,
    bytes: Uint8Array,
    mime: string,
    options: Options,
    signal?: AbortSignal,
): Promise<Transcript> {
    const settings = transcriptionSettings(app);

    if (settings.baseUrl === undefined) {
        throw new TranscriptionError("Transcription is off: set a backend in Settings.");
    }

    const model = options.model ?? settings.model;
    const language = options.language ?? settings.language;
    const headers = new Headers();

    if (settings.keyEnv !== undefined) {
        const key = process.env[settings.keyEnv];

        try {
            if (key === undefined || key === "") {
                throw new Error("unset");
            }

            headers.set("authorization", `Bearer ${key}`);
        } catch {
            // Fixed wording: neither the key nor the reason it was refused is quoted.
            throw new TranscriptionError(
                `The transcription key in ${settings.keyEnv} is missing or unusable on the server.`,
            );
        }
    }

    const form = new FormData();

    form.set("file", new Blob([bytes as BlobPart], { type: mime }), fileName(mime));
    form.set("model", model);
    form.set("response_format", "json");

    if (language !== "auto") {
        form.set("language", language);
    }

    if (settings.prompt !== undefined) {
        form.set("prompt", settings.prompt);
    }

    const started = Date.now();
    const deadline = AbortSignal.timeout(settings.timeoutSec * 1000);
    let response: Response;

    try {
        response = await fetch(`${settings.baseUrl}/audio/transcriptions`, {
            method: "POST",
            headers,
            body: form,
            redirect: "error",
            signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
        });
    } catch (error) {
        if (signal?.aborted === true) {
            throw error;
        }

        throw new TranscriptionError(
            deadline.aborted
                ? `The transcription service did not answer within ${settings.timeoutSec} s.`
                : "The transcription service could not be reached. Is it running?",
        );
    }

    if (!response.ok) {
        throw new TranscriptionError(await serviceFailure(response));
    }

    const body = (await response.json().catch(() => undefined)) as { text?: unknown } | undefined;

    if (typeof body?.text !== "string") {
        throw new TranscriptionError("The transcription service sent an answer without text.");
    }

    return { text: body.text.trim(), model, ms: Date.now() - started };
}

/** A second of silence as a WAV file: what the Settings Test sends to prove the service answers. */
function silence(): Uint8Array {
    const samples = 16_000;
    const wav = Buffer.alloc(44 + samples * 2);

    wav.write("RIFF", 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16_000, 24);
    wav.writeUInt32LE(32_000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(samples * 2, 40);

    return wav;
}

/** The Settings Test: the model and latency when the service answers, else the plain reason it did not. */
export async function testTranscription(
    app: NadiApp,
    options: Options,
    signal?: AbortSignal,
): Promise<{ ok: true; model: string; ms: number } | { ok: false; error: string }> {
    try {
        const { model, ms } = await transcribe(app, silence(), "audio/wav", options, signal);

        return { ok: true, model, ms };
    } catch (error) {
        if (error instanceof TranscriptionError) {
            return { ok: false, error: error.message };
        }

        throw error;
    }
}

const CALLS_PER_HOUR = 20;
const HOUR_MS = 3_600_000;
const MAX_TRACKED = 1_024;
const recent = new Map<string, number[]>();

/** The tool's per-conversation cap, counted in memory: a restart starts the count over. */
export function takeTranscriptionCall(conversationId: string, now = Date.now()): boolean {
    const calls = (recent.get(conversationId) ?? []).filter((at) => now - at < HOUR_MS);

    if (calls.length >= CALLS_PER_HOUR) {
        recent.set(conversationId, calls);

        return false;
    }

    recent.delete(conversationId);
    recent.set(conversationId, [...calls, now]);

    if (recent.size > MAX_TRACKED) {
        recent.delete(recent.keys().next().value!);
    }

    return true;
}
