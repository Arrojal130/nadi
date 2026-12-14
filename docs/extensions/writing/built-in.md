# Making it built in

A built-in module is a part of Nadi itself, for each person who uses this copy. Make a module built in only when it changes Nadi itself ([Core or extension](../policies/core-or-extension.md)).

## Write it as a drop-in first

The running server loads a new file in `src/server/extensions/` a moment after you first save it. It is on, for everyone. There is no way to try it there first. So:

1. Write the module as a drop-in.
2. Check it on a copy of Nadi ([self-editing.md](../../maintaining/self-editing.md#check-it-on-a-copy)).
3. Move it into `src/server/extensions/` when it works.

## Register it

In `src/server/extension-runtime/reload.ts`:

1. Give the module its place in `ORDER`, and its title in `TITLES`.
2. If it must start off, add it to `OFF_BY_DEFAULT`.
3. Add the names of its tools to `BUILT_IN_TOOLS`, so that no drop-in takes them, and approvals trust no read-only hint a drop-in's wrap puts on them. No test checks this list: keep it in step by hand.

Name the extension `pocket-…`.

`reload.ts` is not an extension, so these changes take effect at the next restart.

## NH-1: check extension choices before the first upgraded start

Only the supervisor should run this in the separately authorized stop window. Keep Nadi stopped, take the cold data backup, and leave the old code and the saved config together as the rollback pair. Do not land the rename on a running checkout.

From the NH-1 checkout, using the supported Node version, run:

```sh
node scripts/agent-files/preflight-extension-rename.ts /explicit/stopped/data/config.json
```

Exit `0` with no output means there are no flagged names in this **pre-upgrade** file. Exit `1` prints only the target filenames, one per line. Each may be a conflicting choice or a prior drop-in choice, even when the drop-in no longer exists. Exit `2` gives a sanitized error; do not proceed. Do not run this as a health check after upgrading: a legitimate new filename on a subsequent start will also be flagged. No legacy names is **not** evidence that the file has already been migrated.

For every printed name, have the owner decide whether the **built-in** should be on or off. If approved to reconcile the stopped config, remove that exact `nadi-<stem>.ts` and its `noid-<stem>.ts` predecessor from **both** choice lists. For **allow**, add just `noid-<stem>.ts` to `enabledExtensions`; for **deny**, add it just to `disabledExtensions`. Create a missing list only if adding to it. Do not print the JSON or change any other field. A drop-in with either reserved filename will not load under that name; do not transfer its choice to another file or delete the file without separate owner approval.

Rerun the same preflight on the stopped config; require an empty result and exit `0`. Land via the approved project path, start with the owner's approval, then check `/api/me` and Settings → Extensions against the agreed on/off choices (including MCP if flagged). Startup migrates the old keys in one save and refuses unresolved overlapping choices. If rollback is needed, stop the upgraded instance and restore the old code **and** the corresponding stopped data; old code does not read the new choice keys.

## Samskara memory (`nadi-samskara.ts`)

No separate Samskara install is needed. The extension uses `samsk` on the server's `PATH` when present, otherwise it runs the installed [`samskara`](https://github.com/Heeervas/samskara) package CLI with Nadi's Node.js. On Windows, Nadi also uses the installed package CLI when it finds a `.cmd` or `.bat` shim but the arguments contain quotes, `%`, or other shell syntax. Both use the same memory directories.

`nadi-samskara.ts` is off by default in Settings → Extensions and belongs to the `"memory"` exclusive group with native `memory.ts` (turning one on stages and validates it first, then disables the other atomically). When enabled, it probes `samsk context --help` once per binary path/mtime and injects a compact titles index (`--index`, falling back to full-text arguments if an older external binary lacks `--index`) frozen within a configurable `256–16,000`-token budget in Settings → Memory (default `8,000`; legacy saved `2,000` defaults migrate up to `8,000` while custom budgets stay unchanged) as a leading text block of the first message on eligible turns without writing cards to `pi.system` or history. Private owner bot turns (a bot's original session, fresh bot session, Om's original session, owner-rooted delegations, and matched owner B1 routine wakes) load global, profile, and eligible read-only project scopes (for Host bots and for Computer bots strictly inside verified local-engine active Docker mounts, excluding Nadi's canonical checkout and symlink escapes; `samsk` verifies confinement and opens card files with `O_NOFOLLOW`, with the residual Node path-rename race accepted as a documented limit on a single-owner host). Shared or invited bot conversations use the restricted `--only-shareable-profile` tier, which fetches fresh each turn, never opens global or project files on disk, validates exact restricted scopes and card summaries, and renders only profile cards explicitly marked `shareable` (using Samskara's shareable-safe index titles or omitting injection completely if the installed CLI lacks `--only-shareable-profile`). Subagents, forks, linked sessions, and unrelated scheduled messages receive nothing. `nadi-samskara.ts` also contributes the `"samskara"` tool group (`samsk_context` with optional `mode: "index" | "full"`, `samsk_search`, `samsk_get` accepting `id` or `ids` up to 50 including short IDs and `<id>@<section>` handles, `samsk_health`, `samsk_add`, and `samsk_update` with optional `<=80`-char `title` plus `--author` and `--create-profile`), which stays private-only (denied in shared/invited chats) with bot writes restricted to the bot's own profile in direct private owner turns (bot rule edits and reactivations clear `shareable` until the owner toggles it again). Byte stability holds on private turns while the conversation's binding, privacy tier, token budget, and in-memory snapshot (up to 256 conversations) stay retained; eviction, privacy-tier or budget changes, card mutations, reload, or restart takes a fresh snapshot. The owner can inspect snapshots and search, add, edit (including optional `<=80`-char titles, with automatic fallback titles on `>80`-char rules), pin, share, or archive cards in Settings → Memory and the conversation `⋯ → Memory` sheet (inspecting never seeds injection). Switching the extension off stops future requests without recalling requests already sent.

**Include Samskara automatically** in Edit bot defaults on. An agent file stores this setting as `nadi.memoryInjection`; a top-level key does not count. Saving it off stops automatic context on the next provider request, including in an already-open chat. In a bot's sessions menu, **Start without Samskara** applies the same restriction to just the new chat, even if the profile later enables automatic context. Both controls leave tool grants, past messages, and chat retention unchanged. Edit bot and the conversation's Memory sheet show automatic context and tool access separately. Disable the Samskara extension before rolling back to a version that predates these settings.
