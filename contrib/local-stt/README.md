# local-stt

An optional local speech-to-text service for Nadi. It speaks the OpenAI transcription API and runs [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp) (MIT, the engine Hex uses) in-process, on the Vulkan iGPU or the CPU.

| Endpoint                        |                                                                                                                                                                                                                                          |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/audio/transcriptions` | multipart: `file`, `model`, `language` (`auto` or empty = detect), `prompt`, `words` (comma-separated terms to recognise; Whisper only, see below), `response_format` (`json` or `text`). Returns `{ "text", "language"?, "duration" }`. |
| `GET /v1/models`                | the three models below                                                                                                                                                                                                                   |
| `GET /health`                   | `{ "status": "ok", "models": [...], "loaded": [...] }`                                                                                                                                                                                   |

Models: `cohere-transcribe-2.0-nano` (default), `parakeet-tdt-0.6b-v3` and `whisper-large-v3-turbo`. Any other name gives a 400. Input is decoded by ffmpeg, limited to wav, ogg, webm/matroska, mp4/m4a, mp3, flac and aac files. Playlists and other containers get a 400. Errors are JSON: `{ "error": { "message", "type", "code" } }`.

Behaviour:

- A model loads on first use and unloads after 30 minutes idle (`LOCAL_STT_IDLE_SECONDS`).
- Admission comes first: for each model one request runs and one waits, and a third gets 429 before any decoding.
- Limits: 25 MB per upload, 15 minutes of audio, and one 120 s budget shared by decoding, waiting for the model and the decode loop (504 `timeout`). Model loading and the VAD call cannot be interrupted, so a cold or overloaded start can run past the budget; there is no watchdog.
- Silence returns `""`: Silero VAD finds no speech, or the text is a known Whisper silence phrase ("Gracias por ver el video", "Thanks for watching"). Without the VAD file the gate is skipped.
- The first request after an idle period is slower while the model loads.
- Logs hold the model, audio length and timing, never the text. Audio stays in memory (ffmpeg reads a memfd, not a file).

## Install

```bash
contrib/local-stt/install.sh --dry-run   # prints the plan and stops
contrib/local-stt/install.sh
```

It is for a first install and a same-version repair only. It needs `python3`, `ffmpeg`, `curl`, `systemctl` and `espeak-ng` (the smoke test needs spoken audio).

Before running it, provide the four pinned `.gguf` files listed in `install.sh` (Cohere Transcribe 2 Nano, Parakeet, Whisper and Silero VAD). Hex does not ship Nano: download [`cohere-transcribe-2.0-nano-Q8_0.gguf`](https://huggingface.co/handy-computer/cohere-transcribe-2.0-nano-gguf/resolve/main/cohere-transcribe-2.0-nano-Q8_0.gguf) (Apache 2.0, 528 MB) into that folder. By default the installer looks in `~/.local/share/hex/models/`; set `HEX_MODELS` to an absolute directory if you have the files elsewhere. The installer downloads the pinned engine assets, **not the models**. `--dry-run` prints the plan; it does not verify the files.

The installer creates `~/.local/share/local-stt/` (venv, native libraries, verified copies of the models and `server.py`), installs `~/.config/systemd/user/local-stt.service`, restarts it and smoke-tests the three models (each must return non-empty text). It enables the unit only after that passes. Nothing is system-wide.

Pinned: transcribe.cpp `v0.6.0`, `transcribe-native-0.6.0-linux-x86_64-cpu-vulkan.tar.gz` and `transcribe_cpp-0.6.0-py3-none-any.whl`; the sha256 values are in `install.sh`. To upgrade, change those lines by hand.

Settings go in `~/.config/systemd/user/local-stt.service.d/` or `~/.config/local-stt/service.env`:

- `TRANSCRIBE_BACKEND=cpu` if the Vulkan driver hangs or crashes (default `auto`).
- `LOCAL_STT_PORT`, `LOCAL_STT_MODELS`, `LOCAL_STT_IDLE_SECONDS`.

Interrupted install: if `~/.local/share/local-stt/lib.old` exists, an earlier run stopped between two renames and the script refuses to run. If `lib/` is missing, restore it with `mv ~/.local/share/local-stt/lib.old ~/.local/share/local-stt/lib`; if `lib/` exists, check that it works, then delete `lib.old` by hand. Rerun the script.

Upgrade and rollback are not automated: a different installed version is refused before anything is written. To change versions, uninstall (below), update the pins in `install.sh`, and install again.

Uninstall: `systemctl --user disable --now local-stt`, delete `~/.config/systemd/user/local-stt.service` and `~/.local/share/local-stt/`.

Then set **Settings → Models → Transcription → Service URL** in Nadi to `http://127.0.0.1:8786/v1`. Nadi does not install or start this service.

## Limits

- Only Whisper uses `prompt` and `words`; Nano and Parakeet ignore them. Nadi does not switch models for that.
- Nano knows 14 languages (ar, de, el, en, es, fr, it, ja, ko, nl, pl, pt, vi, zh): another `language` gives a 400, and with `auto` it does not report the language it heard.
- Parakeet can drift into English on long Spanish audio; Nano and Whisper did not in our test.
- The Settings Test in Nadi checks that the endpoint answers, not that a model can load and transcribe; the install smoke test does that.

- No authentication. It binds `127.0.0.1` only, so any process of the same machine can use it. That is fine on a single-user machine; do not expose the port.
- The models are copies, so Hex updating its own files does not touch them. The copy is about 2.1 GB.
- Models are memory-mapped; do not rewrite a loaded model file in place (replace it by rename, then restart).
- A deadline cancels the decode loop; a very slow clip gives 504 rather than a partial text.

## Test

```bash
python3 contrib/local-stt/test_server.py
```

The HTTP layer is tested with the engine stubbed (no models or libraries needed); decoding uses the real ffmpeg when present.
