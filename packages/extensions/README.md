# @ramulus/extensions

[简体中文](README.zh-CN.md)

Typed entry points for trusted Host registrations. An Agent extension exposes an adapter. A Computer extension exposes a bounded readiness probe and may provide an exact-window Viewer backend. The Host owns the ticket and lease. The backend checks that lease immediately before native dispatch and closes only its own driver session.

- Entry: `src/index.ts`
- Workspace dependencies: `@ramulus/core`

[Host extensions](../../docs/en/architecture/host-extensions.md) · [Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)
