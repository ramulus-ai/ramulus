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

Open **Magpie** in the destination switcher or **More → Magpie** on a phone. Choose the computer in the top bar. Ramulus shows that Host’s installed Magpie Web interface. Local administrators and paired clients with full Host scope and admin access can use it. The interface keeps Magpie’s language and follows the Workbench appearance. Open **Connections** to check the gateway or Sync status without leaving the current page. **More actions** opens appearance and shortcut settings. Phones using a virtual keyboard show an appearance button directly.

If Magpie is already running, Ramulus connects automatically. You can also leave this page open and launch Magpie on the selected computer. Choose **Start in Ramulus** to start Magpie and its gateway on that Host. When this computer can launch the app, **Open desktop app** stays in the top bar after automatic connection. It opens the local Magpie client and keeps the embedded page in place. The temporary management page listens only on loopback. If Magpie is missing, follow the official download link on that computer. Ramulus checks again automatically, or you can choose **Check again**.

### Sync Magpie settings

1. On the first computer, choose **Set up sync**. Use **Set up manually** if a list appears. Choose storage both computers can reach, a passphrase and what to sync in Magpie. Wait for the first successful sync.
2. Select the new computer in the Magpie top bar. Choose **Set up sync** from the top bar or **Connections**, then select the first computer. If both computers use the same Ramulus Account, a reachable Host can appear here before pairing. Choose **Connect** to grant this device full management access to that Host without scanning a code. Choose **Use setup** to request the encrypted configuration. Both Hosts must be online and you need full administrator access to each. Keep Magpie running on the source.
3. Enter the same passphrase in Magpie. Review the selected categories and choose **Preview** to check uploads, downloads and replacements before saving. Some storage providers require a separate sign-in on each computer.

### Keep syncing in the background

Choose an interval in **Sync and backup** on each computer. If automatic sync is off, starting the gateway alone will leave syncing manual. With automatic sync on, choose one startup method per computer.

- On a supported desktop, choose **Start at login** in the prompt after enabling automatic sync or later in **Connections → Sync and backup**. This enables Magpie’s own login item. If macOS asks for approval, allow Magpie in Login Items. To keep syncing before your next login, open the desktop app now. Turn the login item off in Magpie’s settings.
- On a Mac or Linux server, **Connections** can show the native service command. Close the temporary gateway and wait for its port to become free before running the command on that Host. Ramulus never installs a service automatically.

Keep the Magpie app or service running on each computer. A temporary gateway launched by **Start in Ramulus** can stop when the Web session expires after two idle minutes or the Host restarts. Your sync settings stay saved. Start Magpie again to resume its schedule.

Open **Connections → Manage sync** to review replacements or change settings. If the other Host is unavailable or the installed version lacks setup transfer, use **Settings → Sync and backup** in Magpie with the same storage and passphrase. Ramulus credentials and Agent bindings stay on their respective Hosts. [Native Sync](https://usemagpie.ai/docs/sync)

### Share a gateway

- To use models from one computer, enable sharing there and add **Remote Magpie** as a provider in the other Magpie installations. [Gateway sharing](https://usemagpie.ai/docs/remote)
- To use a gateway directly, choose **Connections → Connect a gateway**, enter its address and gateway key, then open **Accounts and bindings** for that Host. Each Host keeps its own credentials. A gateway key grants model access only. Managing that installation requires access to its Ramulus Host. Kilo, Factory Droid and MiniMax Code require a local Magpie gateway for their dedicated integrations.

## Phases

[Phase 1](phase-1.md) delivers native Agent integration, the shared multi-device Workbench (shell, responsive layouts, all destinations as tabs, and GenUI cards), recursive orchestration with graph visibility, automation surfaces, and multi-Host E2EE connectivity.
