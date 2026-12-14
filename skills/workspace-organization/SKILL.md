---
name: workspace-organization
description: Keep bot workspaces, project folders, git worktrees, and temporary files clean and predictable. Use before creating workspaces, organizing outputs, managing worktrees, or closing out a task so bots do not leave clutter behind.
---

# Workspace Organization

Keep files in predictable homes, isolate scratch from deliverables, and leave workspaces cleaner than you found them.

## 1. Respect your workspace home

- **Bot workspace is home:** treat your assigned workspace folder (such as `~/Nadi/bots/<bot>/` on Host or `/nadi/bots/<bot>/` on the Computer) as home for unassigned notes, drafts, working copies, and recoverable outputs.
- **Keep `/tmp` strictly disposable:** use `/tmp` (or a `scratch/` subfolder you delete on closeout) only for throwaway downloads, staging, or inspection. Never leave deliverables the owner expects to keep inside `/tmp`.
- **Put project work in its owning folder:** code, docs, and project notes belong in that project's repository or folder—not scattered across `$HOME`, the desktop, or unrelated folders.
- **Keep shared folders tidy:** only place clearly named handoff deliverables in shared directories (such as `~/Nadi/shared/` or `/nadi/shared/`), never unlabeled scratch dumps.
- **No roaming writes:** you may read outside your workspace when a task legitimately needs it, but only write to explicitly targeted destinations (such as an assigned project repo or `~/.agents/skills/` for skill management).

## 2. Clean before creating

Before creating a new folder, checkout, or output file:

1. Check whether an existing folder or owner already covers it.
2. Pick a clear, lowercase, hyphenated name that signals purpose.
3. Avoid creating catch-all `misc/`, `temp/`, or `utils/` directories at a project root.
4. Keep local experiments and generated build/test caches in git-ignored paths.

## 3. Route to triggered references

| Situation                                                    | Read before acting                                                 |
| ------------------------------------------------------------ | ------------------------------------------------------------------ |
| Organizing a bot's home or deciding where a bot's files go   | [Bot-home organization kit](references/bot-home.md)                |
| Structuring a code repo or creating/retiring git worktrees   | [repository-and-worktrees](references/repository-and-worktrees.md) |
| Finishing a task, cleaning scratch, or verifying final paths | [task-closeout](references/task-closeout.md)                       |

## Hard limits

- Never delete, stash, reset, or sweep another person's or another bot's uncommitted files to make a folder look clean.
- Never force-remove a worktree or branch with unmerged work unless the owner explicitly asks.
- Verify actual paths on disk after moves or cleanups; never report cleanup complete without checking.
