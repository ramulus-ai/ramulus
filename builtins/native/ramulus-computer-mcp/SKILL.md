---
name: ramulus-computer
description: Operate native desktop windows through Ramulus Computer under Host authorization.
---

# Ramulus Computer

Use exact `(pid, window_id)` targeting, background delivery by default, and verify state after actions. All desktop observations and input actions flow through the Ramulus Host authority and persistent dual-channel daemon under explicit session leases.

## Efficient loop

Start from the lightest read: inspect target windows with `get_window_state`, reuse incremental `since_revision` snapshots when possible, batch deterministic interactions with `run_steps` or `run_script`, and verify state changes cleanly after each step.

## Drag

Prefer background `drag` with `delivery_mode` (`"background"` or omitted) using exact `(pid, window_id)` coordinates, and use `browser_pointer` (`action:"drag"`) for Chromium/WebKit browser targets. Never steal foreground focus silently; escalate to `delivery_mode: "foreground"` only when explicitly permitted by the session scope and user policy.

## Browser

Use `browser_prepare` and `get_browser_state` before mutating web pages so you bind to the intended tab cleanly. Recover stale element or page handles by re-binding to the active tab and refreshing the snapshot before retrying actions.

## Permissions

Check `permissions status` first before starting observation or input automation. On macOS, both Accessibility and Screen Recording grants must be approved by the user for the host application or daemon before background capture and input injection succeed.

## Batching

Use `run_steps` for declarative multi-step sequences with built-in expectations and per-step verification, and use `run_script` for sandboxed QuickJS automation flows (zero filesystem, zero network) when conditional branching or loops are needed inside a single round-trip.

## Menus

Use `invoke_menu` with exact `(pid, window_id)` and menu item path to trigger native macOS menu bar (`AXMenuBar`), Windows UIA, and Linux AT-SPI application menu actions directly in the background without stealing keyboard focus or raising windows.
