# Tasks for a Magpie Bridge with Native Sync

[Proposal](./proposal.md) · [Technical design](./design.md) · [Product specification](./spec.md) · [Research](./research.md) · [Verification](./verification.md) · [Rollout](./rollout.md)

## Contract and boundary

- [x] [#T1] Confirm the first-release boundary in Core and document that local multi-machine consistency comes from Magpie native Sync.
- [x] [#T2] Confirm that Ramulus stores no Sync passphrase, Sync storage credential, encrypted Sync file or Magpie-specific machine registry.

## Host bridge

- [x] [#T3] Add a bounded read-only local Magpie probe using the official CLI and safe status fields.
- [x] [#T4] Add a bounded native Sync status probe through a single read with an unknown fallback for unsupported CLI output.
- [x] [#T5] Add a Host handoff operation for opening Magpie and showing the native Sync settings path without returning key-bearing links to the renderer.
- [x] [#T6] Project saved Remote Magpie credentials through the existing snapshot and credential routes with redacted fields only.
- [x] [#T7] Reuse the existing credential verification path for direct Remote Magpie endpoints.
- [x] [#T16] Serve the installed native Web UI over a private loopback session. Authorize each request, restrict resource paths, withhold login material and reclaim idle sessions.

## Agent and Workbench integration

- [x] [#T8] Add the lazy top-level Magpie destination and localized navigation labels.
- [x] [#T9] Build the Host-scoped overview with local status, Sync status, recovery states and native handoff actions.
- [x] [#T10] Reuse the existing Agent binding and launch resolver paths for local and Remote Magpie sources without new Magpie binding precedence or fallback.
- [x] [#T11] Support multiple active Ramulus Hosts with independent local Magpie observations and Host-scoped Remote Magpie credentials.
- [x] [#T17] Embed Magpie in an opaque frame. Keep the native view while inspecting Connections, refresh the observation and discard the channel on Host switch.

## Verification and documentation

- [x] [#T12] Add deterministic tests for local and Sync status parsing, unknown CLI output, redaction and passphrase isolation.
- [x] [#T13] Verify two isolated Ramulus Hosts and portable Magpie installations on one computer, plus a direct gateway fixture. Record separate physical-device and provider coverage in the verification matrix.
- [x] [#T14] Inspect the destination at the representative desktop, tablet and phone viewports in light and dark themes, including missing, stopped and Sync-off states.
- [x] [#T15] Update the relevant English and Simplified Chinese product documentation after the implementation is reviewed.
- [x] [#T18] Exercise the native setup, settings, Sync and Remote Magpie editor through the embedded UI on isolated paired Hosts. Record device and credential boundaries.
