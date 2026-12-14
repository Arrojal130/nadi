# Migrate agent files and older Nadi settings

<a id="migrate-agent-files-and-older-noid-settings"></a>

This optional, offline migration is for one existing Markdown agent file on the Host. Nadi does not migrate old saved policies at startup or on ordinary saves. Ordinary file-backed saves write Nadi's own settings under `nadi:` ([rules](../product/tool-picker.md#noids-keys-and-the-shared-keys)). Legacy top-level settings still work, and a matching key in `nadi:` takes precedence on reads. The layout migration below moves only Nadi-specific top-level fields; it never moves the shared keys `tools`, `excludeTools`, `mcp`, `skills`, `model` or `thinking`. Leave a file unchanged if you cannot verify compatibility for every intended reader and editor.

1. With Node 26 from the Nadi checkout, choose an absolute, canonical `agent` path, and create a new `scratch` directory with `mktemp -d` outside all agent discovery roots. Keep it private (owner, mode `0700`). Use one directory per file. Do not work on the file in another editor during migration.
2. Preview with the checks this definition actually needs, for example:

    ```sh
    node scripts/agent-files/migrate-agent-file.ts preview "$agent" "$scratch" pi:read pi:edit
    ```

    Name every required reader and editor as `<consumer>:read` or `<consumer>:edit`. Use `nadi-only` only when Nadi is the only consumer. The command does not change the agent file. It reports the moved field names and writes `candidate.txt` and `preview.json` to scratch. `no-change` means there are no Nadi-specific top-level fields to migrate. An equal old/new value can be consolidated; conflicting copies or a YAML shape that cannot be safely kept on one line are refused rather than rewritten.

3. Compare the old and proposed **effective profiles** using disposable Markdown copies named and placed for each consumer. Check identity and instructions, placement, model and thinking, tools (including exclusions), skills, delegation and MCP wherever that consumer handles them. For every required editor, also re-save a copy of the candidate and recheck its policy and Nadi's full profile. Test examples with the same shared field spellings, not just the `nadi:` map. Some Pi subagents versions rewrite valid shared YAML incompatibly; a strict reader can reject an unknown `nadi:` field. Do not migrate if a required check fails or was not run.
4. Only after checking, create `readback.json` in scratch. Copy the exact `path`, `before` and `after` fields from `preview.json` and add `"passed": ["pi:read", "pi:edit"]` with the checks you actually passed (`[]` with `nadi-only`). This is the owner's compatibility readback, not an automated claim about other harnesses. Then run:

    ```sh
    node scripts/agent-files/migrate-agent-file.ts apply "$agent" "$scratch"
    ```

    Apply refuses stale readback or changed bytes. It revalidates Nadi's effective profile, saves and verifies an exact private `before.bin`, then compares and atomically replaces the source. Keep the whole scratch directory private; it contains agent instructions, revisions and the original mode. Do not add it to Git or share it with logs. A simultaneous external write immediately after Nadi's last comparison is not guarded. Normal Nadi admission and settings are unchanged; fresh sessions and an idle `/reload` read the file normally.

    Apply and restore require Linux `getfattr`. They refuse access ACLs, other system attributes, and special mode bits, and check that the replacement preserves the UID, GID, ordinary mode, and readable security attributes. If the source has an SELinux label, an isolated `/usr/bin/python3` child uses `libselinux.so.1` to create the private stage with that exact label before writing any content. No source or parent relabel is needed. If the helper or metadata check fails, leave the file alone. This command does not migrate ACLs.

## Move a bot's old saved policy into its file

Do one bot at a time. The main bot, bots without a writable binding, and files that fail a reader/editor check keep their settings in Nadi. Do not create a replacement file. **Do not change the bot's settings or edit its file while migrating it.** Keep the stopped-data backup described in the project README before applying. This procedure does not migrate frozen policies or the original session's model pick.

