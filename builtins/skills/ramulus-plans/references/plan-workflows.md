# Plan and Run Workflows

## Inspecting Plans
```sh
ramulus plan list --workspace <wsId> --json
ramulus plan forecast --workspace <wsId> --cadence daily --hour 2 --json
```

## Creating or Updating a Plan (when `schedule.manage` is granted)
```sh
ramulus plan create --workspace <wsId> --title "Nightly tests" \
  --cadence daily --hour 2 --executor codex --prompt "Run verification suite and report failures" --json
ramulus plan enable <planId> --disable --json
ramulus plan enable <planId> --json
```

## Triggering & Inspecting Runs
```sh
ramulus plan run <planId> --json
ramulus run list --workspace <wsId> --json
ramulus run cancel <runId> --json
```

## Multi-Host Consideration
When targeting a peered Host with `cross-host.dispatch` granted, inspect Host capacity first via `ramulus host capacity --json` so scheduled runs do not overload a saturated machine.
