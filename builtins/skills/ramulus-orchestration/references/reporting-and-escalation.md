# Reporting, Q&A & Approval Escalation

- **Worker reporting**: call `ramulus agent report --status <done|partial|blocked|failed> --summary "<concise result>"` (with optional `--finding-json` / `--artifact`) before ending your turn.
- **Cross-Agent Q&A**: use `ramulus agent ask --to <targetAgentId> --question "..." --json` and `ramulus agent reply <questionId> --reply "..." --json`.
- **Native permission boundary**: if a child Agent pauses with `attention: "approval"` or `"question"`, `ramulus agent wait --until attention` returns immediately. **Never attempt to auto-approve a child's native permission request** (Host returns `403 permission_answer_human_only`); surface the blocked child and prompt to the human user clearly.
- On `wait` timeout (exit code `5`), background workers are still running — inspect `graph tree` or wait again rather than respawning duplicates.
