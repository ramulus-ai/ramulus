# Specification for a Magpie Bridge with Native Sync

[Proposal](./proposal.md) · [Technical design](./design.md) · [Tasks](./tasks.md) · [Research](./research.md) · [Verification](./verification.md) · [Rollout](./rollout.md)

## Product requirements

### R01 · Top-level entry

Ramulus provides a lazy-loaded Magpie destination on desktop, tablet, phone and Web/H5. The entry remains available when Magpie is missing so the user can recover or add a Remote Magpie source.

### R02 · Local Magpie detection

The destination shows whether the official Magpie CLI is available, whether a local gateway responds and which safe endpoint or version was observed. Detection is read-only and bounded.

### R03 · Native Sync visibility

The user can open Settings → Sync and backup in the embedded page. Connections shows a safe Sync observation from the selected Host when available and offers a desktop launch when supported. On supported local installations, the desktop launch also remains in the top bar after automatic connection.

### R04 · Native Sync ownership

Magpie owns Sync storage, passphrases, selected categories, conflicts and writes. Ramulus does not implement a Sync backend, store a passphrase or read encrypted Sync files.

For an unconfigured target, a user with full management access to both Hosts can explicitly transfer a running source's native sealed setup to the target editor. The target's native UI owns unlocking, preview and confirmation. Manual configuration remains available.

When signed in, users can connect a previously unpaired Host in the account directory from the source chooser. Explain the full device grant before connecting. Keep the setup transfer a separate explicit choice. Neither sign-in nor a directory refresh may create a grant or export a setup.

For a known automatic schedule, distinguish a temporary gateway, app login item and native service. A local operator can explicitly enable the login item on a supported desktop. Check for a competing service and read back the native result. Respect OS approval and manual schedules. Show service recovery or installation instructions in Connections without starting or registering a service.

### R05 · Host-scoped local behavior

Each Ramulus Host observes the Magpie installation and Sync state on its own machine. A Host can use the setup that Magpie native Sync has materialized locally.

### R06 · Multiple Hosts and Magpies

Several Ramulus Hosts can each have a local Magpie, share a native Magpie Sync backend or use different Magpie setups. The same Host model also supports an explicit Remote Magpie credential when no local Magpie is available.

### R07 · Remote Magpie fallback

A user can add a Remote Magpie endpoint through the existing credential flow. The endpoint and gateway key reuse HostCredential, SecretVault, verification and ExecutorBinding.

### R08 · Existing Agent integration

A user can select compatible sources through existing executor default, Project or Workspace bindings. The dedicated Kilo, Factory Droid and MiniMax Code integrations require a Host-local gateway. Current native profiles, Agent model fields and Magpie adapters keep their existing contracts.

### R09 · No duplicated Magpie administration

When the gateway is healthy and the Host supports embedding, the destination loads the installed Magpie Web UI directly. Its native pages provide Sync and the Remote Magpie provider editor. Connections opens a popover or mobile bottom sheet while keeping the current page visible. A local operator or paired full-scope administrator can launch Magpie separately while the destination is open and have it connect automatically. Changing Hosts cancels the previous channel and requests. The user can retry a failed load or reach Connections.

### R10 · Missing installation guidance

When no local Magpie installation is found, the destination offers official installation guidance, a recheck action and a Remote Magpie path. It does not download, install or register a service without a separate future decision.

### R11 · Recovery states

The destination distinguishes missing, installed but stopped, Sync off, Sync unknown, unauthorized, unreachable, conflict and healthy states. Each state has a user-visible next action and preserves existing Host data.

### R12 · Safe handoff

The direct gateway wizard accepts a separate key for the selected Host’s SecretVault. The Host exchanges the native login link locally. Its key and cookie never enter the SDK. Observations and launch acknowledgements exclude keys, raw CLI output and backup locations. Native form data can contain sensitive settings and travels transiently through the authenticated channel without being saved to Ramulus state or logs.

### R13 · Loose coupling

Use the official CLI to probe and serve the installed version's Web UI. Relay only validated native requests to that loopback Web service. Keep the frame isolated from the Workbench origin and browser credentials. Reuse the existing generic gateway path for direct connections. Leave Magpie private files and the semantics of the administration API to Magpie.

### R14 · International and responsive behavior

All new UI copy is localized for zh-CN, en and system. The destination follows the existing shell, navigation, keyboard, touch target, reduced-motion and responsive layout rules.

## Acceptance Criteria

- The Magpie entry is reachable from the standard desktop rail and mobile navigation.
- A supported running installation opens inline. The user can navigate its native settings, open Remote Magpie, and return from Connections without losing the selected page.
- A configured native Sync backend is represented as a Host-scoped Magpie observation.
- Sync-off and Sync-unknown states retain a path to native setup and leave local Agent use available.
- A cancelled, expired, disconnected or replaced selection cannot deliver a pending setup. The editor preserves existing drafts and configured targets.
- The first sync requires a native save. Incorrect passphrases and preview alone leave the target unconfigured. Subsequent syncs follow Magpie's own schedule.
- A user can add a direct Remote Magpie endpoint through the existing credential flow.
- Two or more Ramulus Hosts can each show their own Magpie state without sharing Ramulus credentials.
- A saved Remote Magpie credential can be selected in the existing binding flow for compatible executors.
- A supported Agent receives the endpoint and key through the current launch adapter.
- Magpie retains its provider, account, model, route, quota, usage and Sync administration.
- Sync passphrases and encrypted Sync files never enter Ramulus state.
- A stopped or unreachable gateway shows recovery actions without silently starting a service.
- Only a writable operator with credential administration access or a paired full-scope administrator can open the fixed loopback Web session. The native desktop handoff is operator-only. Public help and installation links use the current platform’s external-link handler.
- Unknown session IDs and stale Host identities are rejected. Switching Hosts discards the previous frame. The frame cannot read the parent DOM or issue direct network requests.
- No new Magpie database table or schema migration is required.
- The feature remains usable when CLI output is unavailable or from an unknown version.
- The affected destination passes visual and interaction checks at the representative desktop, tablet and phone sizes.

## Definition of done

The destination, local probe, embedded native UI, native Sync controls, desktop handoff, direct Remote Magpie fallback, Agent binding path, missing-installation recovery and localized responsive states are implemented and verified. Magpie remains responsible for Sync, remote sharing, model management and specialist administration.
