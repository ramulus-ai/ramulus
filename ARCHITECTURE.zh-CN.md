# Ramulus 架构

[English](ARCHITECTURE.md) · [产品设计](DESIGN.zh-CN.md) · [文档](docs/zh-CN/index.md)

## 运行路径

```mermaid
flowchart LR
    D["Electron Desktop"] --> UI["Shared React Workbench"]
    M["Capacitor Mobile"] --> UI
    W["Web / H5"] --> UI
    UI --> SDK["Client SDK"]
    CLI["CLI"] --> SDK
    SDK --> H["Host"]
    H --> A["Agents · external Agent adapters"]
```

```text
Electron Desktop / Capacitor Mobile / Web · H5
  → Shared React Workbench
  → Client SDK
  → Host

CLI
  → Client SDK
  → Host
```

Host 是授权、事务、资源归属和执行组合的中心。每个客户端都通过 Client SDK 访问它；任何客户端都不以其他方式与 Host 通信。[客户端](docs/zh-CN/architecture/clients.md)

## 分层

```text
Core
  ← Client SDK
  ← CLI / Workbench UI / Desktop / Mobile / Web

Core
  ← Host use cases
  ← Agents
```

| 层 | 职责 | 不做的事 |
| --- | --- | --- |
| `core` | 纯规则、契约 schema、身份 | 接触 UI、Host、SQLite 或 provider 会话 |
| `client` | 类型化传输、投影、回执匹配 | 执行需授权的写入 |
| `host` | 授权、事务、资源归属、外部副作用 | 渲染 UI |
| `workbench-ui` | 展示、交互、草稿、焦点/IME、阅读器生命周期 | 绕过 Client SDK 访问 Host |
| `desktop` / `mobile` / `web` / `cli` | 平台组装与入口 | 向渲染进程暴露特权能力 |

[分层](docs/zh-CN/architecture/layering.md)

## 改动归属

| 职责 | 包 |
| --- | --- |
| 领域规则、契约 schema、身份与归属模型 | [packages/core](packages/core) |
| 授权、事务、执行组合、持久化 | [apps/host](apps/host) |
| 内置执行器 Harness *（当前已从产品层面断开，仅在仓库内保留）* | [packages/engine](packages/engine) |
| 外部 Agent 适配器、协议、原生会话 | [packages/agents](packages/agents) |
| HTTP/SSE、命令、读模型、投影 | [packages/client](packages/client) |
| Desktop/Mobile/Web 共享的 React Workbench | [packages/workbench-ui](packages/workbench-ui) |
| 平台外壳 | [apps/desktop](apps/desktop)、[apps/mobile](apps/mobile)、[apps/web](apps/web)、[apps/cli](apps/cli) |
| Relay | [apps/relay](apps/relay)、[packages/relay-transport](packages/relay-transport) |

[源码组织](docs/zh-CN/architecture/source-organization.md)列出了所有包。
