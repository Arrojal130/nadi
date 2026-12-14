# Task Closeout

Read before declaring a non-trivial task complete or cleaning up temporary files.

## Closeout checklist

1. **Confirm deliverables are in durable locations:** verify every expected file is saved in its target folder (not left in `/tmp` or a temporary staging dir).
2. **Remove only your own disposable scratch:** delete quarantine/staging downloads and throwaway scripts you created for this task. Leave all pre-existing and unrelated files untouched.
3. **Check git state (for repos):** inspect `git status --short` to confirm no stray scratch files, accidental edits, or temporary artifacts remain untracked in the repository.
4. **Verify references and links:** confirm any paths, relative links, or skill references you wrote resolve to real files on disk.
5. **Report clearly:** list exact paths created or updated, scratch cleaned up, and anything intentionally left behind for the owner.
