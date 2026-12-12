---
title: Quick Start
description: Get Ramulus running from source, connect your first external coding agent, open a workspace, and run your first native-approval turn.
section: getting-started
order: 2
---

# Quick Start

[简体中文](../../zh-CN/getting-started/quickstart.md)

Find desktop installers and release notes on [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases). Choose the file for your system and processor. If your build is missing, run from source below.

- macOS · Apple Silicon (arm64) / Intel (x64) · `.dmg`
- Windows · x64 · `.exe`
- Linux · x64 · `.AppImage`, `.deb`, `.rpm`

## Prerequisites

| Requirement | Recommended Version | Notes |
| --- | --- | --- |
| **Node.js** | `24.22.2` | Required for the Host runtime and build toolchain |
| **pnpm** | `10.28.1` | Monorepo package manager (`corepack enable`) |
| **Git** | `2.40+` | Required for multi-level Worktree and diff workflows |
| **External Agent CLI** | At least 1 | e.g., `claude`, `codex`, `opencode`, `gemini`, `pi`, or any ACP v1 CLI |
| **Rust toolchain** *(optional)* | Stable | Only needed when rebuilding the native `ramulus-computer` driver from source |

## 1. Install dependencies and launch

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus

# Install workspace dependencies
pnpm install --frozen-lockfile

# Launch Desktop and auto-start the local Host (with in-process HTTP hot-swap)
pnpm dev
```

Common launch modes depending on your setup:

| Command | What it starts |
| --- | --- |
| `pnpm dev` | Electron Desktop connected to the managed local Host. |
| `pnpm dev:all` | Two-tier hot-reloading Host together with Desktop (add `--web` to also run Web/H5, or `--takeover` to replace an idle managed Host). |
| `pnpm host` | Foreground local Host service without opening Desktop (ideal for headless Linux servers). |
| `pnpm start:web` | Builds the Web/H5 PWA bundle and starts a Host that serves it. Run `pnpm ramulus host pair` to open a one-time browser pairing link. |
| `pnpm ramulus status` | Verifies that your local Host is reachable and prints authorized workspaces. |

## 2. Complete first-run Onboarding

On [ramulus.app](https://ramulus.app), open **Connect** and enter the Host address and the eight-character code from **Settings › Device pairing** on the computer running Ramulus. You can also paste an invitation or choose **Pair later**. Phones skip the navigation layout step.

On your computer, review these settings during setup or later as needed.

- **Appearance & Typography** — Choose Light or Dark appearance, pick one of six OKLCH palettes (`neutral`, `ramulus`, `paper`, `rose`, `iris`, `slate`), and pick a reading preset (`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`).
- **Destination Rail & Layout** — Decide whether the `54px` destination rail stays visible and which destinations (`Workbench`, `Computer`, `History`, `Plans`, `Spec`, `Library`, `Pet`) are pinned.
- **Agent Discovery** — Ramulus automatically probes your `PATH` and standard install locations for supported external Agent CLIs without modifying their config files.
- **Permissions (macOS / Linux)** — Optionally review Screen Recording, Accessibility, Local Network, and Microphone permissions if you plan to use Ramulus Computer, voice dictation, or LAN discovery.

## 3. Connect your first external Agent

If you already use Claude Code, Codex, OpenCode, Gemini CLI, or any other supported CLI in your terminal, **no extra login is required**—Ramulus picks up your native authentication automatically.

You can also inspect, install, or sign in via CLI or **Settings › Agents**:

```sh
# List all detected executors, versions, and login readiness
pnpm ramulus agents

# Check latest official releases and install an executor via its native channel
pnpm ramulus agents check
pnpm ramulus agents install codex

# Trigger a unified login flow or bind a SecretVault credential
pnpm ramulus agents login claude
```

## 4. Open a Project and run your first turn

1. Press **`⌘O`** (macOS) or **`Ctrl+O`** (Windows/Linux) to import a folder, scan a parent directory for Git repositories, or clone directly from GitHub.
2. Press **`⌘T`** to open a new Agent draft inside that Workspace. Nothing is written to the Host until you submit your first prompt.
3. Pick an **Executor** chip, **Model**, **Thinking Effort / Fast tier**, and **Permission Mode** (`Read-only`, `Always ask`, `Auto`, or `Full access`).
4. Send your prompt. Any tool permission prompt, clarifying question, or native plan emitted by the external Agent renders inline in the conversation thread and relays your decision directly back through the Agent's native protocol.

## Next steps

- Learn how Hosts, Projects, Workspaces, Worktrees, and Agents fit together in [Core Concepts & Work Model](work-model.md).
- Explore all 18 built-in adapters and Custom ACP in [External Agents Overview](../agents/overview.md).
- Pair your phone or another laptop in [Multi-Host & Self-Hosted Relay](../guides/multi-host-and-relay.md).
