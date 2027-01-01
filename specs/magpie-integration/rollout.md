# Rollout and Recovery for a Magpie Bridge with Native Sync

[Proposal](./proposal.md) · [Technical design](./design.md) · [Product specification](./spec.md) · [Tasks](./tasks.md) · [Research](./research.md) · [Verification](./verification.md)

## Release stages

### Stage 1 · Embedded Magpie and local observation

- Add the top-level destination and localized empty states.
- Show local Magpie installation and gateway status.
- Show a safe native Sync status when the CLI exposes one.
- Open the installed Web UI inline for authorized users. Offer a separate desktop launch on supported graphical Hosts.
- Keep Sync configuration, passphrases and conflict actions inside Magpie.

### Stage 2 · Agent and Remote Magpie reuse

- Reuse the existing local Magpie launch path.
- Reuse the existing credential wizard for direct Remote Magpie endpoints.
- Reuse existing Agent binding and launch injection.
- Keep all sources Host-scoped and avoid automatic failover.

### Stage 3 · Multi-Host acceptance

- Verify several Ramulus Hosts with separate local Magpie installations.
- Verify Hosts that share a native Magpie Sync backend.
- Verify a Host without local Magpie using a direct Remote Magpie credential.
- Complete deterministic, native, Agent, responsive and external-link checks.

## Migration behavior

There is no Magpie-specific database migration in this release. Existing Magpie credentials remain unchanged.

Native Sync configuration is never imported into Ramulus. Each Host discovers its local Magpie independently. A direct Remote Magpie connection is added through the existing Vault and credential flow.

Existing Agent models, bindings and sessions keep their current shape. A user can enable native Magpie Sync without rewriting Ramulus state.

## Failure and recovery

- A failed local or Sync probe leaves the destination available with a retry action.
- A missing CLI does not delete saved credentials.
- A stopped gateway does not trigger a hidden start command.
- If the installed Web UI fails to load, retry or open Connections. Session expiry requires a fresh open. Never replay a previous form submission.
- Host switching discards transient browser storage and in-flight requests. Review the original instance before repeating a change whose outcome is unknown.
- A Sync replacement or conflict points the user to Magpie for review.
- Ramulus never asks for or retains a Sync passphrase.
- On a rejected key, remove the just-created credential and keep the wizard open. An unreachable gateway stays unverified and can be edited or tested from Accounts and bindings.
- A failed Agent request follows existing recovery semantics and never retries on another Magpie source automatically.
- Removing a credential uses the existing in-use checks and does not modify Magpie Sync.

## Rollback

Older clients ignore the additional routes. A Host without the embedding capability retains the connection panel. When a Host lacks the status route, a new client can still use Vault discovery. Unknown status stays explicit and the launch button is hidden.

Host shutdown releases the temporary Web process it created. A gateway served by that process can also stop. Existing external services, Sync storage, Sync data, daemons, network exposure, mTLS and credentials must be preserved. Existing local Magpie and custom gateway paths remain the recovery path.

## Release evidence

The release record includes the tested revision, Host and Client versions, local Magpie version or fixture version, native Sync status fixtures, direct Remote Magpie checks, multi-Host checks, supported executor checks, visual evidence and blocked boundaries.
