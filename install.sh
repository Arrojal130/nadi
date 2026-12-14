#!/bin/sh
# Install Nadi. Two ways to run it:
#   sh ./install.sh [--no-link] [doctor options]        in an extracted or cloned Nadi folder
#   curl -fsSL <url of this file> | sh -s -- [options]  downloads Nadi first
# Options of the second way, or their variables:
#   --channel stable|main  NADI_CHANNEL      newest release (default), or the main branch
#   --dir DIR              NADI_INSTALL_DIR  where to install (default ~/.local/share/nadi)
#   --repo URL             NADI_REPO_URL     Git repository to install from
#   --data DIR                               Nadi data folder, if not the default one
#   --no-link                                do not create the nadi command in ~/.local/bin
# Everything is in functions and the last line starts them, so a cut download runs nothing.
set -eu

MARK='# Managed by Nadi installer'
PATH_LINE='export PATH="$HOME/.local/bin:$PATH"'
NODE_HELP='Install Node.js 22.19 or newer with npm from https://nodejs.org/download, then rerun the installer.'
stage=

say() {
    printf '%s\n' "$*"
}

fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

need_npm() {
    command -v npm >/dev/null 2>&1 || fail "npm is missing. $NODE_HELP"
}

# Print $1 as one literal shell word, safe to paste.
quote() {
    quoted=$(printf '%s' "$1" | sed "s/'/'\\\\''/g")
    printf "'%s'" "$quoted"
}

# Put ~/.local/bin on the PATH of new terminals, once per file. Fails if a file cannot be written.
save_path() {
    case ${SHELL:-} in
        */zsh) set -- "${ZDOTDIR:-$HOME}/.zshrc" ;;
        */bash)
            # A login bash reads only the first of these.
            login=$HOME/.profile
            for file in "$HOME/.bash_login" "$HOME/.bash_profile"; do
                if [ -f "$file" ]; then
                    login=$file
                fi
            done
            set -- "$HOME/.bashrc" "$login"
            ;;
        *) set -- "$HOME/.profile" ;;
    esac
    for file in "$@"; do
        if ! grep -qxF "$PATH_LINE" "$file" 2>/dev/null; then
            { printf '\n%s\n%s\n' '# Added by Nadi installer' "$PATH_LINE" >>"$file"; } 2>/dev/null || return 1
        fi
        say "~/.local/bin is on the PATH of new terminals, from $file"
    done
}

# Create ~/.local/bin/nadi for the checkout in $1. A problem here never fails the installation.
link_command() {
    if [ -z "${HOME:-}" ]; then
        return 0
    fi
    bin=$HOME/.local/bin
    shim=$bin/nadi
    run="node $(quote "$1/bin/nadi.js")"
    if [ -e "$shim" ] || [ -L "$shim" ]; then
        if [ -L "$shim" ] || [ ! -f "$shim" ] || ! grep -qxF "$MARK" "$shim"; then
            say "Kept $shim: it is not from this installer. Run Nadi with: $run"
            return 0
        fi
    fi
    if ! mkdir -p "$bin" ||
        ! printf '#!/bin/sh\n%s\nexec %s "$@"\n' "$MARK" "$run" >"$shim.$$" ||
        ! chmod 755 "$shim.$$" || ! mv -f "$shim.$$" "$shim"; then
        rm -f "$shim.$$"
        say "Could not create $shim. Run Nadi with: $run"
        return 0
    fi
    say "The nadi command is $shim and runs $1"
    found=$(command -v nadi || true)
    if [ -n "$found" ] && [ "$found" != "$shim" ]; then
        say "Another nadi comes first on your PATH: $found. Run this one with: $(quote "$shim")"
        return 0
    fi
    case ":${PATH:-}:" in
        *":$bin:"*) ;;
        *)
            if save_path; then
                say 'To use nadi in this terminal too, run:'
            else
                say 'Could not change your shell profile. Add this line to it yourself, and run it in this terminal:'
            fi
            say "  $PATH_LINE"
            ;;
    esac
}

install_here() {
    cd -P -- "$(dirname -- "$0")"
    link=1
    # Take --no-link out and keep the other arguments, for Doctor, exactly as they are.
    count=$#
    while [ "$count" -gt 0 ]; do
        if [ "$1" = --no-link ]; then
            link=
        else
            set -- "$@" "$1"
        fi
        shift
        count=$((count - 1))
    done

    if ! command -v node >/dev/null 2>&1 || ! node bin/nadi.js --check-node; then
        fail "$NODE_HELP"
    fi
    need_npm

    npm ci
    if [ -n "$link" ]; then
        link_command "$(pwd -P)"
    fi
    status=0
    node bin/nadi.js doctor "$@" || status=$?
    if [ "$status" -eq 0 ]; then
        say 'Next (from this folder): npm start -- --access local'
    else
        say 'Fix the blocking checks above, then rerun: node bin/nadi.js doctor' >&2
    fi
    exit "$status"
}

