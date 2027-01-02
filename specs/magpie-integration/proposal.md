---
title: "Magpie Bridge with Native Sync"
status: active
---

# Proposal for a Magpie Bridge with Native Sync

[Technical design](./design.md) · [Product specification](./spec.md) · [Implementation tasks](./tasks.md) · [Research notes](./research.md) · [Verification matrix](./verification.md) · [Rollout and recovery](./rollout.md)

## Problem

Ramulus needs a clear top-level place for Magpie because Magpie is an important way to connect Agents to models and subscriptions. Magpie already owns the gateway, provider accounts, model catalog, routing groups, quotas, Library and specialist Web UI.

Magpie also provides its own multi-computer features. Native Sync keeps selected Magpie setup on several computers through user-owned storage. Remote Magpie lets one Magpie gateway serve other computers. Ramulus should use those capabilities as the source of truth for multi-machine behavior.

## Decision

Add a top-level Magpie destination that acts as a thin bridge around the local Magpie installation.

Ramulus will provide the following capabilities.

- Detect the local Magpie CLI, gateway and native sync state.
- Embed the selected installation's Web UI, including its native Sync and backup settings and Remote Magpie provider editor.
- Show the current Host's local Magpie status.
- Reuse the local Magpie setup that native Sync has brought to this machine.
- Keep a direct Remote Magpie connection path for a Host that has no local Magpie or needs a separate gateway.
- Reuse existing credential, Vault, binding and Agent launch infrastructure.
- Guide the user when Magpie is missing, stopped, unsynced or unavailable.

Magpie will continue to own Sync storage, passphrases, providers, subscriptions, models, routing, quota, usage, Library, plugins, MCP and service administration.

## Why this remains a separate destination

The destination has an independent user goal. A user may want to connect Magpie, see whether the local installation and Sync are ready, open the native UI or choose a Magpie source for an Agent.

The destination provides the frame and the Host selector. Magpie renders its own administration UI.

## Preferred multi-machine flow

The normal multi-machine flow is handled by Magpie.

1. The user configures Magpie Sync in the native Magpie UI on one computer.
2. On a new computer, the user chooses a running, synced source in **Set up sync** or enters the storage settings manually.
3. After an explicit choice, the Workbench passes Magpie's sealed setup to the selected installation's native editor. The user enters the same passphrase, checks the categories and previews the changes there.
4. After the user saves, Magpie applies the setup and owns subsequent scheduled syncs.
5. Each Ramulus Host uses its own Magpie installation and keeps its own Host state and Agent bindings.

The shared storage, passphrase, conflict handling and selected sync categories remain inside Magpie.

## User experience

Opening Magpie on a healthy, supported Host loads its native Web UI directly in the Workbench Stage. The Ramulus top bar has a Host selector and a Connections toggle while the Stage removes pane chrome around the native page. Switching Hosts replaces the embedded page. Visiting Connections and returning keeps the current Magpie view.

- Use Settings → Sync and backup to configure native synchronization.
- Use Providers → Add provider → Remote Magpie to share a gateway through Magpie itself.
- Open Connections to recheck the gateway and Sync status, connect a direct gateway or manage Agent bindings.
- When the gateway is stopped, start Magpie in place with an explicit action. When the CLI is missing, use the official installation guide or connect a gateway.
- If embedding fails, retry or use Connections. Operators on graphical Hosts can also request the desktop application.

## Scope

### Included in the first release

- A lazy top-level destination named Magpie.
- Read-only local detection through the official CLI and bounded health checks.
- Read-only detection of the native Sync backend when the CLI exposes it.
- An isolated, interactive native Web UI on authorized Hosts and a desktop handoff for local operators.
- Reuse of the local Magpie installation and its synced setup.
- Reuse of HostCredential with provider set to magpie and kind set to custom_gateway for direct Remote Magpie fallback.
- Reuse of SecretVault, ExecutorBinding and the current Agent launch resolver.
- Host-scoped behavior across multiple Ramulus Hosts.
- Clear states for missing, installed, stopped, unsynced, unauthorized and healthy connections.
- Bilingual copy, responsive layouts and accessible recovery actions.

### Deferred or excluded

- A Ramulus-owned Sync backend or sync folder.
- Storing or asking for the Magpie Sync passphrase in Ramulus.
- Reading or decrypting Magpie Sync files.
- A Ramulus-owned Magpie node or machine domain.
- A Ramulus-owned provider, model, route, quota or usage catalog.
- An independently implemented Magpie administration client.
- Automatic LAN, Tailscale or peer discovery.
- Automatic installation, daemon registration, starting a stopped gateway without user action, LAN exposure, mTLS or update actions.
- Automatic failover between local and Remote Magpie.
- Cross-Host synchronization of Ramulus credentials or bindings.
- A new database table or schema migration for Magpie.

## Host and Magpie relationships

A Ramulus Host observes the Magpie installation on its own machine. Multiple Hosts can therefore have multiple Magpie installations.

The Host selector supports several configurations.

| Ramulus Host | Magpie source | Behavior |
| --- | --- | --- |
| Host A | Local Magpie A with native Sync | Use Magpie A and its locally materialized synced setup |
| Host B | Local Magpie B with the same native Sync | Use Magpie B and the setup Magpie synced to B |
| Host C | No local Magpie | Use an explicit Remote Magpie credential or show installation guidance |
| Host D | Local Magpie D plus a Remote Magpie fallback | Keep both paths visible and let existing bindings choose |
| Several Hosts | One shared Remote Magpie | Each Host keeps its own credential and Host-scoped binding |

Ramulus does not merge these relationships into a global Magpie registry. Magpie Sync creates consistency between Magpie installations when the user enables the same sync policy. HostDirectory continues to own Host namespacing and owner-routed writes.

## Design principles

- Use Magpie native Sync for Magpie multi-machine consistency.
- Use Magpie native Remote Magpie for shared gateway access.
- Reuse Magpie's CLI, gateway and native UI. Exchange the local login link on the Host and keep its key and cookie there.
- Reuse existing Ramulus credential, binding, Vault, navigation and external-link infrastructure.
- Keep Magpie-specific code at the Host adapter and destination boundary.
- Never read Magpie private files or encrypted Sync files from Ramulus.
- Accept a direct gateway key only in the existing credential entry flow. Never echo the key back to the renderer or ask for the Sync passphrase.
- Keep unsupported actions visible instead of guessing.

## Review decision

Use the embedded page as the primary experience. Ramulus owns transport, access control and Host switching. Magpie owns synchronization, remote gateway configuration and all specialist administration.
