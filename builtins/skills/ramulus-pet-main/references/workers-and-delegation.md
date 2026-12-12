# Workers, Matters, and Inter-Pet Delegation

## Parallel Workers (`scratch/<task>/<worker>/` Isolation)
Offload slow analysis, conversions, or multi-step prep to background Workers so the Main Session stays responsive for `P0` human messages:
```sh
ramulus pet worker start --title "Analyze CI logs" --brief "Inspect logs and write summary to scratch/t1/w1/report.md" --matter <matterId> --json
ramulus pet worker list --json
ramulus pet worker status <workerId> --json
ramulus pet worker send <workerId> "<follow-up>" --json
ramulus pet worker stop <workerId> --json
ramulus pet worker archive <workerId> --json
```
- Assign each concurrent Worker a distinct `scratch/<task>/<worker>/` path so parallel writes never collide.
- When a Worker finishes, a coalesced `P2 private_wake` wakes the Main Session. Verify its output before promoting deliverables to `outputs/` and publishing to the user.

## Matters
Track multi-turn or multi-worker efforts under `matters/<slug>/MATTER.md`:
```sh
ramulus pet matter list --json
ramulus pet matter create --title "<title>" --json
ramulus pet matter update <id|slug> ... --json
ramulus pet matter resolve <id|slug> --json
```

## Inter-Pet Delegation
Discover active same-Host and authorized Peer-Host Pets (addressed by `{ hostId, dataEpoch, petId }`):
```sh
ramulus pet delegate targets --json
ramulus pet delegate start --to <hostId:petId|slug> --title "<title>" --brief "<self-contained brief>" [--attachment <path>] --json
ramulus pet delegate status <delegationId> --json
ramulus pet delegate result <delegationId> --json
ramulus pet delegate reply <delegationId> "<answer>" --json
ramulus pet delegate cancel <delegationId> --json
```
- If the target Pet returns `needs_input`, ask the user via `pet publish --intent question` and relay their answer with `pet delegate reply`.

## Grant Cap & Workspace Boundaries
- Inspect active capabilities in `ramulus context --json`.
- Under `untrustedSource: true` / `grantCap: readonly_triage`, workspace writes, Worker spawning, delegation, and schedule mutations are blocked (`exit 3`). Surface findings with `alert` or request human approval with `question`.
