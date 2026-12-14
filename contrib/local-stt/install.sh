#!/usr/bin/env bash
# Installs local-stt as a systemd user service. Safe to run again.
# Usage: install.sh [--dry-run]   (--dry-run prints the plan and stops)
set -euo pipefail

VERSION=0.6.0
RELEASE_URL="https://github.com/handy-computer/transcribe.cpp/releases/download/v${VERSION}"
NATIVE_TAR="transcribe-native-${VERSION}-linux-x86_64-cpu-vulkan.tar.gz"
NATIVE_SHA256=6c5825c73f98f7413c66450fabb31e9c3213434f9491356aa78e09ea8964da6d
WHEEL="transcribe_cpp-${VERSION}-py3-none-any.whl"
WHEEL_SHA256=ff3d52a1ae704163a5340ff19c92842b8a9906ca44e1d87e4c5c2178b596d85f
# The files copied from Hex's model folder, with the sha256 they must have. Hex does not ship
# Cohere Transcribe 2 Nano: download it there first (see README).
MODELS=(
    "cohere-transcribe-2.0-nano-Q8_0.gguf 2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89"
    "parakeet-tdt-0.6b-v3-Q8_0.gguf 5859f77944efcd8eafa23a6350731960b2b55b2203df51f319665c807d802cc7"
    "whisper-large-v3-turbo-Q8_0.gguf d5e65f2b0828802ae2c231673d31982cebe3a778c95d9494a9f3efee6bd17448"
    "silero-vad-v6.2-F32.gguf 0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6"
)

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HEX_MODELS="${HEX_MODELS:-$HOME/.local/share/hex/models}"
ROOT="$HOME/.local/share/local-stt"
UNIT_DIR="$HOME/.config/systemd/user"
PORT=8786

