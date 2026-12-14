---
label: Trim verbose Samskara cards
description: Condense Samskara cards above the per-card token limit without losing facts or rules.
surface: memory
bot: main
argument-hint: "[cardLimit] [budget]"
---

Inspect my Samskara memory stores starting with `samsk health` and `samsk context --index` across `global` and `profile` scopes, followed by targeted `samsk get <id>` / `samsk search <topic>` lookups (note that `search` results are capped, so do not claim exhaustive coverage from a single search).

1. Identify active cards whose full rule is above **${cardLimit:-80} tokens** (within the configured **${budget:-8000}-token** injection budget), or that are missing a short `<=80`-character index title.
2. For each verbose card, propose a tighter 1-line rule that keeps 100% of the actionable facts, paths, and constraints while cutting filler wording, plus a clean `<=80`-character `title` for the index when helpful.
3. Show a compact before/after table with estimated token savings, and wait for my approval before running `samsk update` (use your own `samsk_update` for your profile, and point me to **Memory settings** or the host CLI for global edits).
