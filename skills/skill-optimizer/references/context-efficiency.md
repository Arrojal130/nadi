# Context Efficiency

Read before shortening a skill, consolidating overlapping skills, or deciding how to structure `SKILL.md`, `references/`, and `scripts/`.

## Measure the real read route

A small `SKILL.md` that forces reading four large reference files on every invocation saves zero context. Always measure:

1. **Always-loaded metadata:** `name` + `description` in the skill catalogue (every session pays this cost unless `disable-model-invocation: true`).
2. **Core body:** `SKILL.md` loaded on trigger.
3. **Conditional branches:** `references/*.md` loaded only when a specific decision branch applies.

## Choose the right container

| Content type                                                                  | Best container                                         | Why                                                                                    |
| ----------------------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Triggers, routing table, core workflow, hard invariants                       | `SKILL.md`                                             | Must be seen immediately on trigger.                                                   |
| Deep checklists, examples, style palettes, visual references, rare edge cases | `references/<topic>.md`                                | Loaded only on the matching branch.                                                    |
| Deterministic checks, parsers, formatters, API/CLI wrappers                   | `scripts/<name>`                                       | Executed without dumping long prose into context.                                      |
| Copyable forms or boilerplate skeletons                                       | `templates/<name>`                                     | Read or copied only when generating an artifact.                                       |
| Large specialized workflow behind a topic router                              | Child `SKILL.md` with `disable-model-invocation: true` | Keeps top-level catalogue clean while remaining callable directly via `/skill:<name>`. |

## Compaction rules

- Cut repeated restatements, motivational filler, and examples that do not change a decision.
- Never delete safety boundaries, verification steps, or provenance just to hit a shorter line count.
- Map every meaningful original requirement to **keep**, **simplify**, **move to `references/`**, or **retire (with reason)** before editing.
- Report before/after size for both `SKILL.md` and the typical triggered read route.