# Read `git ls-remote --tags` and print the highest vX.Y.Z with its commit, comparing numbers.
# An annotated tag is listed twice; the second line (^{}) has the commit.
newest_release() {
    awk '{
        ref = $2
        peeled = sub(/\^[{][}]$/, "", ref)
        if (ref !~ /^refs\/tags\/v[0-9]+[.][0-9]+[.][0-9]+$/) next
        tag = substr(ref, 11)
        split(substr(tag, 2), part, ".")
        order = part[1] - best[1]
        if (order == 0) order = part[2] - best[2]
        if (order == 0) order = part[3] - best[3]
        if (name == "" || order > 0 || (tag == name && peeled)) {
            name = tag
            sha = $1
            for (i = 1; i <= 3; i++) best[i] = part[i]
        }
    } END { if (name != "") print name, sha }'
}

download() {
    channel=${NADI_CHANNEL:-stable}
    dir=${NADI_INSTALL_DIR:-}
    repo=${NADI_REPO_URL:-https://github.com/Heeervas/nadi.git}
    data=
    link=1
    while [ "$#" -gt 0 ]; do
        case $1 in
            --no-link)
                link=
                shift
                continue
                ;;
            --channel | --dir | --repo | --data) [ -n "${2:-}" ] || fail "$1 needs a value." ;;
            *) fail "Unknown option: $1. Use --channel, --dir, --repo, --data or --no-link." ;;
        esac
        case $1 in
            --channel) channel=$2 ;;
            --dir) dir=$2 ;;
            --repo) repo=$2 ;;
            --data) data=$2 ;;
        esac
        shift 2
    done

    case $channel in
        stable | main) ;;
        *) fail "The channel must be stable or main, not $channel." ;;
    esac
    if [ -z "$dir" ]; then
        [ -n "${HOME:-}" ] || fail 'HOME is not set. Choose a folder with --dir.'
        dir=$HOME/.local/share/nadi
    fi
    # npm and Nadi run from another folder below, so relative paths would change meaning.
    case $dir in /*) ;; *) dir=$PWD/$dir ;; esac
    case $data in '' | /*) ;; *) data=$PWD/$data ;; esac

    if ! command -v node >/dev/null 2>&1 ||
        ! node -e "const [a, b] = process.versions.node.split('.').map(Number); process.exit(a > 22 || (a === 22 && b >= 19) ? 0 : 1)"; then
        fail "$NODE_HELP"
    fi
    need_npm
    command -v git >/dev/null 2>&1 || fail 'Install Git, then rerun the installer.'

    if [ -e "$dir/.git" ] && [ -f "$dir/bin/nadi.js" ]; then
        say "Nadi is already installed in $dir. To update it, run: nadi update"
        say "Without the nadi command: node $(quote "$dir/bin/nadi.js") update"
        exit 0
    fi
    if { [ -e "$dir" ] || [ -L "$dir" ]; } && { [ ! -d "$dir" ] || [ -n "$(ls -A "$dir")" ]; }; then
        fail "$dir already exists and is not a Nadi checkout. Nothing was changed. Choose another folder with --dir or NADI_INSTALL_DIR."
    fi

    export GIT_TERMINAL_PROMPT=0
    if [ "$channel" = stable ]; then
        tags=$(git ls-remote --tags -- "$repo") || fail "Could not read the releases of $repo."
        release=$(printf '%s\n' "$tags" | newest_release)
        [ -n "$release" ] || fail 'There is no release (vX.Y.Z) yet. To install the main branch, use --channel main or NADI_CHANNEL=main.'
        say "Installing Nadi ${release% *} in $dir"
    else
        say "Installing Nadi from main in $dir"
    fi

    # Prepare it beside the target, so a failed installation leaves nothing half done there.
    mkdir -p "$(dirname -- "$dir")"
    trap '[ -z "$stage" ] || rm -rf -- "$stage"' EXIT
    trap 'exit 130' HUP INT TERM
    stage=$(mktemp -d "$(dirname -- "$dir")/.nadi-install.XXXXXX")
    git clone --quiet --no-checkout -- "$repo" "$stage"
    if [ "$channel" = stable ]; then
        git -C "$stage" checkout --quiet --detach "${release#* }"
    else
        git -C "$stage" checkout --quiet main
    fi
    [ -f "$stage/bin/nadi.js" ] || fail "$repo is not a Nadi repository."
    (cd "$stage" && npm ci)
    if [ "$channel" = main ]; then
        # Otherwise the first update would go back to the newest release.
        (cd "$stage" && node bin/nadi.js update --set-channel main ${data:+--data "$data"})
    fi
    if [ -d "$dir" ]; then
        rmdir -- "$dir"
    fi
    mv -- "$stage" "$dir"
    stage=

    if [ -n "$link" ]; then
        link_command "$(cd -P -- "$dir" && pwd -P)"
    fi
    status=0
    (cd "$dir" && node bin/nadi.js doctor ${data:+--data "$data"}) || status=$?
    start="node $(quote "$dir/bin/nadi.js")"
    if [ "$status" -eq 0 ]; then
        say "Next: $start --access local${data:+ --data $(quote "$data")}"
    else
        say "Nadi is installed. Fix the blocking checks above, then rerun: $start doctor" >&2
    fi
    exit "$status"
}

# Only this file's own folder counts. The current folder may be any other Nadi checkout.
if [ -n "${0:-}" ] && [ -f "$0" ] && [ -f "$(dirname -- "$0")/bin/nadi.js" ]; then
    install_here "$@"
else
    # The script itself can be standard input, so nothing else may read it.
    download "$@" </dev/null
fi
