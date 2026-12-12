# Inter-Pet Delegation Protocol

## Working Directory & Isolation
Run `ramulus pet turn context --json` to read:
- `delegationId`, `fromPet`, `title`, `brief`
- `delegationDir` (`state/pets/<target>/delegations/<delegationId>/`)
- `attachments` (read-only staged copies from the originating Pet)
- `outputDirectory` (disposable turn temp directory)

Keep intermediate work inside your delegation directory or `outputDirectory`. Do not modify files in unrelated workspaces or other delegations.

## Self-Contained Reporting
The originating Pet receives your `summary` and declared `artifacts` via `P2 private_wake`:
```sh
ramulus pet delegate report \
  --status completed \
  --summary "Checklist verified: 4/4 gates passed. See attached diff summary." \
  --artifact ./checklist-report.md \
  --name checklist-report.md \
  --mime text/markdown
```
- Always include essential conclusions and evidence directly in `--summary` so the originating Pet can synthesize an answer without guessing.
- Declare every output file explicitly with `--artifact <path> --name <name> --mime <type>`.
- If blocked by missing user/caller input, use `--status needs_input --needs-input "<single clear question>"` and end the turn.
