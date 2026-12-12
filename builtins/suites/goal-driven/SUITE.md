---
name: goal-driven
version: "1.0.0"
description: "Goal-driven convergence loop: locks explicit success criteria, drives bounded plan -> execute -> independent verify cycles until every goal criterion passes with observed evidence."
category: delivery
whenToUse: "Ambitious or multi-step goals where the exact path emerges during execution: shipping hardened features, fixing stubborn bugs, or refining UI across viewports to a clear acceptance bar."
starters:
  - label: "Drive goal to verified completion"
    prompt: "Lock explicit success criteria with researcher, implement and debug iteratively with builder, and loop on independent reviewer checks until every criterion passes with concrete evidence."
  - label: "Refine UI until visual QA passes"
    prompt: "Baseline current styles with researcher, iterate fixes and capture multi-viewport screenshots via builder, and loop with reviewer until zero blocking defects remain."
  - label: "Harden & debug to release bar"
    prompt: "Isolate edge cases with researcher, add failing regression tests and surgical fixes via builder, and verify with reviewer until every check passes."
entryProfile: coordinator
mode: hub-spoke
requiresProfiles: [coordinator, researcher, builder, reviewer]
---

# Goal-Driven Suite (`hub-spoke`)

Commit to an explicit outcome and converge through disciplined **plan -> execute -> verify -> adapt** cycles until concrete acceptance criteria are verified.

## Workflow
1. **Anchor goal & success criteria (`coordinator` + `researcher`):** Inspect existing files, tests, or reference docs read-only, define measurable pass/fail acceptance criteria, and outline the first concrete step before editing.
2. **Execute & unblock (`builder`):** Deliver scoped increments cleanly; isolate unexpected failures test-first and inspect rendered UI via `ramulus browser` / `ramulus computer` when visual changes apply.
3. **Verify independently (`reviewer`):** Audit real behavior, tests, risks, or visual evidence without modifying the deliverable, separating verified facts from remaining gaps.
4. **Converge cleanly (`coordinator` -> `goal-achieved` gate):** Loop back with targeted follow-ups while blocking gaps remain, and stop once the independent reviewer confirms every goal criterion with observed evidence.
