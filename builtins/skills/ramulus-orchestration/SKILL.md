---
name: ramulus-orchestration
version: "1.0.0"
description: "Multi-level recursive delegation, task DAGs, reference-first context handoff, graph queries, reports, and SSE wait."
domain: orchestration
---

# Ramulus Orchestration & Graph Coordination

## Decision Flow
1. Check current identity (`actor.executor`, `actor.model`, `actor.effort`, `actor.profile`, `actor.suite`), peers and lineage via `ramulus context --json` and `ramulus graph lineage <self> --json`.
2. **Inherit execution settings by default**: omit `--executor`, `--model`, and `--effort` on `ramulus agent delegate`, `ramulus assignment apply`, and `ramulus agent handoff` unless the user or task explicitly asks to switch runtimes or models. The Host inherits execution settings, fast mode, and local auth. Live verification model rules apply only to verification.
3. Choose topology:
   - 2+ parallel or staged tasks → prefer atomic `ramulus assignment apply --input dag.json --json` so all sibling nodes launch together in one batch.
   - Single read-only research/review → same-Workspace child (`ramulus agent delegate --workspace <self-ws>`).
   - Moving current conversation off Main into an isolated branch → prefer `ramulus worktree transfer --new-worktree <feat/...> --carry-changes copy|move --json` (`ramulus-worktree` Skill).
   - Parallel code edits in isolated branches → 1-step `ramulus agent delegate --workspace <self-ws> --new-worktree <feat/...> --title "..." --objective "..." --json` (supports stacked sub-worktrees when run from an existing worktree).
   - Offloaded remote execution → explicitly peered Host (`--target-host <peerHostId>` with optional `--new-worktree <feat/...>` when authorized).
4. Pass a compact **reference-first `ContextBundle`** (objective, constraints, acceptance criteria, file/diff/report refs) — never copy full conversation logs.
5. Wait via SSE instead of polling: `ramulus agent wait <ids...> --mode any|all --until attention|settled --timeout 300s --json`. Prefer `--until attention` when supervising children under `auto` sandboxes so you immediately surface native permission prompts or cross-Agent questions (`ramulus agent questions --coordination <id> --json`) rather than waiting until timeout.
6. Inspect outcomes with `ramulus agent reports <id> --recursive --json` and `ramulus graph dag <cordId> --json`.
7. Before re-investigating prior bugs or decisions in authorized Workspaces, search past active/archived sessions with `ramulus-history` (`ramulus history search "<query>" --file <path> --json` or `ramulus agent search "<query>" --archived --messages --json`).
8. When acting as a delegated worker, always finish by submitting `ramulus agent report --status done|partial|blocked|failed --summary "..."`.
9. In user-facing summaries and reports, reference delegated Agents, Worktrees, Assignments, Coordinations, and Reports using canonical Markdown links (`[Title](ramulus://agent|workspace|coordination|assignment|report/<id>)`, see `ramulus-core` `references/identifiers-and-links.md`) so users can click straight into them.

## References
| Task | Read |
| --- | --- |
| Recursive depth, attenuation, Suite orchestration.yaml | [Recursive delegation](references/recursive-delegation.md) |
| DAG batch submission and graph tree/dag/lineage/impact | [DAG and graph queries](references/dag-and-graph-queries.md) |
| Structured reports, cross-Agent Q&A, approval escalation | [Reporting and escalation](references/reporting-and-escalation.md) |
