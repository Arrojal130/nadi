---
name: systematic-debugging
description: "Use when a bug, failing test, regression, or flaky behavior has an unclear cause. Reproduce it, test a falsifiable explanation, and verify the smallest authorized fix."
---

# Systematic Debugging

A symptom is not a cause, and a passing run is not proof of a fix. Find the first incorrect state that explains what the user sees, then show why the change prevents it.

## Pick the investigation depth

| Situation                                       | First move                                                                           | Evidence to proceed                                                                 |
| ----------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Repeatable, local failure                       | Capture one failing case and trace the shortest path to it                           | Same setup fails for the same reason before the fix                                 |
| Regression with a known good version            | Compare a good and bad version with the same input and comparable setup              | A change explains the divergence; proximity alone is not causation                  |
| Flake, timing, or environment-specific failure  | Preserve seed, run order, concurrency, and relevant environment differences          | A controlled interleaving, paired comparison, or bounded repeated sample            |
| Data, permissions, recovery, or a live incident | Keep investigation read-only on live systems; use isolated synthetic data for checks | Confirmed boundary and a safe verification path; mitigation needs its own authority |
| Behavior is unclear, not demonstrably wrong     | Check the spec, callers, and tests; ask only about unresolved intent                 | An expected outcome and what must remain unchanged                                  |

Use this method for unexpected behavior, not to plan a known feature or review a patch. A diagnosis-only request stops at evidence and next steps. A read-only role may trace and propose checks; it does not edit or execute them. Use the project's available tools and documented checks, not assumed shell syntax, packages, or host privileges.

## 1. Capture the failure before changing anything

- Record **expected vs. actual** at a real entry point: what action, state, input, and visible result distinguish failure from success?
- Identify the candidate and the relevant runtime: revision plus local changes; OS, container image, runtime/dependency versions, locale, flags, or storage state only where they could affect the result.
- Record the smallest safe run recipe: input fixture, setup, action or exact command, error/output, exit status, and frequency. Label reports from others separately from your observations.
- Preserve the original evidence before retrying or clearing state. Redact secrets and personal data; capture only the fields needed to compare outcomes.
- Check whether setup itself failed. A missing dependency, stale build, or run against the wrong candidate is not the reported bug.

## 2. Establish a failing baseline

1. Start with the original failing journey, then remove inputs or steps one at a time. Keep a reduced case only if it fails with the same signature or invariant violation.
2. Add a matched control that should pass, such as a nearby valid input or a known-good version. Hold unrelated variables steady. Confirm the test actually reaches the relevant branch.
3. For an intermittent failure, set a run budget and record failures/attempts and conditions. Prefer a deterministic fixture with a controlled clock, seed, or event order when that preserves the mechanism.
4. If the fixture never fails, say **not reproduced under these conditions**, not **works**. Record the closest observation and the single most useful missing input. Never trade safe isolation for a more realistic live reproduction.

### When the failure does not travel

Compare the failing and working environments one relevant dimension at a time. Report the exact pair tested, not a platform-wide conclusion.

| Clue                               | Small comparison to make                                                                            |
| ---------------------------------- | --------------------------------------------------------------------------------------------------- |
| Works on host, fails in container  | Confirm both load the same build and that the expected fixture is visible and writable where needed |
| Works on one OS, fails on another  | Compare path case, line endings, encoding, or argument boundaries where the trace first diverges    |
| Fails only after other tests       | Compare in isolation and in the original order; inspect which shared state survives                 |
| Fails near a time or date boundary | Hold the clock constant, then vary timezone or boundary time separately                             |

## 3. Locate the first wrong transition

Trace the failing action across its boundaries: caller → input → state transition → downstream effect. Compare the same checkpoints in the good case. Work backward from the symptom until you can name the first observed value, ordering, or invariant that differs from the intended behavior.

- Inspect the real caller and failure branch, not just the error handler or the newest diff.
- Use targeted observations: a small local assertion, sanitized snapshot, or boundary trace. Reset between trials; disclose when instrumentation might change timing.
- Keep distinct: **trigger** (what exposes it), **mechanism** (what goes wrong), and **effect** (what the user sees).
- If history narrows the suspect change, verify the mechanism at the affected boundary. A change can expose an older defect without causing it.

