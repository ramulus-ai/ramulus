# Documentation conventions

[简体中文](../../zh-CN/engineering/documentation.md) · [Documentation](../index.md) · [Internationalization](i18n.md)

## Bilingual parity policy

Ramulus documentation follows an explicit two-tier internationalization boundary so every human-facing guide is first-class in both English and Simplified Chinese while machine/agent instructions and legal notices stay single-source and unambiguous:

| Tier | Scope | File convention |
| --- | --- | --- |
| **Bilingual parity (`en` + `zh-CN`)** | Root documents (`README`, `ARCHITECTURE`, `DESIGN`), all architecture/engineering documents under `docs/en/` and `docs/zh-CN/`, all public documentation-site user guides under `docs/site/en/` and `docs/site/zh-CN/`, and all human-facing app, package, and support directory READMEs (`apps/*/README*.md`, `packages/*/README*.md`, `builtins/README*.md`, `builtins/native/ramulus-computer-mcp/README*.md`, `fixtures/README*.md`, `native/computer/README*.md`, `scripts/README*.md`). | `docs/en/<path>.md` ↔ `docs/zh-CN/<path>.md`; `docs/site/en/<path>.md` ↔ `docs/site/zh-CN/<path>.md`; root and directory READMEs use `NAME.md` ↔ `NAME.zh-CN.md`. |
| **Single-source English** | Agent & contributor harness instructions (`AGENTS.md`, `CLAUDE.md`, `.agents/skills/**`), LLM prompt bodies and topic docs under `builtins/{skills,profiles,suites,topics}/**`, legal notices (`THIRD_PARTY_NOTICES.md`, `LICENSE`), and internal low-level Rust crate implementation notes under `native/computer/{crates,helpers}/**`. | Single `.md` file in English. User-facing metadata for built-in Profiles and Suites (descriptions, use-cases, starter buttons/prompts) is localized via `@ramulus/i18n` rather than duplicating Markdown files on disk. |

## Writing and linking rules

- **One prose language per file.** Keep English files free of stray Chinese prose and Chinese files free of untranslated English sentences. Code identifiers, CLI commands, file paths, product proper nouns (`Ramulus`, `Host`, `Workspace`, `Agent`, `Spec`, `MCP`, `ACP`, `Skill`, `Profile`, `Suite`), and literal UI quotes stay as they are.
- **Bidirectional first-line cross-links.** Every bilingual file links to its sibling language on the first body line right below the `#` title (e.g., `[简体中文](README.zh-CN.md)` or `[English](README.md)`).
- **Same-locale internal links.** English documents link to English docs (`README.md`, `DESIGN.md`, `ARCHITECTURE.md`, `docs/en/...`); Chinese documents link to Chinese docs (`README.zh-CN.md`, `DESIGN.zh-CN.md`, `ARCHITECTURE.zh-CN.md`, `docs/zh-CN/...`). Links to single-source files (`AGENTS.md`, source `.ts`/`.tsx`/`.css` files) point directly to those paths.
- **Structural parity.** Paired English and Chinese documents keep matching section structure, tables, code contracts, and factual numbers. When updating code that changes a boundary, contract, schema version, or catalog count, update both language versions in the same change.
- **Single source of truth.** Each rule has one owning document; other documents link to it instead of restating it.
- **Open questions.** Mark undecided items in an `## Open questions` section in English and `## 待定问题` in Simplified Chinese.
- **No machine-specific state.** Never put machine-specific paths, private hostnames, or credentials in tracked documents.

## Automated parity checks

Documentation parity, bidirectional cross-links, same-locale links, relative file/anchor integrity, and absence of stray CJK prose in English docs are verified automatically by `packages/i18n/src/docs-i18n.test.ts`.
