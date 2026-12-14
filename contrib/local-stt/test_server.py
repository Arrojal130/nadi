"""HTTP-layer tests for server.py with the transcribe.cpp engine stubbed.

Run: python3 contrib/local-stt/test_server.py
"""

import contextlib
import http.client
import io
import json
import shutil
import struct
import sys
import tempfile
import threading
import unittest
import wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import server  # noqa: E402


class StubEngine:
    def __init__(self):
        self.speech = True
        self.text = "hola mundo"
        self.error = None
        self.admission_error = None
        self.calls = []
        self.loaded = {}

    def names(self):
        return list(server.MODEL_FILES)

    @contextlib.contextmanager
    def admit(self, name):
        if self.admission_error:
            raise self.admission_error
        yield

    def check_model(self, name):
        pass

    def has_speech(self, pcm, deadline):
        return self.speech

    def transcribe(self, name, pcm, language, prompt, words, deadline):
        if self.error:
            raise self.error
        self.calls.append((name, language, prompt, words))
        return self.text, "es"


def wav_bytes(seconds=1):
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(8000)
        out.writeframes(struct.pack("<h", 1000) * 8000 * seconds)
    return buffer.getvalue()


def multipart(fields, file_bytes=b"audio"):
    boundary = "XBOUNDARYX"
    parts = []
    for name, value in fields.items():
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())
    if file_bytes is not None:
        head = f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.webm"\r\n\r\n'
        parts.append(head.encode() + file_bytes + b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.engine = StubEngine()
        pcm = struct.pack("<f", 0.1) * 16000
        self.decoded = 0

        def decode(data, deadline):
            self.decoded += 1
            return pcm

        self.http = server.make_server(server.App(self.engine, decode=decode), port=0)
        threading.Thread(target=self.http.serve_forever, daemon=True).start()

    def tearDown(self):
        self.http.shutdown()
        self.http.server_close()

    def call(self, method, path, body=None, content_type=None, **headers):
        connection = http.client.HTTPConnection("127.0.0.1", self.http.server_address[1])
        if content_type:
            headers["Content-Type"] = content_type
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        raw = response.read().decode()
        connection.close()
        return response.status, raw

    def transcribe(self, fields, file_bytes=b"audio"):
        body, content_type = multipart(fields, file_bytes)
        return self.call("POST", "/v1/audio/transcriptions", body, content_type)

    def test_binds_loopback_only(self):
        self.assertEqual(self.http.server_address[0], "127.0.0.1")

    def test_models_and_health(self):
        status, raw = self.call("GET", "/v1/models")
        self.assertEqual(status, 200)
        self.assertEqual([m["id"] for m in json.loads(raw)["data"]], list(server.MODEL_FILES))
        self.assertEqual(json.loads(self.call("GET", "/health")[1])["status"], "ok")

    def test_transcribes_with_default_model_and_options(self):
        status, raw = self.transcribe({"language": "es", "prompt": "Nadi", "words": "Nadi, Om"})
        self.assertEqual(status, 200)
        payload = json.loads(raw)
        self.assertEqual((payload["text"], payload["language"], payload["duration"]), ("hola mundo", "es", 1.0))
        self.assertEqual(self.engine.calls, [("cohere-transcribe-2.0-nano", "es", "Nadi", ["Nadi", "Om"])])

    def test_auto_language_and_text_format(self):
        status, raw = self.transcribe({"model": "whisper-large-v3-turbo", "language": "auto", "response_format": "text"})
        self.assertEqual((status, raw), (200, "hola mundo"))
        self.assertIsNone(self.engine.calls[0][1])

    def test_errors_are_json(self):
        status, raw = self.transcribe({"model": "gpt-4o"})
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(raw)["error"]["code"], "model_not_found")
        self.assertEqual(self.transcribe({}, file_bytes=None)[0], 400)
        self.assertEqual(self.transcribe({"response_format": "srt"})[0], 400)
        self.assertEqual(self.call("GET", "/nope")[0], 404)
        self.assertEqual(self.call("POST", "/v1/audio/transcriptions", b"x", "application/json")[0], 400)

    def test_malformed_content_length_is_bad_request(self):
        status, raw = self.call("POST", "/v1/audio/transcriptions", **{"Content-Length": "bad"})
        self.assertEqual((status, json.loads(raw)["error"]["code"]), (400, "invalid_request"))

    def test_silence_cannot_hide_a_missing_model(self):
        with tempfile.TemporaryDirectory() as models:
            engine = server.Engine(models)
            self.engine.check_model = lambda name: engine.check_model(name)
            self.engine.speech = False
            status, raw = self.transcribe({})
        self.assertEqual(status, 503)
        self.assertEqual(json.loads(raw)["error"]["code"], "model_unavailable")

    def test_engine_errors_keep_their_status(self):
        self.engine.error = server.ApiError(429, "busy", "Too many requests")
        status, raw = self.transcribe({})
        self.assertEqual((status, json.loads(raw)["error"]["code"]), (429, "busy"))

    def test_busy_model_is_rejected_before_decoding(self):
        self.engine.admission_error = server.ApiError(429, "busy", "Too many requests")
        self.assertEqual(self.transcribe({})[0], 429)
        self.assertEqual(self.decoded, 0)

    def test_admission_allows_one_running_and_one_waiting(self):
        engine = server.Engine("/nonexistent")
        with engine.admit("m"), engine.admit("m"):
            with self.assertRaises(server.ApiError) as raised:
                with engine.admit("m"):
                    pass
            self.assertEqual(raised.exception.status, 429)
            with engine.admit("other"):
                pass
        with engine.admit("m"):
            pass

    def test_silence_and_hallucination_return_empty_text(self):
        self.engine.speech = False
        self.assertEqual(json.loads(self.transcribe({})[1])["text"], "")
        self.assertEqual(self.engine.calls, [])
        self.engine.speech = True
        self.engine.text = "¡Gracias por ver el video!"
        self.assertEqual(json.loads(self.transcribe({})[1])["text"], "")

    def test_oversize_upload_is_rejected(self):
        original = server.MAX_UPLOAD_BYTES
        server.MAX_UPLOAD_BYTES = 10
        try:
            status, raw = self.transcribe({}, file_bytes=b"x" * 70000)
        finally:
            server.MAX_UPLOAD_BYTES = original
        self.assertEqual((status, json.loads(raw)["error"]["code"]), (413, "file_too_large"))

    def test_audio_over_the_duration_limit_is_rejected(self):
        original = server.MAX_AUDIO_SECONDS
        server.MAX_AUDIO_SECONDS = 0.5
        try:
            status, raw = self.transcribe({})
        finally:
            server.MAX_AUDIO_SECONDS = original
        self.assertEqual((status, json.loads(raw)["error"]["code"]), (413, "audio_too_long"))


@unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
class DecodeTest(unittest.TestCase):
    def test_decodes_wav_to_16k_mono_float(self):
        pcm = server.decode_audio(wav_bytes(1))
        self.assertAlmostEqual(len(pcm) / 4 / server.SAMPLE_RATE, 1.0, places=1)

    def test_rejects_a_playlist_disguised_as_audio(self):
        playlist = b"#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n/etc/hostname\n#EXT-X-ENDLIST\n"
        with self.assertRaises(server.ApiError) as raised:
            server.decode_audio(playlist)
        self.assertEqual(raised.exception.status, 400)

    def test_rejects_non_audio(self):
        with self.assertRaises(server.ApiError) as raised:
            server.decode_audio(b"not audio at all")
        self.assertEqual(raised.exception.status, 400)


if __name__ == "__main__":
    unittest.main()
