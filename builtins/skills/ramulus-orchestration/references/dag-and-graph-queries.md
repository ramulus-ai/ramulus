# DAGs & Graph Queries

- Submit multi-stage dependencies or 2+ parallel sibling tasks atomically with `ramulus assignment apply --input dag.json --json`. Nodes may omit `executor`, `model`, and `effort` to inherit from the parent Agent. Host rejects cycles (`dag_cycle_detected`) before creating any Agent.
- Dependent assignments stay in `pending_deps` (consuming zero execution slots) until all upstream `dependsOn` complete; upstream `AgentReport` refs are injected automatically into downstream `ContextBundle.refs`.
- Use `gate: "human"` or `gate: "coordinator"` when a stage requires explicit approval (`ramulus assignment approve <asgnId>`).
- Inspect topology without dumping transcripts:
  - `ramulus graph tree <rootId> --json`
  - `ramulus graph dag <coordinationId> --json` (includes `criticalPathIds` and `blockingNodeIds`)
  - `ramulus graph lineage <agentId> --json`
  - `ramulus graph impact <targetId> --json`
  - `ramulus agent read <id> --tail 20 --json`
