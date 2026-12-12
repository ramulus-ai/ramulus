---
name: ramulus-plans
version: "1.0.0"
description: "Inspect, trigger, and review Ramulus Plans (recurring/one-shot schedules) and Run logs."
domain: plans
---

# Ramulus Plans & Scheduled Runs

Use this Skill to inspect recurring or one-shot Plans, trigger manual runs, inspect Run history, or propose schedule changes.

## Decision Flow
1. List active plans for your workspace: `ramulus plan list --workspace <wsId> --json`.
2. Forecast next runs for a cadence: `ramulus plan forecast --workspace <wsId> --cadence daily --hour 9 --json`.
3. Trigger an authorized run: `ramulus plan run <planId> --json` and inspect recent runs via `ramulus run list --workspace <wsId> --json`.
4. Cancel a queued or running run when needed: `ramulus run cancel <runId> --json`.
5. Never attempt to silently elevate `executionPolicy` — schedule execution authorization belongs to the human operator (`403` for `Ramulus-Agent`).

## References
| Task | Read |
| --- | --- |
| Plan lifecycle, schedule syntax, and run inspection | [Plan and run workflows](references/plan-workflows.md) |
| Boundary between Agent automation and human authorization | [Execution policy boundary](references/execution-policy.md) |
