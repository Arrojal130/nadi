---
name: skill-optimizer
description: Audit, shorten, or refine skills, integrate workflow corrections, and keep a skill stack clean and effective. Use for skill QA, deduplication, router design, or learning integration.
---

# Skill Optimizer

Keep a skill stack sharp, discoverable, and low-bloat without adding needless rules.

## Establish scope and evidence

1. **Confirm mode and ownership:** review-only vs authorized edit, exact target skill(s), and any protected constraints. Default to review-only unless edits were asked for.
2. **Separate three claim classes:**
    - **Observed outcomes:** real session transcripts, tool failures, or measured activation/usage.
    - **Inspected contract defects:** stale commands, broken links, vague triggers, overlapping responsibilities, or contradictions in the files themselves.
    - **Hypotheses:** predictions that a rewording or restructure will improve behavior.
3. **Never confuse cleaner prose with proven efficacy:** readback confirms syntax and links, not behavioral improvement. One incident is not automatically a universal rule.
4. **Keep private data out of reusable skills:** session IDs, personal secrets, private paths, and mutable project state belong in memory or project files, never in portable skills.

## Route to the smallest triggered reference

Read only the reference triggered by the task in front of you.

| Request or finding                                                                                        | Read before acting                                     | Boundary                                                                |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------- |
| "Audit this skill", stale paths/commands, unclear triggers, or overlapping skills                         | [contract-audit](references/contract-audit.md)         | Contract QA is not measured runtime effectiveness.                      |
| "Shorten this", bloated `SKILL.md`, repeated rules, or deciding `SKILL.md` vs `references/` vs `scripts/` | [context-efficiency](references/context-efficiency.md) | Preserve working constraints; do not cut safety to hit a line count.    |
| "Apply this learning", recurring workflow friction, or integrating an owner correction                    | [integrate-learning](references/integrate-learning.md) | Choose replace, merge, defer, or no-change—not add-only rule accretion. |

## Core design principles for every skill

- **Progressive disclosure:** keep `SKILL.md` focused on triggers, negative boundaries, decision routing, invariants, and core steps. Put rare checklists, examples, style palettes, and deep playbooks in `references/`; put deterministic helpers in `scripts/`; put copyable scaffolding in `templates/`.
- **Not everything deserves a standalone `SKILL.md`:** lightweight guidelines belong as a reference under an existing topic skill, not a separate top-level skill.
- **Router + hidden children:** when a topic has 3+ specialized sub-skills, group them behind one router `SKILL.md` and mark specialized child skills `disable-model-invocation: true` so they stay out of the default system prompt while remaining readable by the router and directly callable via `/skill:<name>`.
- **Preserve provenance:** keep source URLs, licenses, and audit metadata intact when editing or trimming external skills.

## Decide, verify, report

For each finding choose **keep**, **patch**, **merge**, **split into references/router**, **retire**, or **no action**. After any authorized edit, verify YAML frontmatter (`name`, `description`), relative links, referenced files/scripts, and retrieval clarity (positive, nearby-collision, and negative prompts). Report target, evidence vs hypotheses, applied or proposed changes, exact checks run, and any remaining gaps. A useful audit may end with no edits.
