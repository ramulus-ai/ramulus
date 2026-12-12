---
name: spec-driven
version: "1.0.0"
description: "Spec-driven delivery integrated with Ramulus Spec: drafts and validates Specs under a strict Planning Boundary, pauses for human approval, implements approved tasks in worktrees, and verifies against Spec criteria."
category: delivery
whenToUse: "Contract-first features, architectural changes, or auditable deliverables managed through Ramulus Spec (`ramulus spec`): align on a reviewed Spec before touching code, then execute and verify task by task."
starters:
  - label: "Author, validate & ship a new Spec"
    prompt: "Inspect existing Specs and code read-only with researcher, draft and validate a grounded Spec change, pause for my approval, then implement approved tasks with builder and check them off after independent reviewer verification."
  - label: "Revise open Spec comments & implement"
    prompt: "Address all open inline review comments on the active Spec change under Planning Boundary via researcher, confirm approval, dispatch builder tasks in isolated worktrees, and verify every acceptance criterion with reviewer."
  - label: "Execute an approved Spec change"
    prompt: "Read the approved Ramulus Spec change via `ramulus spec show`, partition its checklist tasks across builder worktrees, verify with reviewer, and mark verified tasks done via `ramulus spec task check`."
entryProfile: coordinator
mode: pipeline-dag
requiresProfiles: [coordinator, researcher, builder, reviewer]
requiresSkills: [ramulus-spec]
---

# Spec-Driven Suite (`pipeline-dag`)

Deliver changes strictly from a grounded, human-approved **Ramulus Spec** (`ramulus spec`), keeping planning cleanly separated from production edits.

## Workflow
1. **Ground & author Spec (`researcher`):** Inspect existing Spec sources and changes (`ramulus spec sources --json`, `ramulus spec list --json`, `ramulus spec show <change> --json`) alongside read-only codebase inspection. Create or update a `quick` or `structured` Spec change (`ramulus spec create` / `ramulus spec save`) with clear acceptance criteria and `#T1..#Tn` tasks.
2. **Planning Boundary & human approval (`researcher` -> `spec-approved` gate):** Run `ramulus spec validate <change-id> --json`, resolve open inline review comments (`ramulus spec comments <change> --open --json`, `ramulus spec comment reply`), and **never edit production code** or self-approve/archive (`approved` and `archived` are human-only). Wait for explicit human approval (`defaultGate: human`) before dispatching mutating implementation work.
3. **Task-anchored implementation (`builder`):** Execute approved Spec checklist tasks—using isolated sibling Git worktrees whenever multiple tasks write concurrently—keeping each assignment anchored to Spec refs.
4. **Spec-anchored verification & closeout (`reviewer` -> `spec-verified` gate):** Independently verify every Spec acceptance criterion (tests, diffs, rendered UI), mark only verified tasks done via `ramulus spec task check <change-id> <task-key> --done`, check merge conflicts (`ramulus worktree check-conflicts`), and hand the completed change back to the user for human-only archive/delta merge.
