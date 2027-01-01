# Product overview

[简体中文](../../zh-CN/product/overview.md) · [Documentation](../index.md)

## Goal

Ramulus connects a user's devices (phones, tablets, desktops, self-hosted cloud servers, multi-Host setups, and future managed Hosts) with external coding Agents through one authoritative Host contract and one responsive multi-device Workbench UI.

- **Native Agent integration.** Connects 21+ built-in external Agents (including Codex, Claude Code, Antigravity, Pi, Oh My Pi, OpenCode, Gemini CLI, and more) plus Custom ACP Agents through each CLI's own protocol, preserving native permissions, questions, plans, sessions, and caches. [Native capabilities](../architecture/native-capabilities.md)
- **Recursive orchestration, automation, and visibility.** Coordinates work across Agents and Hosts via Project → Workspace / Worktree → Agent, recursive child delegation, DAG dependencies, Coordination Graph visibility, cross-executor forks, unattended Plans/webhooks, and built-in Browser / Computer execution surfaces. [Work model](work-model.md) · [Skill + CLI & orchestration](../architecture/skill-cli-system.md)
- **Video Studio.** Record or import a demonstration in a local workspace. Keep the narration intact while framing several actions, hiding private fields and preparing a checked MP4 or GIF. [Recording and editing guide](../../site/en/guides/video-studio.md) · [Research on proposed extensions](../engineering/video-studio-research.md)
- **Unified multi-device UI/UX and Generative UI.** Desktop, Tablet, Mobile (iOS/Android), Web/H5/PWA (including the hosted zero-install PWA at `ramulus.app`), and CLI share one Host and Client SDK contract—delivering near-equal capabilities across viewports (approvals, file inspection, rich rendering, Git diffs, orchestration dispatch, and sandboxed inline GenUI cards). [Clients](../architecture/clients.md)
- **Direct-first encrypted multi-Host connectivity.** Supports LAN, Tailscale, and self-hosted Noise E2EE Relay today for multi-Client × multi-Host operation, with optional managed Cloud connectivity and planned cloud scheduling layered strictly on top without locking local use.

## Magpie across computers

Open **Magpie** in the destination switcher or **More → Magpie** on a phone. Choose the computer in the top bar. Ramulus shows that Host’s installed Magpie Web interface. Local administrators and paired clients with full Host scope and admin access can use it. The interface keeps Magpie’s language and follows the Workbench appearance. Open **Connections** to check the gateway or Sync status without leaving the current page.

If Magpie is already running, Ramulus connects automatically. You can also leave this page open and launch Magpie on the selected computer. Choose **Start in Ramulus** to start Magpie and its gateway on that Host. When this computer can launch the app, **Open desktop app** stays in the top bar after automatic connection. It opens the local Magpie client and keeps the embedded page in place. The temporary management page listens only on loopback. If Magpie is missing, follow the official download link on that computer. Ramulus checks again automatically, or you can choose **Check again**.

- To keep separate installations in sync, open **Settings → Sync and backup** in Magpie on each machine and choose the same storage and passphrase. [Native Sync](https://usemagpie.ai/docs/sync)
- To use models from one computer, enable sharing there and add **Remote Magpie** as a provider in the other Magpie installations. [Gateway sharing](https://usemagpie.ai/docs/remote)
- To use a gateway directly, choose **Connections → Connect a gateway**, enter its address and gateway key, then open **Accounts and bindings** for that Host. Each Host keeps its own credentials. A gateway key grants model access only. Managing that installation requires access to its Ramulus Host. Kilo, Factory Droid and MiniMax Code require a local Magpie gateway for their dedicated integrations.

## Phases

[Phase 1](phase-1.md) delivers native Agent integration, the shared multi-device Workbench (shell, responsive layouts, all destinations as tabs, and GenUI cards), recursive orchestration with graph visibility, automation surfaces, and multi-Host E2EE connectivity.
