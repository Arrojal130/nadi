#!/usr/bin/env python3
"""local-stt: an OpenAI-compatible speech-to-text server over transcribe.cpp.

POST /v1/audio/transcriptions, GET /v1/models, GET /health. Binds 127.0.0.1 only,
with no authentication: any local process can call it (see README).
Models load on first use and unload after LOCAL_STT_IDLE_SECONDS without use.
Logs hold the model, audio duration and timing, never the text.
"""

import json
import os
import re
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOST = "127.0.0.1"
PORT = int(os.environ.get("LOCAL_STT_PORT", "8786"))
MODEL_DIR = Path(os.environ.get("LOCAL_STT_MODELS", "~/.local/share/local-stt/models")).expanduser()
IDLE_SECONDS = int(os.environ.get("LOCAL_STT_IDLE_SECONDS", str(30 * 60)))
DEFAULT_MODEL = "cohere-transcribe-2.0-nano"
MODEL_FILES = {
    "cohere-transcribe-2.0-nano": "cohere-transcribe-2.0-nano-Q8_0.gguf",
    "parakeet-tdt-0.6b-v3": "parakeet-tdt-0.6b-v3-Q8_0.gguf",
    "whisper-large-v3-turbo": "whisper-large-v3-turbo-Q8_0.gguf",
}
VAD_FILE = "silero-vad-v6.2-F32.gguf"
MAX_UPLOAD_BYTES = 25 * 1024 * 1024
MAX_AUDIO_SECONDS = 15 * 60
DEADLINE_SECONDS = 120
SAMPLE_RATE = 16000
# ffmpeg demuxer names: wav, ogg, webm/matroska, mp4/m4a, mp3, flac, aac.
ALLOWED_DEMUXERS = "wav,ogg,matroska,webm,mov,mp4,m4a,mp3,flac,aac"
MAX_QUEUED_PER_MODEL = 2  # one running and one waiting; a third request gets 429

# Whole-text outputs Whisper invents on silence, compared after stripping punctuation.
HALLUCINATIONS = {
    "gracias por ver el video",
    "gracias por ver",
    "subtitulos realizados por la comunidad de amaraorg",
    "thanks for watching",
    "thank you for watching",
    "subtitles by the amaraorg community",
}


class ApiError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def is_hallucination(text):
    folded = re.sub(r"[^\w\s]", "", text.lower().replace("í", "i")).strip()
    return folded in HALLUCINATIONS


def decode_audio(data, deadline=None):
    """A self-contained audio file -> 16 kHz mono float32 PCM bytes.

    ffmpeg reads a memfd through the fd protocol (an m4a with its index at the end needs a
    seekable input). Only the fd protocol and plain audio demuxers are allowed, so a playlist
    disguised as audio cannot make ffmpeg open other files or URLs.
    """
    fd = os.memfd_create("audio")
    try:
        _write_all(fd, data)
        os.lseek(fd, 0, os.SEEK_SET)
        command = ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "fd"]
        command += ["-format_whitelist", ALLOWED_DEMUXERS, "-fd", str(fd), "-i", "fd:"]
        # Cap the output a little above the limit so a huge file cannot fill memory.
        command += ["-t", str(MAX_AUDIO_SECONDS + 1), "-vn", "-ac", "1", "-ar", str(SAMPLE_RATE)]
        command += ["-f", "f32le", "pipe:1"]
        try:
            done = subprocess.run(command, capture_output=True, timeout=max(deadline.remaining(), 1) if deadline else DEADLINE_SECONDS, pass_fds=(fd,))
        except subprocess.TimeoutExpired:
            raise ApiError(504, "timeout", "Decoding took too long")
        except FileNotFoundError:
            raise ApiError(500, "ffmpeg_missing", "ffmpeg is not installed")
    finally:
        os.close(fd)
    if done.returncode != 0 or not done.stdout:
        raise ApiError(400, "invalid_audio", "The file is not audio ffmpeg can decode")
    return done.stdout


def _write_all(fd, data):
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view) :]


def parse_multipart(content_type, body):
    """Returns ({field: str}, file_bytes_or_None) for a multipart/form-data body."""
    if not content_type.lower().startswith("multipart/form-data"):
        raise ApiError(400, "invalid_request", "Send multipart/form-data")
    header = b"Content-Type: " + content_type.encode() + b"\r\nMIME-Version: 1.0\r\n\r\n"
    message = BytesParser(policy=policy.default).parsebytes(header + body)
    fields = {}
    upload = None
    for part in message.iter_parts():
        name = part.get_param("name", header="content-disposition")
        payload = part.get_payload(decode=True) or b""
        if name == "file":
            upload = payload
        elif name:
            fields[name] = payload.decode("utf-8", "replace").strip()
    return fields, upload


