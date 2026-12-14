# Repository Layout and Git Worktrees

Read when organizing a code repository or managing git worktrees for isolated work.

## Repository layout

- **Navigable root:** keep only top-level entry files (`README.md`, `AGENTS.md`, config/manifests) and clear folders (`src/`, `test/`, `docs/`, `scripts/`). Keep scratch/caches git-ignored.
- **Cohesive components:** group files by owned capability (`src/<component>/`). When a folder grows past ~15–20 files or relies on repeated filename prefixes to stay readable, split by responsibility.
- **Follow existing conventions:** match the repository's established test and source layout rather than imposing a new one without a clear reason.
- **Deliberate restructures:** delete obsolete code first, move surviving files with `git mv` in a dedicated commit, update all imports/globs/docs, and run full checks before mixing in behavior changes.

## Git worktrees

Use a worktree when parallel or isolated edits justify it—not as permanent storage.

1. **Before creating:** confirm the target branch and path do not collide with an active checkout (`git worktree list --porcelain`).
2. **Create cleanly:** `git worktree add -b <branch> <path> <base>`, then verify branch and `HEAD`.
3. **Retire after merge:** once the branch is merged into its target, verify no active writer is using it and inspect `git status --short --ignored` for unique untracked data. Remove only regenerable scratch, then run ordinary non-forced `git worktree remove <path>` and `git branch -d <branch>`.
4. **Preserve foreign work:** never force-remove a worktree with unintegrated changes or touch another task's tree.
