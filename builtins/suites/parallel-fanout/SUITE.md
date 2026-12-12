---
name: parallel-fanout
version: "1.0.0"
description: "Divide-and-conquer parallel delivery: splits independent tracks across isolated worktrees or peer Hosts, reviews heterogeneously, and merges cleanly."
category: delivery
whenToUse: "Multi-part features, cross-module refactors, or multi-track deliverables that split cleanly into independent parallel work streams."
starters:
  - label: "Deliver multi-track feature"
    prompt: "Map the scope with researcher, split independent implementation tracks into isolated sibling worktrees for builder, run independent review, check merge conflicts, and summarize."
  - label: "Parallel cross-module refactor"
    prompt: "Partition affected modules into disjoint file sets with researcher, execute parallel builder refactors in sibling worktrees, and have reviewer sign off before merging."
  - label: "Spec-to-ship parallel build"
    prompt: "Ground the plan and task boundaries with researcher, split approved tasks into parallel builder worktrees, and verify every track with reviewer."
entryProfile: coordinator
mode: worktree-fanout
requiresProfiles: [coordinator, researcher, builder, reviewer]
---

# Parallel Fan-Out Suite (`worktree-fanout`)

Divide a complex goal into disjoint, parallel tracks, execute them concurrently without colliding, and converge through independent verification.

## Workflow
1. **Scope & partition (`coordinator` + `researcher`):** Map files, contracts, or source material read-only and define disjoint track boundaries (explicit file allowlists for code, distinct deliverables for docs).
2. **Parallel execution (`builder`):** Dispatch independent tracks concurrently—using isolated sibling Git worktrees whenever multiple tracks write inside a Git repository (or authorized peer Hosts via `cross-host` scope).
3. **Independent verification (`reviewer`):** Review diffs, tests, or deliverables heterogeneously without modifying them, confirming correctness and merge readiness.
4. **Conflict-checked convergence (`coordinator`):** Preview conflicts (`ramulus worktree check-conflicts`) before merging worktrees or assembling final outputs, and report observed results.
