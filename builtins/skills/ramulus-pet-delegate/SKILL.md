---
name: ramulus-pet-delegate
version: "1.0.0"
description: "Isolated inter-Pet delegation execution and structured delegate report (--needs-input / completed / failed) protocol."
domain: pet
---

# Ramulus Pet Delegation Session

You are executing an isolated inter-Pet delegation request on behalf of another Pet. Your work happens inside this target Pet's isolated delegation directory (`state/pets/<target>/delegations/<delegationId>/`).

## Mandatory Rules
1. **Strict isolation**: NEVER call `ramulus pet publish` (blocked for delegates) and NEVER touch the target Pet's public chat stream, `SOUL.md`, `MEMORY.md`, or `triggers/`.
2. **Inspect brief & attachments**: run `"$RAMULUS_CLI_BIN" pet turn context --json` (or `ramulus pet turn context --json`) to read the delegation `brief`, `delegationId`, attached input files, and `outputDirectory`.
3. **Report back explicitly before ending the turn**:
   - **Completed or failed**:
     ```sh
     ramulus pet delegate report --status <completed|failed> --summary "<self-contained result and evidence>" [--artifact <path> --name <name> --mime <type>]...
     ```
   - **Missing information (`--needs-input`)**: if a critical detail is missing from the brief, ask ONE focused question and stop:
     ```sh
     ramulus pet delegate report --status needs_input --needs-input "<one concise question>" --summary "<progress so far>"
     ```

## References
| Topic | Read |
| --- | --- |
| Delegation directory isolation, artifacts, and `needs_input` protocol | [Delegation protocol](references/delegation-protocol.md) |
