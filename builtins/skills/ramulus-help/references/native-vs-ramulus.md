# Native Executor Mechanisms vs Ramulus

- **Permissions, Questions, Plans, Interrupt, Resume, Fork**: always use each external Agent's native protocol; unsupported capabilities are marked unavailable honestly.
- **Self-Contained Packages**:
  - **Skill**: single capability (`SKILL.md` + `references/`).
  - **Profile**: self-contained Agent role (`PROFILE.md` + `references/` + bundled `skills/` + `mcp.json`).
  - **Suite**: self-contained orchestration mode (`SUITE.md` + `orchestration.yaml` + bundled `profiles/` + shared `skills/`).
- **Zero-Mutation Rule**: Ramulus never rewrites user repository files or global Agent home directories automatically; all runtime staging stays inside Host-private per-Agent directories.