cat <<PLAN
local-stt install plan (transcribe.cpp v${VERSION}):
  1. create a Python venv in $ROOT/venv and install the $WHEEL wheel (sha256 checked, no dependencies pulled)
  2. download $NATIVE_TAR (sha256 checked) into $ROOT/lib
  3. copy ${#MODELS[@]} files from $HEX_MODELS to $ROOT/models (only those, sha256 checked)
  4. copy server.py to $ROOT and local-stt.service to $UNIT_DIR
  5. start local-stt with systemctl --user restart (127.0.0.1:$PORT only)
  6. smoke test: espeak-ng speech must give non-empty text from each model
  7. only then enable the unit so it starts at login
First install and same-version repair only: a different installed version is refused.
PLAN
if [[ "${1:-}" == "--dry-run" ]]; then
    exit 0
fi

for tool in python3 ffmpeg curl sha256sum systemctl tar espeak-ng; do
    command -v "$tool" > /dev/null || { echo "missing tool: $tool" >&2; exit 1; }
done

check_sha() { # file expected
    echo "$2  $1" | sha256sum --check --status
}

# Refuse anything but a first install or a same-version repair, before writing anything.
if [[ -d "$ROOT/lib.old" ]]; then
    echo "$ROOT/lib.old is left by an interrupted swap; see 'Interrupted install' in README.md" >&2
    exit 1
fi
if [[ -x "$ROOT/venv/bin/python" ]]; then
    installed="$("$ROOT/venv/bin/python" -I -c "import importlib.metadata as m; print(m.version('transcribe-cpp'))" 2> /dev/null || true)"
    if [[ -n "$installed" && "$installed" != "$VERSION" ]]; then
        echo "transcribe-cpp $installed is installed; this script installs only $VERSION and does not upgrade or roll back" >&2
        exit 1
    fi
fi
if [[ -f "$ROOT/lib/.version" && "$(cat "$ROOT/lib/.version")" != "$VERSION" ]]; then
    echo "native library $(cat "$ROOT/lib/.version") is installed; this script does not upgrade or roll back" >&2
    exit 1
fi

work="$(mktemp -d /tmp/local-stt.XXXX)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$ROOT/models" "$ROOT/lib" "$UNIT_DIR"

echo "[1/6] venv and binding"
[[ -x "$ROOT/venv/bin/python" ]] || python3 -m venv "$ROOT/venv"
if [[ "$("$ROOT/venv/bin/python" -I -c "import importlib.metadata as m; print(m.version('transcribe-cpp'))" 2> /dev/null || true)" != "$VERSION" ]]; then
    curl -fsSL -o "$work/$WHEEL" "$RELEASE_URL/$WHEEL"
    check_sha "$work/$WHEEL" "$WHEEL_SHA256" || { echo "wheel sha256 mismatch" >&2; exit 1; }
    "$ROOT/venv/bin/python" -m pip install --quiet --no-deps "$work/$WHEEL"
fi

echo "[2/6] native library"
if [[ "$(cat "$ROOT/lib/.version" 2> /dev/null)" != "$VERSION" ]]; then
    curl -fsSL -o "$work/$NATIVE_TAR" "$RELEASE_URL/$NATIVE_TAR"
    check_sha "$work/$NATIVE_TAR" "$NATIVE_SHA256" || { echo "native library sha256 mismatch" >&2; exit 1; }
    mkdir "$work/native"
    tar -xzf "$work/$NATIVE_TAR" -C "$work/native" --strip-components=1
    rm -rf "$ROOT/lib.new"
    mv "$work/native" "$ROOT/lib.new"
    echo "$VERSION" > "$ROOT/lib.new/.version"
    [[ ! -d "$ROOT/lib" ]] || mv "$ROOT/lib" "$ROOT/lib.old"
    mv "$ROOT/lib.new" "$ROOT/lib"
    # lib.old, if any, is the previous copy of this same version; an interrupted swap keeps it.
    rm -rf "$ROOT/lib.old"
fi

echo "[3/6] models"
for entry in "${MODELS[@]}"; do
    read -r file expected <<< "$entry"
    if [[ -f "$ROOT/models/$file" ]] && check_sha "$ROOT/models/$file" "$expected"; then
        continue
    fi
    [[ -f "$HEX_MODELS/$file" ]] || { echo "missing $HEX_MODELS/$file" >&2; exit 1; }
    check_sha "$HEX_MODELS/$file" "$expected" || { echo "unexpected sha256 for $file" >&2; exit 1; }
    cp "$HEX_MODELS/$file" "$ROOT/models/$file.part"
    check_sha "$ROOT/models/$file.part" "$expected" || { rm -f "$ROOT/models/$file.part"; echo "copy of $file is corrupt" >&2; exit 1; }
    mv "$ROOT/models/$file.part" "$ROOT/models/$file"
done

echo "[4/6] files"
install -m 0644 "$HERE/server.py" "$ROOT/server.py"
install -m 0644 "$HERE/local-stt.service" "$UNIT_DIR/local-stt.service"

echo "[5/6] service"
systemctl --user daemon-reload
systemctl --user restart local-stt.service

echo "[6/6] smoke test"
base="http://127.0.0.1:$PORT"
for _ in $(seq 1 30); do
    curl -fsS --max-time 5 "$base/health" > /dev/null 2>&1 && break
    sleep 1
done
curl -fsS --max-time 10 "$base/health"
echo
clip="$work/clip.wav"
espeak-ng -v es -w "$clip" "Hola, esto es una prueba de transcripción."
for model in cohere-transcribe-2.0-nano parakeet-tdt-0.6b-v3 whisper-large-v3-turbo; do
    reply="$(curl -fsS --max-time 180 -w ' (%{time_total}s)' "$base/v1/audio/transcriptions" -F "file=@$clip" -F "model=$model")"
    echo "$model: $reply"
    if [[ "$reply" == *'"text": ""'* ]]; then
        echo "smoke test failed: $model returned no text for a spoken clip; the unit is not enabled" >&2
        exit 1
    fi
done
systemctl --user enable local-stt.service
echo "local-stt is running on $base and enabled"
