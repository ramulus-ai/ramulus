# Layering

[简体中文](../../zh-CN/architecture/layering.md) · [Documentation](../index.md) · [Architecture](../../../ARCHITECTURE.md)

## Dependency direction

```text
Core
  ← Client SDK
  ← CLI / Workbench UI / Desktop / Mobile / Web

Core
  ← Host use cases
  ← Engine / Agents
```

Arrows point from a dependent to what it depends on. Each `package.json` declares the workspace packages it may import; importing anything else is a boundary violation.

## Responsibilities

| Layer | Owns | Does not |
| --- | --- | --- |
| **core** | Pure rules, contract schemas, identity and ownership model | Touch UI, Host, SQLite or provider sessions |
| **client** | Typed transport (HTTP/SSE, direct/relay), commands, read models, projections, receipt matching | Perform authorized writes |
| **host** | Authorization, transactions, resource ownership, external effects, execution composition, persistence | Render UI |
| **engine** | Built-in executor integration | Make authorization decisions |
| **agents** | External Agent adapters, protocols, native-session integration | Make authorization decisions |
| **workbench-ui** | Presentation, interaction, drafts, focus/IME, reader lifecycle | Reach the Host except through the Client SDK |
| **desktop / mobile / web / cli** | Platform composition and entry points | Expose privileged capabilities to the renderer |

## Consequences

- Clients (`client`, `workbench-ui`, `desktop`, `mobile`, `web`, `cli`) never import Host-side packages (`host`, `engine`, `agents` and Host-only supporting packages).
- Anything both sides need — identities, schemas, pure validation — lives in `core`.
- Durable state is written only by the Host.

## Inside the Host

`application/` owns command admission, orchestration and the persistence and filesystem interfaces those use cases need. Within it, `application/agents/` owns executor readiness and native session lifecycle through the shared Agent contract. `agents/` uses distribution adapters to manage installed Agent software. SQLite in `storage/` and Host filesystem access in `workspace/` implement application interfaces. `server.ts` translates HTTP and SSE at the entry boundary. `host.ts` and `main.ts` compose the concrete implementations and register trusted extensions.
