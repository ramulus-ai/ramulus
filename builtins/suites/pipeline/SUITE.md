---
name: pipeline
version: "1.0.0"
description: "Staged sequential DAG: Discover & Plan -> Build or Fix -> Independent Verify with explicit handoff reports between phases."
category: delivery
whenToUse: "Sequential workflows where each phase depends on confirmed output from the previous stage: bug root-cause & fix, scoped features, or audited changes."
starters:
  - label: "Diagnose & fix a bug"
    prompt: "Have researcher isolate the root cause, hand off to builder for a failing regression test and minimal fix, then verify with reviewer."
  - label: "Explore, build & verify"
    prompt: "Map affected files with researcher, implement the scoped change via builder, and independently validate diffs and tests with reviewer."
  - label: "Plan, implement & audit"
    prompt: "Outline trade-offs and acceptance criteria with researcher, deliver the scoped change via builder, and have reviewer audit risks and edge cases."
entryProfile: coordinator
mode: pipeline-dag
requiresProfiles: [coordinator, researcher, builder, reviewer]
---

# Staged Pipeline Suite (`pipeline-dag`)

Run a disciplined multi-stage DAG where every phase hands off explicit, verified artifacts to the next stage.

## Workflow
1. **Discover & frame (`researcher`):** Trace files, history, or source material read-only to lock down root cause, scope, or plan before any edits begin.
2. **Execute (`builder`):** Act strictly on upstream findings—apply a scoped change or test-first bug fix with targeted verification.
3. **Verify (`reviewer`):** Independently validate tests, edge cases, risks, or factual accuracy without modifying the deliverable, and report pass/fail evidence.
