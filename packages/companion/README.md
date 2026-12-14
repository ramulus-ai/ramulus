# @ramulus/companion

[简体中文](README.zh-CN.md)

Pure Companion domain catalog and helpers shared by the Host and Workbench UI.

- **Catalog (`src/catalog.ts`)**: 17 head-only little animal presets across 3 categories (`companion` / `woodland` / `water`), 6–7 multi-zone colorways per species, 14 head-native multi-slot stackable accessories (`head` / `ear` / `eyes` / `charm`), multi-zone custom coat/accent/eye shading derivation, persona presets, escalating pat reactions and Host management domain descriptors.
- **Share codes (`src/share-code.ts`)**: compact `ramulus-companion:v1:...` parametric appearance encoder/decoder.
- **Avatar packs (`src/avatar-pack.ts`)**: `.rmcompanion` manifest helpers, strict SVG sanitizer, pose fallback resolution, legacy `8×11` sprite sheet preset and Agent co-creation prompt builder.
- **Workspace files (`src/workspace-files.ts`)**: non-destructive `AGENTS.md` managed-block helpers (`<!-- RAMULUS COMPANION MANAGED BEGIN/END -->`), `SOUL.md` serialization and parsing (`# Name`, `Tone`, `Greeting`, `Rules` while preserving user-authored sections verbatim), `MATTER.md` frontmatter/body serialization, directory collision and containment checks, and instruction byte-budget accounting.
- **Triggers (`src/triggers.ts`)**: pure `triggers/<slug>.yaml` parser/serializer, plaintext secret guard, structured filter predicates, and whitelist field extraction.
- **Failure classification (`src/failure.ts`)**: pure `classifyCompanionFailure()` mapping raw executor and runtime errors into structured `CompanionFailureCode` values and parsed retry delays.
- **Memory (`src/memory.ts`)**: safe `memory/<topic>.md` path normalization, secret scanning, and title extraction.
- **Entry**: `src/index.ts`
- **Workspace dependencies**: `@ramulus/core`

[Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)
