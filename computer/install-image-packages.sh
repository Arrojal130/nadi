#!/bin/sh
set -eu
umask 022
export PATH=/usr/local/bin:/usr/bin:/bin
manifest=/opt/nadi/image-packages
prefix=/opt/nadi/image-tools

# Each input file is generated from canonical, whitespace-free specs. Split only on newlines;
# never let the shell glob package data or treat it as a command.
set -f
IFS='
'
case "$1" in
    apt)
        set -- $(cat "$manifest/apt")
        if [ "$#" -gt 0 ]; then
            apt-get update
            DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends --no-remove -- "$@"
            find /var/lib/apt/lists -mindepth 1 -delete
        fi
        ;;
    user)
        mkdir -p "$prefix/npm" "$prefix/home"
        export HOME="$prefix/home"
        cd "$prefix/npm"
        set -- $(cat "$manifest/npm")
        if [ "$#" -gt 0 ]; then
            printf '{"private":true}\n' >package.json
            : > "$HOME/global-npmrc"
            npm_public() {
                npm --userconfig=/dev/null --globalconfig="$HOME/global-npmrc" --registry=https://registry.npmjs.org/ \
                    --ignore-scripts --no-audit --no-fund --allow-git=none --allow-remote=none \
                    --allow-file=none --allow-directory=none "$@"
            }
            npm_public install --package-lock-only -- "$@"
            # Lock sources before extracting tarballs, including npm aliases, peers and optional dependencies.
            node <<'JS'
const lock = require('./package-lock.json');
for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path) continue;
    if (entry.inBundle) continue; // bytes come in an already checked registry tarball
    if (entry.link || !entry.integrity || typeof entry.resolved !== 'string' ||
        !entry.resolved.startsWith('https://registry.npmjs.org/')) {
        throw new Error('Non-registry source in the npm dependency tree');
    }
}
JS
            npm_public ci
        fi
        set -- $(cat "$manifest/python")
        if [ "$#" -gt 0 ]; then
            /usr/bin/python3 -I -m venv "$prefix/python"
            # pip/uv can otherwise follow direct URLs from dependency metadata. Require an explicit
            # wheel list from PyPI and check that it supplies the normal runtime requirements.
            uv --no-config --no-cache pip install --python "$prefix/python/bin/python" \
                --default-index=https://pypi.org/simple/ --no-deps --only-binary=:all: -- "$@"
            uv --no-config --no-cache pip check --python "$prefix/python/bin/python"
        fi
        rm -rf "$HOME"
        ;;
    *) exit 2 ;;
esac