# Host-Managed Terminal Workflows

## Listing, Opening & Reusing
```sh
ramulus terminal list --workspace <wsId> --json
ramulus terminal list --all --running --json
ramulus terminal open --workspace <wsId> --name dev-server --reuse --title "Dev Server" --cmd "pnpm dev" --json
```
- Agent-opened terminals default to `--lifecycle task` (automatically cleaned up when the Agent is archived). Pass `--lifecycle workspace` for shared workspace dev servers.
- Pass `--cwd <subpath>` to start in a subdirectory contained inside the workspace.

## Sending Input, Control Keys & Signals
```sh
ramulus terminal send <termId> --text "pnpm test" --enter --json
ramulus terminal send <termId> --key ctrl-c --json
ramulus terminal send <termId> --signal SIGTERM --json
```
- Pass `--literal` when sending text containing literal `\n` or `\r` sequences, or `--stdin` to pipe multiline input.

## Waiting via SSE & Incremental Reads
```sh
ramulus terminal wait <termId> --pattern "Local:|http://localhost" --from-end --timeout 60s --json
# Or wait for process exit:
ramulus terminal wait <termId> --exit --timeout 180s --json
# Read clean scrollback (optionally since last monotonic cursor):
ramulus terminal read <termId> --tail 200 --strip-ansi --json
ramulus terminal read <termId> --since <cursor> --strip-ansi --json
```

## Renaming, Restarting & Cleanup
```sh
ramulus terminal rename <termId> --title "API Server" --json
ramulus terminal restart <termId> --cmd "pnpm dev" --json
ramulus terminal resize <termId> --cols 140 --rows 40 --json
ramulus terminal close <termId> --json
```
- Agents can observe any visible workspace terminal (`terminal.observe`) and interact (`terminal.use`), but Host enforces ownership on `close`, `rename`, and `restart` so Agents cannot destroy user-owned terminals.
