# Ramulus architecture

[简体中文](ARCHITECTURE.zh-CN.md) · [Product design](DESIGN.md) · [Documentation](docs/en/index.md)

## Runtime path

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

The Host is the center of authorization, transactions, resource ownership and execution composition. Every client reaches it through the Client SDK; no client talks to the Host any other way. [Clients](docs/en/architecture/clients.md)

## Layers

```text
Core
  ← Client SDK
  ← CLI / Workbench UI / Desktop / Mobile / Web

Core
  ← Host use cases
  ← Agents
```

| Layer | Responsibility | Does not |
| --- | --- | --- |
| `core` | Pure rules, contract schemas, identity | Touch UI, Host, SQLite or provider sessions |
| `client` | Typed transport, projections, receipt matching | Perform authorized writes |
| `host` | Authorization, transactions, resource ownership, external effects | Render UI |
| `workbench-ui` | Presentation, interaction, drafts, focus/IME, reader lifecycle | Reach the Host except through the Client SDK |
| `desktop` / `mobile` / `web` / `cli` | Platform composition and entry points | Expose privileged capabilities to the renderer |

[Layering](docs/en/architecture/layering.md)

## Where a change belongs

| Responsibility | Package |
| --- | --- |
| Domain rules, contract schemas, identity and ownership model | [packages/core](packages/core) |
| Authorization, transactions, execution composition, persistence | [apps/host](apps/host) |
| Built-in executor harness *(currently disconnected from product surfaces; preserved in-repo)* | [packages/engine](packages/engine) |
| External Agent adapters, protocols, native sessions | [packages/agents](packages/agents) |
| HTTP/SSE, commands, read models, projections | [packages/client](packages/client) |
| Shared Desktop/Mobile/Web React workbench | [packages/workbench-ui](packages/workbench-ui) |
| Platform shells | [apps/desktop](apps/desktop), [apps/mobile](apps/mobile), [apps/web](apps/web), [apps/cli](apps/cli) |
| Relay | [apps/relay](apps/relay), [packages/relay-transport](packages/relay-transport) |

[Source organization](docs/en/architecture/source-organization.md) lists every package.
