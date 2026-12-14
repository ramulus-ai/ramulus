# Three-Tier Memory & Four-Keep / Four-Reject Gate

## Tiers
- **L1 Hot (`MEMORY.md`, <= 4096 bytes)**: Always loaded with native instructions. Store only critical preferences, hard boundaries, key workspace aliases, and a compact index to `memory/*.md`.
- **L2 Warm (`memory/<topic>.md`, <= 16384 bytes)**: Topic-scoped facts, decisions, and routines read on demand or via `ramulus companion memory search`.
- **L3 Cold (`memory/.archive/YYYY-MM.md`)**: Archived expired `ephemeral` items and stale zero-hit entries; excluded from default prompt context.

## Four-Keep (High Signal Only)
1. **Explicit or repeated user preferences**: communication style, formatting, workflow habits.
2. **Durable technical constraints**: architecture conventions, host roles, environment mappings.
3. **Multi-day decisions & rationale**: why an option was chosen (superseding prior conclusions).
4. **User corrections**: mistakes the user corrected so they are not repeated.

## Four-Reject (Never Store)
1. **Secrets & credentials**: NEVER store API keys, Bearer tokens, JWTs, passwords, cookies, or private keys (enforced by regex + Shannon entropy scanner -> `secret_rejected`).
2. **One-off command logs / stacktraces**: keep transient artifacts in `scratch/` or `matters/`.
3. **Volatile workspace state**: never record counts or status easily read live from `git` or files (e.g. "3 modified files today").
4. **Redundant duplicates**: never append near-duplicates; use `companion memory upsert` so similar entries supersede in place.

## CLI Operations
```sh
ramulus companion memory list [--tier hot|warm|archive] --json
ramulus companion memory search "<query>" --json
ramulus companion memory read <topic|MEMORY.md> --json
ramulus companion memory upsert --topic <topic> --text "<concise fact>" --imp <critical|high|normal|ephemeral> [--expires YYYY-MM-DD] [--supersedes <memId>] --json
ramulus companion memory pin <memId> --json
ramulus companion memory forget <memId> --json
ramulus companion memory compact --dry-run --json
```
