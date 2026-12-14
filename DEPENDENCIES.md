# Dependencies

## Setup

Install a current security release of [Node.js](https://nodejs.org/download) with npm. Nadi requires Node.js 22.19 or newer. Git is not needed to
extract or install the ZIP, but repository tools need it. Shell tools on Host bots use a local shell.

| OS      | To install Nadi from an extracted ZIP                | For Host bot tools                                                 |
| ------- | ---------------------------------------------------- | ------------------------------------------------------------------ |
| Linux   | POSIX `sh`; run `sh ./install.sh`                    | Git and Bash from your distribution (Pi can fall back to `sh`)     |
| macOS   | System shell; run `sh ./install.sh`                  | System Bash; install Git, for example via `xcode-select --install` |
| Windows | Windows PowerShell 5.1 or later; run `.\install.ps1` | [Git for Windows](https://git-scm.com/download/win) with Git Bash  |

If Windows marks the downloaded script as blocked, review it and, if you trust it, run
`Unblock-File -LiteralPath .\install.ps1`. If your organization's policy still prohibits running it,
follow that policy or run `npm.cmd ci` and `node bin/nadi.js doctor` manually.

Both scripts use the checkout's lockfile (`npm ci`). Run `node bin/nadi.js doctor --data "<data-folder>" --port 8787`
to recheck your chosen path and port; add `--json` to get check IDs, status, fixes and which failures block launch.
Doctor checks whether the directory looks usable without creating it, and checks the port on loopback. It reports
dependencies, shell, git, browser, Docker and Tailscale. It never opens provider sign-ins or API keys.
Connect a model provider in **Settings → Providers** after starting Nadi; the Pi libraries are bundled by npm.

Add `--essentials --json` to Doctor for an optional inventory of selected Host tools and base Python modules. This works from an extracted checkout before `npm ci`; it doesn't install anything or change which checks block launch. The inventory looks at the calling process's PATH, not the browser, a bot, or a project's shell profile. Missing means not found in the checked scope, not uninstalled. Unknown covers results we couldn't verify, such as a timeout or a shim. On Windows, version probes are limited to recognized native installations, not Store aliases or project binaries.

Bots with shell access can get a short runtime hint in their prompt. Host hints come from the server's environment at startup. Computer hints describe verified Python and ImageMagick differences in the running image, not the bot's PATH or its installed tools. Nadi never starts the Computer to get this hint. The hint is refreshed when the Computer starts or is replaced and when the owner refreshes its installed tools. While it loads or if it fails, only the usual Computer description is available. `Not in base Python` does not cover user packages, project virtual environments, or whether a detected module imports successfully. Check the actual working environment before installing anything.

A local Chromium-family browser (Chrome, Chromium, Brave or Edge) is optional for Host browsing. Use `NADI_BROWSER_PATH` if detection does not find it. Docker is optional for the Computer and sandboxed Evals trials. An engine answering Doctor does not establish Computer support. Tailscale is optional for [phone access](#phone-access).

### One-line installer

The [one-line installer](README.md#quick-start) needs Node.js with npm, and Git. It clones Nadi, installs the locked dependencies, adds the `nadi` command and runs Doctor. It refuses a folder with other files in it. In a folder that already has Nadi's Git checkout it changes nothing: use `nadi update` there.

| Option                   | Variable           | Meaning                                                                                     |
| ------------------------ | ------------------ | ------------------------------------------------------------------------------------------- |
| `--channel stable\|main` | `NADI_CHANNEL`     | Newest `vX.Y.Z` release (default), or the `main` branch, which later updates then follow    |
| `--dir DIR`              | `NADI_INSTALL_DIR` | Where to install: `~/.local/share/nadi` by default, or `%LOCALAPPDATA%\Nadi\app` on Windows |
| `--repo URL`             | `NADI_REPO_URL`    | Another Git repository, such as your fork                                                   |
| `--data DIR`             |                    | Nadi data folder for Doctor and the saved channel. Pass it again when you start Nadi.       |
| `--no-link`              |                    | Do not add the `nadi` command                                                               |

After Doctor passes, the Windows installer asks whether to register Nadi to start at login and request a start now. The default is No. With `--no-service` or redirected input, it skips the question and prints commands for starting manually or opting in. The Linux and macOS installer does not start Nadi.

On Linux and macOS pass options after `sh -s --`, for example `curl -fsSL <url> | sh -s -- --channel main`. With `irm … | iex` set the variables first, for example `$env:NADI_CHANNEL = 'main'`.

The `nadi` command is a small script, `~/.local/bin/nadi` or `%LOCALAPPDATA%\Nadi\bin\nadi.cmd`. It runs the checkout where an installer last ran, also when you run `install.sh` or `install.ps1` in a checkout of your own. An installer never replaces a file there that it did not create. If that folder is not on your PATH, the installer adds it: to your user PATH on Windows, and to your shell's startup file (`~/.zshrc`, `~/.bashrc` and your login profile, or `~/.profile`) on Linux and macOS. If another `nadi` is already on your PATH, that one keeps working and the installer prints how to run the new one.

## Computer on Docker Desktop

On Windows, run Docker Desktop in Linux containers mode with a local Docker context. macOS uses the same Docker Desktop engine check and managed workspace mount, but real-machine File Sharing and builds are unverified until tested on macOS hardware. Remote engines, rootless engines, and WSL talking to Windows Docker Desktop are not supported.

- **Automatic managed workspace (`~/Nadi/computer/` ↔ `/nadi`):** works on native Linux (host UID 1000), Windows Docker Desktop, and macOS Docker Desktop (unverified on macOS hardware). Computer bot workspaces live on the Host under `~/Nadi/computer/bots/<name>/` and `~/Nadi/computer/shared/`, so back them up with your normal Host backups. On Windows, heavy `npm install` trees and Python virtualenvs run faster inside `/tmp` or `/home/nadi` in the container volume than across the Windows bind mount.
- **Optional custom Host folders (**Settings → Computer → Host folders**):** available on native Linux rootful Docker only (unavailable on Windows and macOS).

New Computer image builds require at least **5 GiB free on the host drive that holds your home directory**, where Docker Desktop keeps its VM disk image by default. This check does not measure space inside the VM or follow a disk image moved to another drive.

`nadi backup` does **not** archive the Computer's container volume (`/home/nadi`, including browser profile and downloads) on Docker Desktop. It prints a warning; Computer bot workspaces in `~/Nadi/computer/` live on the Host and should be backed up with your Host files, and copy anything you need from `/home/nadi` yourself. When Docker Desktop is reachable, project Samskara cards inside active managed binds are still discovered.

## Start at login

Quit the foreground launcher first. From the same, stable checkout, run `node bin/nadi.js service install --data "<data-folder>" --port 8787`. Use the **Data** path and port shown by your launcher.
This registers one launcher for your OS user, for the next login. It does not start a second copy now.
Keep the checkout, Node binary and data path in place. The service listens only on `127.0.0.1` and doesn't
print the reusable owner link. Use `service status` and `service uninstall` with the same `node bin/nadi.js`
prefix. `service start`, `service stop` and `service restart` act at once and leave start at login as it is. They
refuse a registration that `service install` did not make, including a systemd unit with drop-ins. Uninstall removes only the managed registration and leaves the data in place; on Linux, macOS and
Windows it also stops the Nadi that registration started.

- **Linux:** needs a systemd user manager. The command uses the example `nadi.service` and will not replace a hand-made one; see [the systemd guide](docs/systemd.md).
- **macOS:** needs a graphical login session, and registers a user LaunchAgent.
- **Windows:** needs Task Scheduler, Windows PowerShell and Windows Script Host enabled. Registers a logon task for your own user, without elevation, and uses the GUI script host to hide the console. Task paths cannot contain `%`.

Login managers don't load your terminal's shell profile. Provider settings stored through Nadi still use Pi's
normal configuration path. If your setup depends on custom environment variables (including a custom Pi
profile or credentials supplied through your terminal), configure them in your OS user service environment or
start Nadi manually. See [platform status](README.md#platform-status) for what has been tried. `service start`, `stop` and `restart` on macOS and Windows have only been tested against
simulated service managers, not on real machines.

## Backup and recovery

For `backup`, `restore` and command-line ZIP updates, stop the launcher, server, and any background jobs that can write to the data or browser profile. If you use the Computer, stop it first; the backup command will not stop it for you. Keep login services from relaunching Nadi while you work. Before stopping Nadi, record the **Data** path and port shown by the launcher or set in its service configuration. Use the same path for backup and restore, including its original spelling for Snap. Keep the port for updates and restarts.

```sh
node bin/nadi.js backup --data "<data-folder>" --to "<backup-parent>"
node bin/nadi.js restore "<backup-directory>" --data "<data-folder>"
```

`backup` makes a new, private generation (by default under `~/nadi-backups`) with a file inventory, hashes, a SQLite check on a copy, and a list of omissions. **Keep the backup private:** it contains secrets and browser sign-ins. `restore` verifies the backup before changing data, refuses newer Durable schemas, and prints where it kept the old data. If interrupted, rerun the same restore command with the same backup and data path. Don't start Nadi or delete the restore marker in between.

### Updating

From the Git checkout you run, use:

```sh
node bin/nadi.js update --data "<data-folder>" --port 8787
```

Use the original data folder and replace `8787` with the installation's local port if different. The updater checks that checkout's remote for your channel, backs up the data folder if it exists, installs the target with `npm ci`, and runs Doctor. If installation or Doctor fails, or you cancel with Ctrl-C during installation, Nadi tries to put back the previous commit, dependencies and local changes without using the network. A forced stop can interrupt that recovery. If rollback fails or the checkout is left half-updated, leave Nadi stopped and keep the recovery files.

- **Channels:** `stable` (the default) follows the newest `vX.Y.Z` release and `main` follows the branch. `--set-channel` saves the choice without installing; `--channel` uses another one once. To check a Git checkout while Nadi runs, add `--check`. It may fetch commits and record the result, but doesn't install the update or stop Nadi.
- **Local changes:** an update refuses edited tracked files unless you pass `--stash`. If the edits no longer fit, they stay in a Git stash whose ID is printed.
- **From the app (Settings → Server):** when Nadi runs under its launcher (`bin/nadi.js`), the owner can switch channels, check for updates, and apply a confirmed update from **Settings → Server** without losing an active Cloudflare or Tailscale Serve tunnel. The server stops cleanly for backup and installation and restarts automatically.
- **Data version:** Nadi stamps `data-version.json` in the data folder after opening it and refuses to downgrade to an older build that cannot read that version.
- **Managed service:** The Git updater stops a running service registered by `nadi service install` only when its checkout, data folder and port match. It restarts the service after installation or successful rollback and reports whether Nadi is ready. If startup fails or readiness times out after installation, the new code stays installed. Check `nadi service status` before restarting. If rollback fails, Nadi stays stopped, as does any Computer the updater stopped. The command prints what it kept. If the service manager can't say whether Nadi is running, the updater refuses to proceed. Run it from your own login session, in a terminal outside Nadi: on Linux a command started by the service is refused, and on macOS and Windows it could be ended halfway.
- **Any other Nadi:** stop it yourself first, and start it afterwards. This includes a systemd unit you wrote.
- **Computer:** on a native Linux rootful Docker engine, a running Computer is stopped during the update and started again. If its Camofox browser is still running, or that cannot be checked, the update stops before the backup and leaves the Computer running. It is shared by every Nadi of that Docker engine, so updating a test copy interrupts it too. On Docker Desktop it keeps running, since its volume is not in the backup.
- **Going back:** For ZIP, keep the old checkout. For Git, check out the previous SHA printed by the updater in a separate folder and install its dependencies.

    If the new build hasn't started, start the previous code with the original data path and port. If you already started the new build, stop it and its writers before going back. Keep the current data. If a migration ran or compatibility is uncertain, restore a verified pre-update backup the older build can read before starting it. Use the [restore command above](#backup-and-recovery) with the original `--data` path. A restore brings back the backup's data, not the changes made since then. Keep both the retained data and the backup until you've checked the restored chats.

- **ZIP installation:** With Nadi, its writers and the Computer (if used) stopped as described above, run this from the old installation. Replace `8787` if you use a different local port.

    ```sh
    node bin/nadi.js update --from "<new ZIP or extracted folder>" --data "<data-folder>" --port 8787
    ```

    The command prints `New checkout:` for the folder it prepared beside the old one. Doctor passing during staging doesn't check Nadi data-version or Durable schema compatibility. Start from the printed folder with the same data and port, then open Nadi and check that your existing chats load before retiring the old checkout.

    This command doesn't stop, start or reconfigure a service. To keep managed start at login, uninstall the old registration from the old folder and [install it from the new one](#start-at-login) with the original data path and port. Use `node bin/nadi.js service start` from the new folder if you want to start it now rather than at the next login. For a manual service, keep its data, port and environment settings and update the checkout path. To point the `nadi` command at the new checkout, run its installer.

- **Unverified limits:** updating a managed service was tested on Linux with simulated systemd and Docker. Native macOS LaunchAgent and Windows Task Scheduler round trips, Windows user-registry `PATH` updates in `install.ps1`, and running the one-line installer on real macOS or Windows hardware are unverified (covered by unit tests with fakes/stubs only). On Linux, the example `nadi.service` sets `TimeoutStopSec=20s`; stopping the service externally via `systemctl --user stop` during a slow (>20 s) Settings-triggered update or rollback can cut off the rollback before it finishes.

### What the backup covers

Use the same OS user, data path, Pi settings and environment used to launch Nadi. Keep older login registrations stopped until restore completes: older launchers do not honor the restore marker. On Linux, restore to a directory inside the mount, not the mount point itself. Back up Host bot workspaces, projects and bind-mounted workspaces with your Host files. Check the `Not included:` lines in the backup output.

- **Data:** chats, bot state, built-in memory, and managed browser profile files inside the data directory are copied. Browser sign-ins may also depend on the machine's keychain or browser version. An external personal browser or a different OS user is not supported. An external Snap profile, when detected, is copied but only missing files are filled on restore. Keep the same `--data` spelling for Snap. If backup reports no chat database, check that `--data` matches the running installation before relying on it.
- **Shared files:** agent Markdown files from Nadi's configured search roots and Samskara cards from its global/profile and discoverable project scopes are included. Restore fills missing files under matching roots and lists differing files without overwriting them. This is not a rollback of shared memory. If a root cannot be revalidated, restore prints the archived and original paths; inspect both before manually copying missing files. Agent links into approved agent roots are backed up as regular files under the linked name. Links outside those roots, other unsupported links, special files, and per-process locks are omitted. Pi model sign-in outside the data folder is not included.
- **Computer:** only a stopped, recognized Computer with its standard local home volume (`/home/nadi`) on a native Linux rootful Docker engine. Keep its container and volume available; restore archives the current volume before refilling it. With an absent engine or no volume, backup succeeds and lists the omission. Docker Desktop volume archiving, remote/rootless Docker, legacy or detached volumes, the Homebrew volume, managed `~/Nadi/computer/` and other bind-mounted workspace files (back those up with your Host files), and images are not included. On Docker Desktop, project Samskara cards under an active `/nadi` bind are still discovered when Docker is reachable.
- **Platforms:** ZIP updates use `unzip` on Linux and macOS and the system `tar.exe` on Windows. You can also extract the ZIP yourself and pass the folder. On Windows, use an ACL-capable backup destination such as NTFS. Native Windows and macOS restore and a real Computer-volume round trip are unverified.

Restore recovery covers process interruption with the retained files present. Keep the original backup and the printed pre-restore folder until you verify chats, bot memory, browser sign-ins and, where supported, the Computer. Backups aren’t encrypted.

### Updating an older installation

Existing scripts and copied units can still invoke `bin/pi-pocket.js`. New installations expose only the `nadi` command. If an installed unit used the old package command, update just its executable path; don't install a second unit or start a second copy. See [running as a systemd user service](docs/systemd.md).

Pi Durable 1.4.0 automatically migrates `pocket.sqlite` to schema version 2. Pi Durable 1.3.0 and earlier cannot open the migrated database. To return to a build that cannot open it, restore the compatible backup while stopped; it does not contain later work. For a rollback across the naming change, keep the same data path, binds and environment pins. Settle Evals containers and check completed shared-workspace imports before older code resumes; it does not recognize the new labels or import receipts.

On Windows, stop all running background tasks and verify they are stopped on the newer Nadi before rolling back. Older builds cannot adopt or stop these jobs.

If you rely on earlier implicit title, Computer or Evals defaults, [save those choices before updating](docs/systemd.md#before-updating-an-existing-installation). Extension authors: see the [extension-choice preflight](docs/extensions/writing/built-in.md#nh-1-check-extension-choices-before-the-first-upgraded-start) and name `checkpointWhen` in every `defineDoc` or `defineDocFamily` call. For drop-ins, [check declaration links after upgrading](docs/extensions/reference/types.md#after-upgrading-an-installed-package).

## Camofox (optional Host browser)

Install and enable Camofox from first-run setup or **Settings → Extensions → Camofox**. It switches eligible Host bots' browser tool and Browser panel to Camofox even when Docker is installed. Disabling the extension or removing its runtime restores the core browser without a server restart. See [`NADI_BROWSER`](#configuration) for overrides.

Nadi can install [Camofox 1.19.0](https://github.com/jo-inc/camofox-browser), [Camoufox 152.0.4-beta.30](https://github.com/daijro/camoufox/releases/tag/v152.0.4-beta.30), and [uBlock Origin 1.77.4 for Firefox](https://github.com/gorhill/uBlock/releases/tag/1.77.4) on demand. Nadi doesn't redistribute these downloads. It checks the archives against the publishers' SHA-256 digests and installs the pinned npm packages with their lockfile and no install scripts. It uses a verified [better-sqlite3 12.11.1](https://github.com/WiseLibs/better-sqlite3/releases/tag/v12.11.1) binary for the Node ABI (127, 137, 141 or 147), not a compiler. Playwright Core is pinned to 1.62.1.

| Host                | Download with npm (approx.) | Installed runtime (approx.) |
| ------------------- | --------------------------: | --------------------------: |
| Linux x64           |                      726 MB |                     1.41 GB |
| Linux arm64         |                      716 MB |                     1.38 GB |
| Windows x64         |                      556 MB |                     1.11 GB |
| macOS Intel         |                      382 MB |                      813 MB |
| macOS Apple Silicon |                      375 MB |                      795 MB |

Sizes use decimal units and exclude saved logins. Allow extra free space for staging (about 2.2 GB on Linux). Other OS, CPU and Node ABI combinations are unavailable in the installer. Keep npm installed alongside Node. Linux needs `unzip`, `tar`, glibc and Firefox's usual system libraries; macOS uses the system `ditto` and `tar`; Windows uses the system `tar.exe`. The runtime installer was tested on Linux x64 and Windows x64. Linux arm64 and macOS are unverified.

Removing the runtime does not remove any saved Camofox sign-ins or settings. If Nadi stops during removal, press Remove again to reclaim any remaining space, even if the status says **Not installed**. See [Host browser engine](docs/maintaining/architecture.md#optional-host-browser-engine).

The managed Computer image builds the same pinned runtime for its Linux CPU and Node ABI. This adds about 1.4 GB to the image and about 720 MB of cold downloads. A new recipe needs network access (unless the build layers are cached), staging space, and the usual 5 GiB storage check. The isolated image check opens a headed Camofox window on a local page with no live mounts or internet. A failed check keeps the previous Computer. Previously retained images do not need Camofox to be restored.

**Back up Computer Camofox:** Finish Desktop and bot browser work. If the Camofox worker is not running, open **Desktop → Camofox** to load the saved profile. Stop Nadi and require this confirmation in its terminal or service log **for that shutdown**: `Computer Camofox: fresh login checkpoints confirmed; worker stopped.` A clean exit is not confirmation. If the line is missing or shutdown failed or timed out, do not stop the Computer for a backup you will rely on: resolve the problem and retry. After confirmation, keep Nadi offline, stop the exact Computer, and run the backup. Verify it contains the Computer home archive before relying on it. That archive includes `.nadi-camofox/profiles` and files saved on the Computer home volume on supported native Linux. A fresh checkpoint covers cookies and local storage (and supported IndexedDB if enabled), not open tabs, history, or every login. Docker Desktop needs a separate private copy of the stopped profile and download data. Going back to a previous image does not restore data.

## Phone access

`nadi phone` needs [Tailscale](https://tailscale.com/download) 1.52 or newer on the computer running Nadi, and the Tailscale app on your phone. You don't need Tailscale to use Nadi on the computer itself.

| On the computer | Install and connect                                                                                                                                                                                                              |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux           | Follow [Tailscale's Linux instructions](https://tailscale.com/download/linux), then run `sudo tailscale up` and follow the sign-in link. A non-root user may need `sudo tailscale set --operator=$USER` once to configure Serve. |
| macOS           | [Install and open the Tailscale app](https://tailscale.com/download/mac), then sign in. Nadi can find the CLI inside the app in Applications, or a CLI installed through Homebrew.                                               |
| Windows         | [Install the Tailscale app](https://tailscale.com/download/windows) or run `winget install Tailscale.Tailscale`. Open Tailscale and sign in. Nadi can find `tailscale.exe` under Program Files.                                  |

Sign in to the same Tailscale network (your **tailnet**) on both devices. In the Tailscale admin console, enable **MagicDNS** and **HTTPS Certificates** under **DNS**. Your tailnet's access rules must allow the phone to reach the HTTPS port. Tailscale Serve does not open Nadi to the public internet; your normal Nadi sign-in still applies.

Start Nadi first, with its HTTP port reachable on `127.0.0.1`. Run `nadi phone --qr` there (or `node bin/nadi.js phone --qr` from an extracted ZIP). If you started Nadi with a custom port, pass the same `--port N`. Nadi reuses a matching private Serve address or sets up a new one on the first spare port among 443, 8443, and 9443. If all three are in use, it leaves them alone. Don't change Serve or Funnel while `nadi phone` is running. If Funnel is enabled during setup, Nadi's handler can remain publicly reachable even if the command reports an error. Check `tailscale funnel status` for public access and `tailscale serve status` for a leftover Nadi handler on the reported port.

A new address stays active after the command exits and across Nadi restarts. To remove it, run the exact `tailscale serve --https=… --set-path=/ off` command printed by `nadi phone`. First check `tailscale serve status` and confirm the port still points at Nadi so you don't remove a different service. If Nadi reuses a mapping, it doesn't change it. The printed link and QR code normally sign the phone in as the owner, once, within 15 minutes: keep them private. If the command prints only the address, it also says where to get a code ([phone sign-in steps](README.md#use-nadi-on-your-phone)).

## Other ways to connect

To choose how Nadi is reached at startup, use the launcher menu or pass `--access`:

| Mode              | Who can connect      | Notes                                                                                               |
| ----------------- | -------------------- | --------------------------------------------------------------------------------------------------- |
| `local`           | This machine         | Listens on `127.0.0.1`                                                                              |
| `lan`             | Your local network   | All addresses, plain http                                                                           |
| `cloudflare`      | Anyone with the link | Free quick tunnel with https, no account needed. The address changes each time the launcher starts. |
| `tailscale`       | Your tailnet         | Plain http on the tailnet address, encrypted by the tailnet                                         |
| `tailscale-serve` | Your tailnet         | https at the machine's tailnet name, through `tailscale serve`; needs `tailscale` 1.52 or newer     |

Cloudflare mode needs `cloudflared`; on Linux the launcher can download the official release into `bin/` inside the selected data folder. To use another tunnel (ngrok), choose `local` and point the tunnel at port 8787.

`tailscale-serve` needs [Tailscale installed and connected](#phone-access), with MagicDNS and HTTPS certificates enabled in the tailnet. The server stays on `127.0.0.1` and the launcher serves it over HTTPS on port 443 of the machine’s tailnet name. The launcher can reuse a matching mount, but never replaces another service on port 443. A server restart keeps the mount. When the launcher quits it takes down the mount it made; a matching mount it found already in place is reused and left where it is.

If the launcher is killed, it uses `serve-mount.json` to clean up its mount at the next start. If cleanup fails, the launcher reports how to free the port. It refuses to use Serve while Funnel is on at port 443. Do not combine this mode with `--host`.

## Configuration

| Option            | Default                      | Purpose                                                                                                 |
| ----------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------- |
| `--access <mode>` | last choice                  | Skip the access menu                                                                                    |
| `-y`              |                              | Reuse the last access choice                                                                            |
| `--port`          | `8787`                       | Port to listen on                                                                                       |
| `--cwd`           | current folder               | Default folder for new sessions                                                                         |
| `--data`          | `~/.nadi` on a fresh install | Database, settings, uploads, and push keys. Use a folder only for Nadi, never your home or a shared one |
| `--host`          |                              | Listen on a specific address instead of choosing access                                                 |
| `--no-owner-link` | off                          | Omit the owner sign-in link and QR code from launcher output                                            |
| `--rotate-token`  |                              | Issue a new owner link and sign out devices that used the old one                                       |

A host override replaces the address a named mode would listen on. `tailscale-serve` requires `127.0.0.1` and rejects a host override. One launcher runs per data folder: a second one says which pid holds it.

Environment variables:

- **Data folder:** both the launcher and direct server prefer `--data`, then `NADI_DIR`, `NOID_DIR` and `PI_POCKET_DIR`. An explicit selection skips the default paths. Otherwise, a fresh install uses `~/.nadi`. An existing `~/.noid` keeps its path spelling even if the two names resolve to the same folder, so recovery still finds existing work. Startup refuses to choose if the two roots differ or either existing entry is a dangling link, inaccessible, or not a directory. Check the paths and mount, or explicitly select the intended store with `--data` or `NADI_DIR`.
- `--host` and `--port` take precedence over `NADI_HOST` and `NADI_PORT` (legacy fallbacks: `PI_POCKET_HOST` and `PI_POCKET_PORT`). The launcher also reads `NADI_ACCESS` (legacy fallback: `PI_POCKET_ACCESS`), overridden by `--access`. An unrecognized access value from the environment does not select a mode; an invalid `--access` is an error.
- `NADI_COMPUTER`: the shared Computer's container, `nadi-computer` on a fresh install, with `<name>-home` as its volume. An existing `noid-computer` is recognized for lookup; this release does not start, replace or migrate it. `NADI_DOCKER` selects the Docker binary and `NADI_DOCKER_HOST` the engine.
- `NADI_GUARD=off` disables Lancet Guard. `NADI_LANCET_DIR` selects its directory.
- `NADI_BROWSER=host` selects the managed Host browser for Host bots even with Docker installed. Enabled [Camofox](#camofox-optional-host-browser) takes precedence for Host bots in automatic and `host` modes. Otherwise, automatic mode uses the Computer when Docker is installed or a remote engine is configured, and the managed Host browser when neither is available. `NADI_BROWSER=computer` keeps all bots on the Computer browser. Opening errors do not switch profiles. This setting does not move a bot's workspace.
- `NADI_BROWSER_PATH` and `NADI_BROWSER_ARGS`: the Chromium executable and extra flags. If `NADI_BROWSER` is unset, `NADI_BROWSER_MODE=chrome` (legacy `NOID_BROWSER=chrome`) still lets bots in WSL use Windows Chrome.
- `NADI_SESSION_CACHE=off`: browsers keep sessions in each tab's memory only, not on the device (IndexedDB); on by default. Falls back to `PI_POCKET_SESSION_CACHE` only if unset ([docs/maintaining/architecture.md](docs/maintaining/architecture.md)).
- `NADI_CACHE_KEEPER=off`: no warming of a model's prompt cache while a run waits on a tool call; on by default for models whose cache lifetime Pi knows. Falls back to `PI_POCKET_CACHE_KEEPER` only if unset ([docs/design/cache-keeper.md](docs/design/cache-keeper.md)).

Existing operator settings also have specific fallbacks: `NOID_COMPUTER`, `NOID_DOCKER`, `NOID_DOCKER_HOST`, `PI_POCKET_GUARD`, `PI_POCKET_LANCET_DIR`, `PI_POCKET_BROWSER`, `PI_POCKET_BROWSER_ARGS` and `NOID_BROWSER`. The corresponding `NADI_*` settings win when both are supplied.
