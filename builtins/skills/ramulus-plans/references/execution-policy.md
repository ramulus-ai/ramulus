# Plan Execution Policy Boundary

Ramulus separates **creating/triggering work** from **elevating host permissions**:

- Agents with `schedule.manage` may create, pause, resume, or update plan metadata and prompts within their authorized Workspace.
- Agents with `schedule.trigger` may trigger an existing plan manually.
- `schedule.setExecution` (changing whether a plan executes autonomously with elevated permissions) is **human-operator only**. Calling it with a `Ramulus-Agent` token always fails with exit code `3` (`forbidden`).
- If a workflow requires a new elevated execution policy, stop and ask the user directly in your reply or submit `ramulus agent report --status blocked --summary "..."` (or escalate to a coordinator Agent via `ramulus agent ask --to <coordinatorAgentId> --question "..."`).
