---
name: ramulus-library
version: "1.0.0"
description: "Inspect, validate, export, and import self-contained Skills, Profiles, Suites, and Workspace Library entries."
domain: library
---

# Ramulus Library, Skills, Profiles & Suites

Use this Skill to inspect Workspace Library resources or author, validate, export, and import portable self-contained packages.

## Key Concepts
- **Skill**: Single capability/workflow package (`SKILL.md` + `references/*.md`).
- **Profile**: Single Agent **role** package (`PROFILE.md` + `references/` + bundled `skills/` + optional `mcp.json`).
- **Suite**: Working-mode / **orchestration pattern** package (`SUITE.md` + `orchestration.yaml` + bundled `profiles/` + shared `skills/` + read-only `templates/`).

## Zero-Mutation Guarantee
Ramulus never auto-edits user repo files (`AGENTS.md`, `CLAUDE.md`, `.claude/`, `.codex/`, `.mcp.json`) or global homes (`~/.claude`, `~/.codex`, etc.). Authoring or importing packages writes only to the Host Library store (or explicitly requested export directories).

## References
| Task | Read |
| --- | --- |
| Package formats, validation rules, and export/import | [Package packaging guide](references/packaging-guide.md) |
| Workspace Library entries and explicit Agent files editing | [Library management](references/library-management.md) |
