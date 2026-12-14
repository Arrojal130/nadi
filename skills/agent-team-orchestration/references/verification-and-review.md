# Verification and Review

Read before commissioning an independent review or triaging findings on medium- or high-risk work.

## 1. Fresh-context review protocol

1. **Request one review last:** after implementation, checks, and semantic docs are ready.
2. **Send raw evidence, not just a summary:** pass the original goal, acceptance criteria, exact diff/files, raw check outputs, and known gaps.
3. **Require concrete findings:** each finding needs severity (`MAJOR` or `MINOR`), `path:line`, concrete trigger and impact, realistic likelihood in normal use, and the smallest fix.
    - **MAJOR:** reachable defect in normal use, or any loss of data, private content, permissions, or recovery.
    - **MINOR:** polish, readability, or speculative edge cases (non-blocking).

## 2. Lean triage (anti-ping-pong)

Review findings are input to judgment, not automatic orders:

1. **Verify against the actual files:** drop disproved claims and unreachable hypotheticals.
2. **Avoid unnecessary friction:** prefer simple limits, caps, or documented limits over inventing extra approval prompts or complex locks unless a real security/irreversible boundary requires it.
3. **One fix round + delta check:** apply accepted fixes in one pass, rerun affected checks, and verify the diff directly against each finding.
4. **Never enter a 3rd review loop:** if major issues still remain after fixes, cut scope to the solid part, document the remaining limit clearly, and report what was cut.

## 3. Counterfactual check

Before accepting a high-risk plan, refactor, or skill rewrite, construct 2–3 concrete counterexamples (empty/corrupt state, concurrent edit, missing tool, or unseen user phrasing) and test them directly. If a counterexample breaks a core claim, fix or reject rather than hand-waving.
