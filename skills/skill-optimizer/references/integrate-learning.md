# Integrate Learning

Read when turning an owner correction, recurring workflow friction, or session evidence into a skill update.

## Route corrections to their true owner

Not every mistake belongs in a skill:

- **Demonstrated skill defect** (stale command, missing edge step, bad trigger): patch the implicated skill narrowly.
- **Personal preference or recurring taste** (preferred language, tone, favorite library): save in memory (e.g., Samskara), not inside a generic skill unless the skill is explicitly personal.
- **Project-specific convention** (repo commands, folder layout): put in that project's `AGENTS.md`, not a global skill.
- **One-off model slip:** do not add a new permanent rule for a single fluke.

## Reconcile before adding

1. Read the existing skill completely first—never append a new "IMPORTANT:" rule to the bottom without checking what is already there.
2. Choose **replace**, **merge**, **tighten existing wording**, **defer**, or **no action** before adding new lines.
3. Prefer 1–3 targeted edits with a clear reason and a concrete regression check.
4. Keep private transcripts, session IDs, and real credentials out of reusable skills; generalize with synthetic examples.
5. Verify the edited file parses cleanly and does not break nearby triggers. Report `no change` cleanly when the evidence does not justify an edit.

## Graduate repeated Samskara lessons to skills

Promote a `samsk` `lesson` to a skill on explicit owner request, repeated observed success during an audit, or a `samsk_get` `graduationHint` (recorded locally in `usage.jsonl` after 5 opens with a 5-day cooldown):

- **`profile` scope:** graduate only into the bot's own `.agents/skills/<skill>/SKILL.md` (or its configured `nadi.skillFolders` if a Host bot shares a folder).
- **`project` / `file` scope:** graduate only into `<project-root>/.agents/skills/<skill>/SKILL.md`.
- **`global` scope:** **never** auto-upgrade; recommend graduating to a shared skill (`~/.agents/skills/`) and wait for the owner's approval.

Before compacting the original `samsk` card to a 1-line pointer (`Promoted to skill <name> (<path>)`), confirm that every bot/scope that read that card can actually load the new skill; otherwise keep the rule in `samsk`. If the owner declines or defers, record that once and do not re-suggest unless usage or requirements change.
