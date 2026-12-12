---
id: recovery
order: 6
title: "Receipts, Idempotency & Uncertain Outcomes"
summary: "Handling exit code 6, checking original receipts, and safe reconciliation."
relatedFamilies: ["receipt", "run", "worktree"]
relatedSkills: ["ramulus-core"]
---

# Evidence & Recovery

- Every mutating command supports `--command-id <id>` bound to `(authorityId, payloadDigest)`.
- On exit code 6 (`outcome_unknown`), do NOT blindly resend with a new command ID. Run `ramulus receipt get <command-id> --json` under the original Host and actor first.
- Admission receipts prove acceptance, not task completion; stop receipts do not prove immediate process exit.
