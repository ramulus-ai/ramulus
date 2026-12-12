# 分层

[English](../../en/architecture/layering.md) · [文档](../index.md) · [架构](../../../ARCHITECTURE.zh-CN.md)

## 依赖方向

```text
Core
  ← Client SDK
  ← CLI / Workbench UI / Desktop / Mobile / Web

Core
  ← Host use cases
  ← Engine / Agents
```

箭头从依赖方指向被依赖方。每个 `package.json` 声明它可以导入的工作区包；导入其他任何包都属于越界。

## 职责

| 层 | 负责 | 不做的事 |
| --- | --- | --- |
| **core** | 纯规则、契约 schema、身份与归属模型 | 接触 UI、Host、SQLite 或 provider 会话 |
| **client** | 类型化传输（HTTP/SSE、直连/中继）、命令、读模型、投影、回执匹配 | 执行需授权的写入 |
| **host** | 授权、事务、资源归属、外部副作用、执行组合、持久化 | 渲染 UI |
| **engine** | 内置执行器集成 | 做授权决策 |
| **agents** | 外部 Agent 适配器、协议、原生会话集成 | 做授权决策 |
| **workbench-ui** | 展示、交互、草稿、焦点/IME、阅读器生命周期 | 绕过 Client SDK 访问 Host |
| **desktop / mobile / web / cli** | 平台组装与入口 | 向渲染进程暴露特权能力 |

## 由此推出

- 客户端（`client`、`workbench-ui`、`desktop`、`mobile`、`web`、`cli`）从不导入 Host 侧的包（`host`、`engine`、`agents` 以及仅供 Host 使用的支撑包）。
- 两侧都需要的内容——身份、schema、纯校验——放在 `core` 中。
- 持久状态只由 Host 写入。

## Host 内部

`application/` 负责命令准入、用例编排，以及用例需要的存储和文件系统接口。其中 `application/agents/` 通过共享 Agent 契约管理执行器就绪状态和原生会话生命周期。`agents/` 通过发行版适配器管理已安装的 Agent 软件。`storage/` 的 SQLite 适配器和 `workspace/` 的本机文件系统适配器实现应用接口。`server.ts` 在入口处转换 HTTP 和 SSE。`host.ts` 与 `main.ts` 组装具体实现并注册可信扩展。
