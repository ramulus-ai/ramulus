# @ramulus/documents

[简体中文](README.zh-CN.md)

Pure document parsing, structure extraction, link/code-anchor resolution, inline comment anchoring, and unified diff helpers shared by `@ramulus/spec` and Host indexing.

- Entry: `src/index.ts`
- Modules:
  - `src/frontmatter.ts`: tolerant YAML frontmatter parsing and lossless targeted updates
  - `src/markdown.ts`: heading TOC, interactive task list with stable keys & single-line toggle, Mermaid validation, CJK/Latin word counts, heading chunking
  - `src/links.ts`: Markdown links, `[[wikilinks]]`, workspace source `CodeAnchor` extraction & broken-link resolution
  - `src/anchors.ts`: exact + fuzzy context inline comment reattachment with explicit `orphaned` detection
  - `src/diff.ts`: pure unified diff generation
- Workspace dependencies: `@ramulus/core`

[Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md) · [Spec](../../docs/en/architecture/spec.md)
