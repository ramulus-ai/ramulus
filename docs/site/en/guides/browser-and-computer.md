---
title: Ramulus Browser & Computer Control
description: Automate web apps with Host-managed Browser snapshots and drive native GUI apps on virtual HiDPI displays with the MIT Rust Computer driver.
section: guides
order: 5
---

# Ramulus Browser & Computer Control

[简体中文](../../zh-CN/guides/browser-and-computer.md)

Coding agents don't stop at terminal tests. Ramulus integrates **Ramulus Browser** and **Ramulus Computer** directly into the Host so both you and your Agents can inspect live UIs, reproduce visual bugs, verify layouts across viewports, and hand off logins or native OS dialogs smoothly.

## Ramulus Browser

The Host-managed Browser coordinator runs three clean backends depending on your environment:

- **`desktop_webview`** — Sandboxed Electron `<webview>` guests inside Desktop (`persist:ramulus-browser-*` partitions, stripped guest preloads, no Node access) with DevTools, live element inspection, local dev-server discovery, and cookie/bookmark import.
- **`headless_cdp`** — Fast, isolated Chromium CDP sessions for headless servers, automated UI checks, DOM/console/network telemetry, and screenshots.
- **`virtual_display_cdp`** — Full visual browser inside a virtual display for visually verifying pages without stealing focus from your foreground desktop.

Key capabilities available to both Workbench UI and `ramulus browser` CLI:

- **Compact `@eN` interactive snapshots** and batched actions (`click`, `type`, `select`, `wait`, `screenshot`, console & network capture).
- **Co-Pilot & Mobile Canvas Handoff**: Watch an Agent drive a page in real time or take over smoothly from Desktop or Mobile when an interactive login, 2FA, or visual check needs a human.

## Ramulus Computer (MIT Rust Native Driver)

**Ramulus Computer** (`native/computer/`, MIT licensed, forked from [`trycua/cua`](https://github.com/trycua/cua)'s `libs/cua-driver/rust` core) gives Agents and paired remote devices structured, safe control over native macOS, Windows, and Linux applications:

- **HiDPI Virtual Displays First**: Launch apps on an isolated virtual display so Agents work in the background while your physical screen, keyboard, and mouse stay completely undisturbed.
- **Background-First Accessibility (AX) Input**: Inspect native accessibility trees and act via snapshot-bound tokens, menus, or exact window geometry before ever touching foreground input.
- **Three-Path Live Media Streaming**: Watch and interact with your desktop or virtual display at up to 120 FPS (H.264 / WebSocket / ABR HTTP) from Desktop, Web/H5, or Phone with a dedicated **mobile gesture cursor**.
- **Hard Safety Guardrails**:
  - Lease-based human/Agent control (`ramulus computer control take` / `release`) with `geometryEpoch` guards.
  - Automatic password/sensitive-field blocking and physical display privacy curtain (human-only toggle).
  - Instant **Emergency Stop** and **Human Handoff** resume strictly reserved for human operators.
  - MP4 session recording for auditable GUI automation verification.

### Upstream Attribution

The cross-platform Rust driver under `native/computer/` originates as an independent MIT-licensed fork of [`trycua/cua`](https://github.com/trycua/cua) (`libs/cua-driver/rust`, Copyright (c) 2025 Cua AI, Inc.) and builds Ramulus's streaming, control, and Workbench layers on top. Full upstream MIT copyright notices are preserved in [`THIRD_PARTY_NOTICES.md`](https://github.com/ramulus-ai/ramulus/blob/main/THIRD_PARTY_NOTICES.md). Ramulus is an independent open-source project and is not affiliated with or endorsed by Cua AI, Inc.
