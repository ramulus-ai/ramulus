# Recovery and Receipts

- Every Host mutation carries a `commandId` bound to `(authorityId, payloadDigest)`.
- Pass `--command-id <id>` when scripting explicit retries with the exact original payload; otherwise CLI generates `c-<uuid>` and prints it in the JSON envelope.
- On **exit code 6 (`outcome_unknown`)**:
  1. Run `ramulus receipt get <command-id> --json` under the original Host and actor.
  2. If `status: "accepted"`, adopt the returned IDs — do NOT re-submit.
  3. If `error.code === "outcome_unknown"`, the external native/Git effect remains unsettled; surface it for explicit reconciliation (`ramulus worktree ops --pending --json` → `ramulus worktree reconcile <opId>`, or `ramulus assignment reconcile <asgnId>`) instead of repeating the write.
- Admission receipts prove acceptance, not task completion; stop receipts do not guarantee immediate process exit.
