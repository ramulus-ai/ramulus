---
id: exit-codes
order: 7
title: "CLI Exit Codes & JSON Envelope"
summary: "Stable machine exit codes 0-6 and structured JSON output contract."
relatedFamilies: ["commands", "schema", "context"]
relatedSkills: ["ramulus-core"]
---

# CLI Exit Codes

- `0`: Success (including help and version)
- `1`: Runtime, transport, or Host 5xx error
- `2`: Invalid CLI arguments, flags, schema, or unknown command
- `3`: Authentication failure or authorization/scope denial (do not retry or switch credentials)
- `4`: Resource not found (`404`)
- `5`: State/revision conflict, rate limit/quota/fence rejection (`busy`, `workspace_busy`, `command_conflict`), or bounded wait timeout (background work continues running)
- `6`: Outcome unknown (inspect `ramulus receipt get <command-id> --json` before retrying)
