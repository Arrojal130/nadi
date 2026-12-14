# Delegation and Briefing

Read before drafting a brief for another bot or subagent.

## 1. Brief with commander's intent

A delegated bot starts without your conversation history. Give it autonomy over _how_ to solve the task and zero ambiguity over _what_ it owns:

- **Outcome and why:** the usable end result, not micro-managed step-by-step instructions.
- **Exact context and paths:** accessible file/folder paths, existing constraints, and current state. Verify the recipient can actually reach those paths.
- **Owned scope and limits:** what it may write or decide locally, what is out of bounds (no push, deploy, external sends, or editing outside scope), and which decisions must come back to you or the owner.
- **Observable acceptance:** exact checks, artifacts, or verification steps that prove completion.
- **Return format:** concise evidence, paths changed, checks run, gaps, and residual risk.

## 2. Preflight before dispatching

1. **Check recipient readiness:** verify the bot exists, is active, has the needed tools (e.g., browser, bash, read/write), and runs on the right side (Host vs Computer) for the target paths.
2. **Keep write ownership disjoint:** never send two parallel bots to edit the same files, repo branch, or skill directory.
3. **Keep nesting flat by default:** delegated workers should not spawn further delegations unless explicitly needed and bounded.
4. **End your turn after dispatching:** do not poll in a loop; wait for the returned results.

## 3. Compact brief template

```text
Outcome:      [what usable deliverable to produce and why]
Context:      [accessible paths, constraints, existing items to preserve]
Owned scope:  [what you may write/change; what is read-only or out of scope]
Acceptance:   [how we verify it works; exact checks to run]
Stop rule:    [when to stop and report back; what requires escalation]
Return:       [files changed, evidence/checks, gaps or open choices]
```

## 4. M+ discovery packet

When a read-only scout or researcher does M+ discovery (see `code-review-and-change-brief`), give it the outcome rather than a fixed mechanism and the verified evidence to reuse, and ask only for the delta: internal reuse and consumers with file and line; external sources with URL and date; adopt / adapt / build with tradeoffs; and what was searched without an analogue, with its limit. Read-only; stop at findings.
