# Workspace Library & Explicit Agent Files

## Inspecting Library Resources
```sh
ramulus library list --json
ramulus skills list --json
ramulus profile list --json
ramulus suite list --json
```

## Reviewed assignments

Use the current Host and exact workspace ID. Read `library show <entryId> --json` to get the current revision. Replace every sample ID and revision. Keep each reviewed JSON payload unchanged between preview and commit.

For **one resource and several executors**, preview a list of changes:

```sh
"$RAMULUS_CLI_BIN" library assign lib-a --workspace w-demo --if-revision 3 --dry-run --json --input '[{"executor":"codex","enabled":true},{"executor":"claude","enabled":false}]'
```

For **one executor and up to 200 resources**, preview a single atomic operation:

```sh
"$RAMULUS_CLI_BIN" schema library target-batch --json
"$RAMULUS_CLI_BIN" library target-batch --dry-run --json --input '{"entries":[{"entryId":"lib-a","revision":3},{"entryId":"lib-b","revision":1}],"workspaceId":"w-demo","executor":"codex","enabled":true}'
```

Read `effects` for each proposed change. Explicit `workspaceId: null` changes the global default. Only use it when requested. Use `enabled: false` to disable. In a workspace, `inherit: true` clears the override and can re-enable an inherited assignment. Single-target `--pin 0` tracks later updates even under a global pin. A positive pin requires an available revision. Keep an existing pin on ordinary enable. A missing executor, paused entry, or launch-only Suite requires separate attention.

For **201 to 2,000 entries in a workspace**, preview `settings plan --input - --json` with `{"assignment":{"workspaceId":"w-demo","executor":"codex","entryIds":["lib-a","lib-b"],"enabled":true}}`. Pass its reviewed `data.plan` unchanged to `settings apply-plan --input - --json`. Each segment commits separately. Recover with the original plan and its command IDs. Inspect the completed segments before replanning a conflict.

## Removal and recovery

Check `library references <entryId> --json` first. Resolve ambiguous names by kind and ID. Preview `library remove <entryId> --if-revision <n> --dry-run` or `library remove-batch --dry-run --input '{"entries":[{"entryId":"lib-a","revision":3}]}'`. Use only the reviewed IDs. Keep local file restoration with the operator.

For assignments and removal, drop `--dry-run` and send the same reviewed input with `--command-id <unique-id> --json`. On exit 6 check `receipt get <unique-id> --json`. The Host retains a bounded receipt history. When a receipt is missing, inspect state before deciding whether any work remains. On a revision conflict read again, review the change and use a new ID. Compare `library effective` with the exact session via `--compare-agent`. Confirm adoption separately from assignment and native file delivery.

## Explicit Agent Files (`AGENTS.md` / `CLAUDE.md`)
Ramulus never modifies workspace instruction files automatically. Only when explicitly requested by the user/operator:
```sh
ramulus library files list --workspace <wsId> --json
ramulus library files read --workspace <wsId> --file AGENTS.md --json
```
Hook approval and native MCP trust remain human-operator decisions; `Ramulus-Agent` cannot approve Hooks.
