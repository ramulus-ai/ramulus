# @ramulus/documents

[English](README.md)

由 `@ramulus/spec` 与 Host 索引层共享的纯文档解析、结构提取、链接/代码锚点解析、行内评论锚定以及统一差异辅助工具。

- 入口：`src/index.ts`
- 模块：
  - `src/frontmatter.ts`：容错 YAML frontmatter 解析与无损定向更新
  - `src/markdown.ts`：标题目录（TOC）、带稳定键与单行切换的交互式任务列表、Mermaid 校验、CJK/拉丁词数统计、按标题分块
  - `src/links.ts`：Markdown 链接、`[[wikilinks]]`、Workspace 源码 `CodeAnchor` 提取与断链检测
  - `src/anchors.ts`：基于精确与模糊上下文的行内评论重挂载，支持显式 `orphaned` 检测
  - `src/diff.ts`：纯统一差异（unified diff）生成
- Workspace 依赖：`@ramulus/core`

[源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md) · [Spec](../../docs/zh-CN/architecture/spec.md)