1. Using an authenticated unscoped owner session, read `GET /api/bots/:id/tools` and save just `profileDefaults.migration` as `override.json` (mode `0600`) in the private scratch directory described above. Do not log the response or put credentials into shell history. If that field is absent, there is no eligible saved policy to move. Stop Nadi for the backup and file apply; don't edit the underlying database.
2. Use the exported `path` as `agent` and run a dry run:

    ```sh
    node scripts/agent-files/migrate-agent-file.ts preview "$agent" "$scratch" --override "$scratch/override.json"
    ```

    The candidate is built from the original bytes and changes **only the `noid:` entry**: the nine policy fields are written there, an exported absence as `null`, with no layout step and nothing through a linked key (a linked key is refused; migrate that bot by hand). Preview and apply both refuse a candidate unless the bytes outside `noid:` are identical, the settings it does not migrate (`delegates`, placement, model and thinking) parse the same, and the nine policy fields equal the export. So Pi reads exactly what it read before. The preview binds the entry to the exported file revision and saves `candidate.txt` and `preview.json`. Compare `effectiveBefore` (Nadi's selected local fields, effective grants and flags, and skill settings) with `effectiveAfter` (what Nadi parses from the candidate): they must match, including exact exclusions and followed group refs. Group membership and MCP availability are evaluated by Nadi against the same environment, not snapshotted by the script. Keep these previews private.

3. Verify Pi with its actual installed reader (`pi-subagents-lite` `parseAgentFile`), and any other consumer you use, on disposable copies of the original and candidate. Check that each still accepts the profile and that its effective shared settings are unchanged; only ignored-key metadata about `noid` may differ. Verify any required editor separately, by re-saving a disposable copy of the candidate. Dry-run every bot you plan to migrate before applying any. Before the reset, compare the original session's actual policy with the one the reset will give it; stop that bot on a difference. Include extra editor checks on the preview command if any are required. Don't assume a consumer understands Nadi-specific settings or that its YAML list semantics match Nadi's. Record each result in `readback.json`, with the exact path and revisions from `preview.json`. For example:

    ```json
    {
        "path": "/absolute/path/to/agent.md",
        "before": "<before revision>",
        "after": "<after revision>",
        "readers": {
            "pi:read": {
                "passed": false,
                "reason": "Installed reader does not keep this tool list"
            }
        }
    }
    ```

    Missing or failed reader checks refuse apply before touching the file. Keep the reason privately and leave that bot in the owner store (**Profile defaults: Nadi** in the UI). Unlike layout-only migration, neither required reader can be waived.

4. Run the same `apply` as above. It rechecks the candidate, the readback and the file revision before replacing anything. Record the returned `reset` object. After starting Nadi, send that exact object to `POST /api/bots/:id/tools` with `X-Pocket: 1` as the unscoped owner. This is the existing `followFile: true` reset, now guarded by both the applied file revision and the exported policy revision. **Do not send a bare reset as a shortcut.** If the call conflicts, keep the saved policy and reconcile; do not overwrite intervening changes. An interrupted apply can be inspected with `status`; rerunning a verified apply returns the same reset object. This is deliberately two steps, not an atomic file-and-database transaction.
5. Re-read `profileDefaults`; it must now say `source: "file"` and match the preview. Open a fresh session to verify the expected tools, permissions and MCP grants. Verify that an owner-started chat that follows this bot shows the same grants; chats with an explicit `/reload` selection still use that selection.

## Recover or downgrade

**Before activating a Nadi that reads shared keys under `noid:` (NS1):** take the stopped backup of `~/.nadi` and a private exact copy (bytes and modes) of every active agent file, outside the discovery folders. Compare each file's effective settings with the old and the new reader, and resolve any `noid:` key the old reader ignored that now changes policy. An older version ignores `noid.tools`, `noid.mcp`, `noid.skills`, `noid.model` and the other shared keys, and reads `noid.X: null` differently, so compare with the exact older reader before booting it.

```sh
node scripts/agent-files/migrate-agent-file.ts status "$agent" "$scratch"
node scripts/agent-files/migrate-agent-file.ts restore "$agent" "$scratch"
```

- `before`: file still matches the preview's original (no apply, or restored).
- `after`: file matches the reviewed replacement (apply took effect even if its result was interrupted).
- `unknown`: file is unavailable or independently edited. Do not restore over it. Compare privately and reconcile manually.

`restore` checks the applied revision and mode, verifies `before.bin`, and restores the exact original bytes using the same guarded replacement. If the file is already at the original revision it is a no-op. It does not translate an originally mixed layout into a legacy-only one. Run `restore` only before sending the Nadi reset; after the reset, restoring only the file can widen access, so use the verified stopped backup for an exact rollback and account for intervening work.

**Before starting an older version**, compare the restored profile on a disposable copy using that exact older reader. For example, if the original had top-level `preloadSkills` and `noid: {system: {mail: false}}`, an exact restore still leaves the mail restriction nested; a reader that ignores `noid:` may allow mail. If any effective restriction or other setting disappears or changes, reconcile the layout with the owner and verify the older reader again, or do not downgrade.

### Before reverting S2

Older code allows every skill for fresh or named sessions saved in deny mode and for agent files that specify only `noid.excludeSkills`. Derived sessions saved with a `{exclude}` skill list fail closed: the old reader throws a `TypeError` instead of making skills available.

Before reverting, switch deny-mode bots to explicit allow lists and archive existing fresh or named sessions frozen in deny mode. If you need to keep deny mode or those sessions active, keep S2.

Retain recovery copies until you no longer need downgrade. This is process-interruption recovery, not a backup against disk failure or loss of the scratch directory.
