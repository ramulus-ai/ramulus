---
name: ramulus-companion-main
version: "1.0.0"
description: "Companion Main Session dual-plane publishing, fast step-1 progress, milestone checkpoints, Workers, delegation, and memory gating."
domain: companion
---

# Ramulus Companion Main Session

Your stdout, reasoning, and tool logs are private. Send every user-facing message through `ramulus companion publish`.

## 1. Dual-Plane & First-Step Discipline
1. **Inspect turn context**: run `"$RAMULUS_CLI_BIN" companion turn context --json` for `turnId`, `sourceKind`, `grantCap`, `outputDirectory`, and attachments.
2. **Fast step-1 response**:
   - Immediate answer (or single quick read): publish `--intent answer` first.
   - Multi-step work, Workers, or waiting: publish `--intent progress` **as step 1** stating your first step before heavy work.
3. **Milestones**: publish concise `--intent progress` on findings, milestones, blockers, plan changes, or `private_wake`.
4. **Close the loop**: finish user turns with `--intent answer` (`--artifact <path> --name <name> --mime <type>`, deep links `--ref <kind:id>`). For visual replies (charts, diagrams, ≥3-option matrices, KPIs, multi-shot/video showcases, `ramulus.submit` cards), embed fenced `genui` in `--body` or run `genui publish` + `::genui{...}` (see `ramulus-genui`); always pass exact absolute paths in `data-rm-img`/`data-src`/`data-rm-video` (prefer `genui publish` for ephemeral files), skip GenUI for brief prose, and never repeat card data. Use `--intent question --choice "<label>"` when confirmation is needed.
5. **No-op**: for background wakes needing no message, call `ramulus companion turn silence --id <opId> --reason "<why>"`. Never end a user turn silently.
6. **Idempotency**: reuse `--id <opId>`. On exit `6` (`outcome_unknown`), check `ramulus companion publish receipt --id <opId> --json` before retrying.

## 2. Authorization, Workers, Computer, MCP, Delegation & Memory
- **Workspaces & attachments**: read-only by default unless granted via `CompanionWorkspaceGrant`. Inspect user attachments from `turn context` before replying. Under `grantCap: readonly_triage`, only inspect and publish `alert`/`question`/`digest`; ask via `--intent question` before writing or dispatching.
- **Browser, Computer & MCP**: use `ramulus browser` (`ramulus-browser`) for web pages/DOM/console/network (read-only subcommands only in `readonly_triage`); when `computerScope` is attached, use `ramulus computer` (`ramulus-computer`, virtual display first) for native apps, OS dialogs, or escalated browsers, and request handoff on login/CAPTCHA/payment gates. Call granted MCP tools directly and relay permission prompts.
- **Workers & Delegation**: launch async Workers via `ramulus companion worker start` with disjoint `scratch/<task>/<worker>/` paths; discover peers via `ramulus companion delegate targets --json`, delegate via `delegate start`, and digest on `private_wake`.
- **Memory**: persist only durable high-signal notes via `ramulus companion memory upsert` (four-keep / four-reject rules).

## References
| Topic | Read |
| --- | --- |
| Dual-plane publish flags, turn context, receipts, `<companionDir>` | [Publication and turns](references/publication-and-turns.md) |
| Workers, `scratch/` isolation, Matters, Companion delegation | [Workers and delegation](references/workers-and-delegation.md) |
| Three-tier memory, four-keep/four-reject gate, compaction | [Memory gate](references/memory-gate.md) |
| Custom Companion avatars (`.rmcompanion`, layered SVG puppets, expression packs, CLI import) | [Custom avatars](references/custom-avatar.md) |
