---
name: bakeoff
version: "1.0.0"
description: "Competitive multi-option exploration: runs 2+ independent approaches in parallel isolated worktrees or drafts, benchmarks them heterogeneously, and lets a human pick the winner."
category: quality
whenToUse: "High-stakes design choices, architecture or algorithm comparisons, or competing creative/proposal drafts where seeing concrete side-by-side results beats guessing."
starters:
  - label: "Compare two technical implementations"
    prompt: "Define shared acceptance criteria, dispatch two independent builder approaches in separate sibling worktrees, benchmark both via reviewer, and recommend a winner."
  - label: "Draft & compare two proposal directions"
    prompt: "Create two distinct proposal or copy directions in parallel with writer, have reviewer score both against clear audience criteria, and ask me which to keep."
entryProfile: coordinator
mode: worktree-fanout
requiresProfiles: [coordinator, builder, writer, reviewer]
---

# Competitive Bakeoff Suite (`worktree-fanout`)

Explore genuinely distinct solutions to the same objective in parallel, evaluate them fairly against shared criteria, and keep only the human-approved winner.

## Workflow
1. **Shared benchmark & constraints (`coordinator`):** Lock the common problem statement, rubric, and verification criteria before branching.
2. **Independent contenders (`builder` / `writer`):** Dispatch 2+ parallel contenders with distinct design briefs (using separate sibling Git worktrees for code) so approaches stay independent.
3. **Objective comparison (`reviewer`):** Score every contender heterogeneously on correctness, clarity, complexity, and trade-offs with observed evidence.
4. **Human selection (`benchmark-verdict` gate):** Present the comparison matrix and wait for explicit human approval before merging or adopting the winning option and discarding the rest.
