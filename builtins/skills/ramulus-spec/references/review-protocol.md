# Inline Review & Planning Boundary Protocol

1. Fetch open comments: `ramulus spec comments <change-or-path> --open --json`.
2. Read only the relevant source files to verify facts—never modify code outside the allowed Spec prefix.
3. Apply clear, concise edits to the Spec file(s) using `ramulus spec save` or scoped file edits.
4. For every addressed comment thread, post a concise resolution note via `ramulus spec comment reply <thread-id> --body "<summary of change>"`.
5. Never mark a change `approved` or `archived`—those transitions are strictly human-only.
