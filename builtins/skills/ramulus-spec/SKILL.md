---
name: ramulus-spec
version: "1.0.0"
description: "Inspect, draft, revise under Planning Boundary, validate, and track Ramulus Specs and Changes."
domain: spec
---

# Ramulus Spec Workflow

Use this skill when inspecting, drafting, reviewing, revising, or implementing Ramulus Specs.

## Core Principles
1. **Lightweight & non-dogmatic:** Plain Markdown documents (`generic`), single-file `quick` changes, and multi-file `structured` changes are all first-class. Never force empty boilerplate files.
2. **Planning Boundary:** During Spec authoring and inline-review revision (`specScope.allowCodeWrite === false`), inspect code read-only and edit ONLY the scoped Spec files. Never edit production code until explicit human approval & implementation dispatch.
3. **Host-authorized CLI:** Use `ramulus spec` (which honors `RAMULUS_SPEC_SOURCE_ID` and `RAMULUS_SPEC_CHANGE_ID`) rather than bypassing Host state.

## Key Commands
- Inspect sources & changes: `ramulus spec sources --json`, `ramulus spec list --json`
- Read a Spec or section: `ramulus spec show <change-or-path> [--section <slug>] --json`
- Soft structural check: `ramulus spec validate <change-id> --json`
- Review comments: `ramulus spec comments <change-or-path> --open --json`, `ramulus spec comment reply <thread-id> --body "..."`
- Update verified tasks: `ramulus spec task check <change-id> <task-key> --done`
- Search across global & project specs: `ramulus spec search "<query>" --json`

## Deep References
- [templates.md](references/templates.md) — Optional Quick & Structured templates
- [review-protocol.md](references/review-protocol.md) — Inline comment revision & Planning Boundary checklist
- [lint-checklist.md](references/lint-checklist.md) — Soft validation & delta merge format