class Engine:
    """transcribe.cpp models: lazy load, idle unload, one compute call at a time per model."""

    def __init__(self, model_dir=MODEL_DIR, idle_seconds=IDLE_SECONDS):
        self.model_dir = Path(model_dir)
        self.idle_seconds = idle_seconds
        self.loaded = {}  # file name -> [model, last_used]
        self._queued = {}  # model name -> admitted requests (running and waiting)
        self._slots = {}  # file name -> Lock: one compute call at a time
        self._guard = threading.Lock()

    def names(self):
        return list(MODEL_FILES)

    def start_reaper(self):
        threading.Thread(target=self._reap_forever, daemon=True).start()

    def _reap_forever(self):
        while True:
            time.sleep(60)
            self.unload_idle()

    def unload_idle(self):
        now = time.monotonic()
        with self._guard:
            candidates = [name for name, (_, used) in self.loaded.items() if now - used > self.idle_seconds]
            slots = [(name, self._slots[name]) for name in candidates]
        for name, slot in slots:
            # Holding the slot means no request is computing on this model while it is freed.
            if slot.acquire(blocking=False):
                try:
                    with self._guard:
                        entry = self.loaded.pop(name, None)
                    if entry:
                        entry[0].close()
                        log(f"unloaded idle {name}")
                finally:
                    slot.release()

    @contextmanager
    def admit(self, name):
        """Admit a request for a model before any work: one runs and one waits, a third gets 429."""
        with self._guard:
            if self._queued.get(name, 0) >= MAX_QUEUED_PER_MODEL:
                raise ApiError(429, "busy", "Too many requests for this model; retry shortly")
            self._queued[name] = self._queued.get(name, 0) + 1
        try:
            yield
        finally:
            with self._guard:
                self._queued[name] -= 1

    def _model_path(self, file_name):
        path = self.model_dir / file_name
        if not path.is_file():
            raise ApiError(503, "model_unavailable", f"Model file {file_name} is not installed")
        return path

    def check_model(self, name):
        self._model_path(MODEL_FILES[name])

    @contextmanager
    def _use(self, file_name, deadline):
        import transcribe_cpp

        path = self._model_path(file_name)
        with self._guard:
            slot = self._slots.setdefault(file_name, threading.Lock())
        if not slot.acquire(timeout=max(deadline.remaining(), 0)):
            raise ApiError(504, "timeout", "Timed out waiting for the model")
        try:
            entry = self.loaded.get(file_name)
            if entry is None:
                started = time.monotonic()
                entry = [transcribe_cpp.Model(path), time.monotonic()]
                with self._guard:
                    self.loaded[file_name] = entry
                log(f"loaded {file_name} in {time.monotonic() - started:.1f}s")
            try:
                yield entry[0]
            finally:
                entry[1] = time.monotonic()
        finally:
            slot.release()

    def has_speech(self, pcm, deadline):
        if not (self.model_dir / VAD_FILE).is_file():
            return True  # no VAD installed: skip the gate
        with self._use(VAD_FILE, deadline) as vad_model:
            with vad_model.vad_session() as vad:
                return bool(vad.run(pcm).segments)

    def transcribe(self, name, pcm, language, prompt, words, deadline):
        import transcribe_cpp

        options = {}
        if language:
            options["language"] = language
        if prompt:
            options["prompt"] = prompt
        if words:
            options["vocabulary"] = words
        try:
            with self._use(MODEL_FILES[name], deadline) as model:
                with model.session() as session:
                    # Only the decode loop can be cancelled; model load and VAD cannot.
                    timer = threading.Timer(max(deadline.remaining(), 0), session.cancel)
                    timer.start()
                    try:
                        result = session.run(pcm, **options)
                    finally:
                        timer.cancel()
        except transcribe_cpp.Aborted:
            raise ApiError(504, "timeout", "Transcription exceeded the deadline")
        except (transcribe_cpp.InvalidArgument, transcribe_cpp.UnsupportedRequest) as error:
            raise ApiError(400, "invalid_request", str(error))
        except transcribe_cpp.TranscribeError as error:
            raise ApiError(500, "engine_error", str(error))
        return result.text.strip(), result.language or None