## 4. Test an explanation that could lose

Write the prediction before running the probe. Pick the cheapest safe test that separates at least two plausible explanations, not one that merely makes the symptom disappear.

```text
Observation: <what failed and where it first differs>
Hypothesis: <condition> causes <wrong transition>, leading to <effect>.
Alternative: <other plausible cause>.
Probe: <one variable to change or one boundary to inspect>.
If true: <specific observable result>. If false: <result that rejects it>.
Result: <actual observation and comparable control>.
Decision: <supported, rejected, or inconclusive; next probe if needed>.
```

| Probe result                                            | Next move                                                                              |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Failure persists despite removing the predicted trigger | Reject that explanation or check whether the intervention actually removed the trigger |
| Both failing and control cases change                   | Restore the baseline and isolate the confounding variable                              |
| Probe matches both explanations                         | Inspect another boundary or use a discriminating input; do not promote a guess         |
| Prediction holds and control stays stable               | State the causal chain and test the fix on the original journey                        |
| No safe or discriminating probe remains                 | Return the strongest observation, remaining possibilities, and next evidence needed    |

**Example:** A draft vanishes after reopen. If save drops empty titles, the draft exists before save but is absent from the freshly written local fixture; changing only the title should keep it. If the file contains the draft in both cases, stop blaming save and inspect load. A refresh that happens to restore the draft tests neither explanation.

## 5. Fix the cause, then prove the regression

- Fix at the boundary that owns the broken invariant. Use the smallest behavioral change, not necessarily the fewest characters. Preserve compatibility and unrelated behavior.
- Keep diagnostic probes out of the shipped change unless a scoped diagnostic is itself requested. Do not paper over the cause with silent retries, broader catches, extra sleeps, cache wipes, or relaxed assertions.
- If repair requires new scope, access, or a harder-to-reverse change, stop before editing that boundary. Label a workaround as mitigation, with its limits; do not call it a root-cause fix.

| Check                | Sufficient evidence                                                                                  | Not sufficient                                                  |
| -------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Before / after       | Same regression check fails on the original behavior for the expected reason, then passes on the fix | The old run failed to build, or the test only ran after the fix |
| Nearby behavior      | A normal input and any directly affected failure path still honor their contracts                    | Broad unit test counts alone                                    |
| Original journey     | The user's entry point no longer shows the symptom under the relevant conditions                     | Only a mocked internal call passes                              |
| Timing / environment | A deterministic ordering check, or comparable repeated runs with counts and a stated limit           | One lucky pass or an unsupported claim about another platform   |

Run the applicable project gates on the actual candidate. If the pre-fix run cannot be done safely, say why and give the best bounded evidence; do not claim a fail-before/pass-after result. If a check fails after the fix, investigate or report it. Do not assume it is pre-existing without a comparable baseline.

### If the verification surprises you

| Result                                             | Disposition                                                                            |
| -------------------------------------------------- | -------------------------------------------------------------------------------------- |
| New test already passes on the baseline            | Refine the fixture or assertion; do not count it as a regression check                 |
| Reduced case passes but the original still fails   | Reopen the investigation; compare the setup or follow a second failure path            |
| Symptom disappears only with logging or a debugger | Keep the result inconclusive; use a less intrusive observation or controlled ordering  |
| A broader check fails on both candidates           | Record the comparable evidence and keep the failing gate visible; do not mark it green |

## Stop conditions and handoff

- **Verified fix:** baseline, tested causal explanation, scoped fix, and required checks support the same candidate.
- **Diagnosis only:** mechanism supported, but no authorized or verified repair. Give the next reversible action.
- **Inconclusive or blocked:** report the exact missing tool, input, access, or distinction. Stop when further probes repeat the same information or exceed the agreed budget.

Use the active role's evidence format. Keep the report short enough to rerun:

```text
Symptom / scope: <expected vs. observed; affected setup>
Baseline: <recipe, failing result, candidate, matched control>
Cause: <trigger → first wrong transition → effect; probe evidence or uncertainty>
Change: <smallest repair or “no change”>
Verification: <check, candidate, result; pass / fail / not run>
Remaining limit / next action: <what still matters and who can resolve it>
```
