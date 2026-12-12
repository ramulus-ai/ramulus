---
name: ramulus-computer
version: "1.1.0"
description: "Cross-platform native GUI automation: HiDPI virtual displays, app/URL launch on virtual display, background-first AX inspection, batched actions, QuickJS scripts, waits, human handoff, and MP4 recording."
domain: computer
---

# Ramulus Computer (Native GUI Automation & Verification)

Operate native macOS, Windows, and Linux apps, system dialogs, or escalated browser surfaces safely through `ramulus computer` (`--json` always recommended). Every action is Host-authorized, lease-fenced, and audited.

> **Routing Rule**: For ordinary web pages, local dev servers, DOM `@eN` controls, Console/Network/HAR, and responsive themes, **always use `ramulus-browser` first**. Use `ramulus-computer` for native desktop apps, OS file/print/Passkey dialogs, or after escalating a blocked browser (`ramulus browser escalate <id>`). If a Computer session views a CDP browser window, attach DOM/Console via `ramulus computer session attach-browser <id>`.

## Golden Loop
1. **Discover & Isolate**: Run `ramulus computer status --json` and `ramulus computer targets --json`. Prefer background-capable window targets or create a **HiDPI 2x Virtual Display** (`ramulus computer display create --width 1440 --height 900 --scale 2 --json`, or `ramulus computer session open --create-virtual-display --width 1440 --height 900 --scale 2 --lifecycle task --json`). Virtual displays auto-park with a cursor fence to protect physical mouse input (rescue via `ramulus computer cursor rescue --json`). Launch apps/URLs onto the virtual display via `display launch <displayId> --app <name> | --url <url> --json`, or move windows via `display move-window <displayId> --pid <p> --window-id <w>`.
2. **Observe Incrementally**: Run `ramulus computer inspect <target> --screenshot none --json` first; pass `--since <rev>` on follow-ups for compact AX diffs. Request `--screenshot jpeg|png` only for visual checks (`inspect` writes to a temp file and returns `screenshotPath`, never Base64).
3. **Act Efficiently**: Prefer semantic AX actions (`ramulus computer act <target> --token <tok> --op click|set-value|menu`) or batching (`batch` up to 64 steps / sandboxed QuickJS `script`) over single coordinate clicks. Coordinate actions require normalized `--nx --ny` (`0..1`) and `--epoch <geometryEpoch>`.
4. **Wait, Record & Deliver**: Use `ramulus computer wait <target> --until change|text|element|gone --timeout 15s --json` instead of sleeping. Record MP4 via `record start|stop`; present visual evidence via `ramulus-genui` (`data-rm-showcase` with exact absolute `screenshotPath` in `data-src`, and `data-rm-video="/abs/path/recording.mp4"` — never raw `<img src>`/`<video src>` or relative paths) or `ramulus agent report --artifact`.
5. **Respect Boundaries & Clean Up**: Never probe blocklisted apps or password fields (exit `3`). Honor `error.nextAction` (`stale_epoch`, `password_field_blocked`, `target_lost`). On login/CAPTCHA/sensitive prompts, pause via `ramulus computer handoff <target> --kind login --reason "..." --wait --json`. Close temporary `--lifecycle task` sessions and Agent-owned virtual displays when done.

## References
| Need | Read |
| --- | --- |
| Complete CLI subcommands, flags, batch schema, QuickJS API & exit codes | [CLI reference](references/cli-reference.md) |
| Virtual displays, inspect-batch-script loop, browser escalation, handoff & GenUI evidence | [Workflows](references/workflows.md) |