class Deadline:
    """One time budget for a request; each bounded phase takes what is left."""

    def __init__(self, seconds=DEADLINE_SECONDS):
        self.end = time.monotonic() + seconds

    def remaining(self):
        return self.end - time.monotonic()


def log(message):
    print(message, file=sys.stderr, flush=True)


class Handler(BaseHTTPRequestHandler):
    server_version = "local-stt"
    timeout = DEADLINE_SECONDS  # socket read timeout for slow or stalled uploads

    def log_message(self, *_):
        pass

    def reply(self, status, payload, content_type="application/json"):
        body = payload.encode() if isinstance(payload, str) else json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        if status >= 400:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        self.wfile.write(body)

    def fail(self, error):
        body = {"error": {"message": error.message, "type": "invalid_request_error", "code": error.code}}
        self.reply(error.status, body)

    def do_GET(self):
        app = self.server.app
        if self.path == "/health":
            self.reply(200, {"status": "ok", "models": app.engine.names(), "loaded": list(app.engine.loaded)})
        elif self.path == "/v1/models":
            models = [{"id": name, "object": "model", "owned_by": "local-stt"} for name in app.engine.names()]
            self.reply(200, {"object": "list", "data": models})
        else:
            self.fail(ApiError(404, "not_found", "Unknown path"))

    def do_POST(self):
        if self.path != "/v1/audio/transcriptions":
            self.fail(ApiError(404, "not_found", "Unknown path"))
            return
        try:
            self.reply_transcription()
        except ApiError as error:
            self.fail(error)
        except (TimeoutError, ConnectionError):
            self.close_connection = True
        except Exception as error:
            log(f"unexpected {type(error).__name__}")
            self.fail(ApiError(500, "server_error", "Unexpected server error"))

    def _upload_length(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise ApiError(400, "invalid_request", "Invalid Content-Length") from None
        if length <= 0:
            raise ApiError(411, "length_required", "Content-Length is required")
        if length > MAX_UPLOAD_BYTES + 65536:
            raise ApiError(413, "file_too_large", "Upload exceeds 25 MB")
        return length

    def reply_transcription(self):
        app = self.server.app
        started = time.monotonic()
        length = self._upload_length()
        fields, upload = parse_multipart(self.headers.get("Content-Type", ""), self.rfile.read(length))
        if not upload:
            raise ApiError(400, "invalid_request", "The file field is required")
        if len(upload) > MAX_UPLOAD_BYTES:
            raise ApiError(413, "file_too_large", "Upload exceeds 25 MB")
        name = fields.get("model") or DEFAULT_MODEL
        if name not in MODEL_FILES:
            raise ApiError(400, "model_not_found", f"Unknown model; use one of {', '.join(MODEL_FILES)}")
        response_format = fields.get("response_format", "json")
        if response_format not in ("json", "text"):
            raise ApiError(400, "invalid_request", "response_format must be json or text")
        language = fields.get("language", "")
        language = None if language in ("", "auto") else language
        words = [word.strip() for word in fields.get("words", "").split(",") if word.strip()]

        deadline = Deadline()
        text = ""
        detected = None
        with app.engine.admit(name):
            pcm = app.decode(upload, deadline)
            seconds = len(pcm) / 4 / SAMPLE_RATE
            if seconds > MAX_AUDIO_SECONDS:
                raise ApiError(413, "audio_too_long", "Audio exceeds 15 minutes")
            app.engine.check_model(name)
            if app.engine.has_speech(pcm, deadline):
                text, detected = app.engine.transcribe(name, pcm, language, fields.get("prompt"), words, deadline)
                if is_hallucination(text):
                    text = ""
        log(f"{name} audio={seconds:.1f}s total={time.monotonic() - started:.2f}s empty={not text}")
        if response_format == "text":
            self.reply(200, text, "text/plain; charset=utf-8")
            return
        payload = {"text": text, "duration": round(seconds, 2)}
        if detected:
            payload["language"] = detected
        self.reply(200, payload)


class App:
    def __init__(self, engine, decode=decode_audio):
        self.engine = engine
        self.decode = decode


def make_server(app, port=PORT):
    server = ThreadingHTTPServer((HOST, port), Handler)
    server.daemon_threads = True
    server.app = app
    return server


def main():
    engine = Engine()
    engine.start_reaper()
    server = make_server(App(engine))
    log(f"local-stt listening on {HOST}:{PORT}, models in {MODEL_DIR}")
    server.serve_forever()


if __name__ == "__main__":
    main()
