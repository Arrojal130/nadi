# Shared Computer, Host Workspaces, Paths & Desktop

## Quick Start & Key Paths

```bash
# Run Nadi from a repo clone (Node >= 22.19; no build step)
npm install
npm start                        # interactive launcher (default port 8787)
npm start -- --access tailscale-serve
# Launcher keys: q quit · r restart server · a change access · o open browser · s QR code
```

### Host Paths

- `<repo>/` — Nadi code (`src/`, `web/`, `skills/`, `prompts/`, `computer/`, `docs/`)
- `<dataDir>/` (`--data`, `NADI_DIR`, `NOID_DIR`, or `~/.nadi/`) — `pocket.sqlite`, `config.json`, `extensions/`, `themes/`, `gates/`, `secrets/vault.json` (mode `0600` plaintext — never read directly), `uploads/<conversation>/`
- `~/.pi/agent/` — Pi sign-ins (`auth.json`), models, settings, `AGENTS.md`, `skills/`, `prompts/`, `trust.json`
- `~/.agents/agents/*.md` — File-backed bot definitions (`om.md` for Host Om)
- `~/.agents/skills/` — Shared Host skills (overrides built-in skills)
- `~/Nadi/bots/<bot>/` and `~/Nadi/shared/` — Default Host bot workspaces and Host shared folder (never mounted in Docker)
- `~/Nadi/computer/bots/<bot>/` and `~/Nadi/computer/shared/` — Host backing folder for Computer workspaces (mounted into Docker as `/nadi`)

### Computer Paths (Shared Docker Container)

- `/home/nadi/` — Computer home (Docker volume; browser downloads stay in `/home/nadi/shared/downloads/`)
- `/nadi/bots/<bot>/` — Bot workspace (backed by `~/Nadi/computer/bots/<bot>/` when mounted)
- `/nadi/shared/` — Shared handoff folder between Computer bots (backed by `~/Nadi/computer/shared/`)
- `.cache/uploads/` — Chat attachments inside a Computer bot workspace
- `/opt/skills/` — Optional owner read-only shared skills bind
- `/opt/nadi-app-skills/` — Built-in Computer app skills (e.g. `nadi-app-publishing`)
- `/opt/nadi-skills/` — Built-in Nadi skills (`om` lives here on Computer)

## Host vs Shared Computer

- **Host bots** run directly on the owner's machine in their configured Host folder (`~/Nadi/bots/<bot>/` or custom `nadiFolder` outside `~/Nadi/computer/`). Commands run as the owner's user (unsandboxed, subject to approval guards).
- **Computer bots** share one persistent Debian Bookworm Docker container (`nadi-computer`, UID 1000, no `sudo`, no Docker-in-Docker, no `systemd`, no `cron`).
    - Each bot's workspace is `/nadi/bots/<bot>` (backed by Host `~/Nadi/computer/bots/<bot>` when the managed bind is mounted; falls back to `/home/nadi/bots/<bot>` if unbound).
    - Shared handoff folder: `/nadi/shared` (or `/home/nadi/shared` if unbound).
    - Chat attachments land in `.cache/uploads/` (workspace) or `uploads/`.

## Installing Tools on the Computer

Check base tools before installing anything: the Computer already ships Node.js 26 (`npm`, `npx`), Python 3 (`venv`, `openpyxl`), `uv`/`uvx`, `rg`, `fd`, `git`, `gh`, `ssh`, `curl`, `wget`, `jq`, `sqlite3`, `unzip`, `xz`, `build-essential`, `ffmpeg`, `pandoc`, `pdftotext` (poppler), ImageMagick, and Chromium.

1. **Project-local (preferred for one project):** `npm install` in the project folder, a Python `venv`, or `uv run --with <pkg>`.
2. **Shared Computer CLIs (`nadi-packages`, no sudo, persists across rebuilds):**
    ```bash
    nadi-packages install npm <name[@version]>    # npm lifecycle scripts off
    nadi-packages install uv <name[==version]>    # single PyPI wheel, no extra deps
    nadi-packages install brew <formula>          # Linux amd64 core bottle, no runtime deps
    nadi-packages remove npm|uv|brew <name>
    ```
    Stores have a 2 GiB soft allocation limit and require 5 GiB free space. Check inventory in **Settings → Computer → Installed tools → Refresh installed tools**.
3. **Owner image packages (system/apt or multi-dep tools):** owner edits **Settings → Computer → Image packages** (up to 24 apt/npm/PyPI entries) and clicks **Rebuild with saved list**. Never tell a Computer bot to run `apt-get install`.

## Host Folder Binds & Computer Maintenance

- **Host binds:** configured by the owner in **Settings → Computer → Folders** (mounted under `/opt`, `/mnt`, or `/srv`; read-only by default). Saving updates the draft; **Recreate computer** applies active mounts.
- **Maintenance:** **Restart** keeps active folders; **Recreate** applies saved folders; **Rebuild** builds a candidate image from saved image packages. All wait for idle (running tools, shells, browser, or Desktop holds).
- **`computer_maintenance` tool (Om on Host only, explicit-only):** in Om's private original Host chat with Host development enabled, `computer_maintenance({ action: "restart" | "recreate" })` queues maintenance for idle. Not callable from Codemode, routines, or other bots.
- **Docker storage prerequisite:** new builds require native Linux Docker with at least **5 GiB free** on each relevant store (and `NADI_DOCKER_CONTAINERD_ROOT` when using containerd snapshotter).

## Built-in Browser, Desktop & App Publishing

- **Browser (`tool_search("browser")` → `browser`):** drives a tab in Chromium via CDP with structured DOM snapshots and refs. Prefer `browser` over `desktop` for all web tasks.
- **Desktop (`desktop`):** shared Fluxbox X11 desktop (`DISPLAY=:100`) where the owner can watch or take over (**Rail → Desktop**). Use **Sign in for the bots** in the Desktop view for manual logins or cookie transfer (**Use my Chrome** on WSL).
- **Publishing web apps on the Computer:** load the `noid-app-publishing` skill (`/opt/nadi-app-skills/nadi-app-publishing/SKILL.md`) for reserved ports **12100–12109** (no bundled homepage), registry format, and watchdog enrollment. Never edit Caddy or publish host ports manually.
