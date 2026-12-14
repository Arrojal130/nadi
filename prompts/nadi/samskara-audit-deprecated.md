---
label: Audit & prune stale cards
description: Find outdated, superseded, or duplicate Samskara cards and propose archiving or deleting them.
surface: memory
bot: main
---

Audit my Samskara memory stores starting with `samsk health` across `global` and `profile` scopes, followed by targeted `samsk search <topic>` / `samsk get <id>` lookups for any suspicious or overlapping areas.

1. Identify stale facts (>30 days old), duplicates or overlaps, receipt/meta issues, and rules that look superseded or no longer accurate.
2. Group your recommendations into **Archive (reversible)** vs **Delete (recoverable via CLI `samsk restore`)** with a one-line reason per card, and present a report first without mutating anything.
3. Wait for my confirmation before applying changes: apply approved updates to your own profile via `samsk_update`, and point me to **Memory settings** (or the host CLI) for global edits or deletions.
