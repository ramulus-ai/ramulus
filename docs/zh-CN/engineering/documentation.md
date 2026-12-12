# 文档约定

[English](../../en/engineering/documentation.md) · [文档](../index.md) · [国际化架构](i18n.md)

## 双语对齐策略

Ramulus 文档采用清晰的分层国际化边界：所有面向人类读者的说明文档均提供一等英文与简体中文双语版本并保持严格同步，而面向 Agent 的规则提示词与法律声明保持单一英文权威来源，避免多份副本漂移：

| 层级 | 覆盖范围 | 文件命名约定 |
| --- | --- | --- |
| **中英双语严格对齐（`en` + `zh-CN`）** | 根目录核心文档（`README`、`ARCHITECTURE`、`DESIGN`）、`docs/en/` 与 `docs/zh-CN/` 下全部架构与工程文档、`docs/site/en/` 与 `docs/site/zh-CN/` 下全部面向用户的公开文档站文档，以及所有面向开发者的应用、包与支撑目录 README（`apps/*/README*.md`、`packages/*/README*.md`、`builtins/README*.md`、`builtins/native/ramulus-computer-mcp/README*.md`、`fixtures/README*.md`、`native/computer/README*.md`、`scripts/README*.md`）。 | `docs/en/<path>.md` ↔ `docs/zh-CN/<path>.md`；`docs/site/en/<path>.md` ↔ `docs/site/zh-CN/<path>.md`；根目录及各包 README 使用 `NAME.md` ↔ `NAME.zh-CN.md`。 |
| **单一英文权威源** | Agent 与仓库协作规则（`AGENTS.md`、`CLAUDE.md`、`.agents/skills/**`）、`builtins/{skills,profiles,suites,topics}/**` 下的 LLM 提示词正文与主题文件、法律声明（`THIRD_PARTY_NOTICES.md`、`LICENSE`），以及 `native/computer/{crates,helpers}/**` 下的底层 Rust crate 内部实现笔记。 | 仅保留单一英文 `.md` 文件。内置 Profile 与 Suite 展示在界面中的描述、适用场景与快捷起手式文案通过 `@ramulus/i18n` 词典本地化，不在磁盘上复制双份 Markdown。 |

## 编写与链接规范

- **单文件单一正文语言。** 英文文档不得混入散落中文正文，中文文档不得残留未翻译的英文整句。代码标识符、CLI 命令、文件路径、产品专有名词（`Ramulus`、`Host`、`Workspace`、`Agent`、`Spec`、`MCP`、`ACP`、`Skill`、`Profile`、`Suite`）及字面 UI 引文保持原样。
- **首行双向语言切换链接。** 每个双语文件在 `#` 一级标题后的第一行正文提供对应语言版本的直达链接（例如 `[简体中文](README.zh-CN.md)` 或 `[English](README.md)`）。
- **同语种内部链接。** 英文文档链接至英文文档（`README.md`、`DESIGN.md`、`ARCHITECTURE.md`、`docs/en/...`）；中文文档链接至中文文档（`README.zh-CN.md`、`DESIGN.zh-CN.md`、`ARCHITECTURE.zh-CN.md`、`docs/zh-CN/...`）。指向单一来源文件（`AGENTS.md`、`.ts`/`.tsx`/`.css` 源码）的链接直接指向对应路径。
- **结构与事实对齐。** 成对的中英文文档保持一致的章节结构、表格、契约说明与数量指标。当代码变更影响到包边界、契约、数据库 Schema 版本或内置目录数量时，在同一次改动中同步更新中英文双方文档。
- **单一归属原则。** 每条规则只有一个归属文档；其他文档链接到它，而不是重复叙述。
- **待定问题统一标题。** 未决定的事项在英文文档中统一使用 `## Open questions`，在中文文档中统一使用 `## 待定问题`。
- **禁止写入本机状态。** 不要在受版本控制的文档中写入特定机器的路径、私有主机名或凭据。

## 自动化一致性门禁

双语文件成对完整性、首行双向链接、同语种链接、相对路径与锚点有效性，以及英文文档零中文散落正文的检查，由 `packages/i18n/src/docs-i18n.test.ts` 自动守护。
