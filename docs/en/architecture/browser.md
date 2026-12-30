# Ramulus Browser architecture

[简体中文](../../zh-CN/architecture/browser.md) · [Documentation](../index.md) · [Computer control](computer-control.md)

Ramulus Browser provides Host-authorized, observable, and safety-fenced web application inspection and automation for both humans and Agents across Desktop, Web/H5, Mobile, and CLI.

## Architecture and authority boundary

```text
Workbench Browser Pane / CLI (`ramulus browser ...`)
  → Client SDK (`packages/client/src/browser-client.ts`)
  → Host BrowserCoordinator (`apps/host/src/browser/coordinator.ts`)
       ├── Desktop Live Bridge (`apps/desktop/src/main/browser.ts` · isolated `<webview>` partitions)
       └── Headless CDP Driver (`apps/host/src/browser/driver.ts`)
```

- **Sole Host authority**: `BrowserCoordinator` (`apps/host/src/browser/coordinator.ts`, HTTP/WS routes in `apps/host/src/browser/http.ts`) owns durable `BrowserSession` lifecycles (`br-<id>` / `ramulus://browser/<sessionId>`), single-writer input leases, human preemption, origin safety fences, and telemetry buffers.
- **Two execution backends (`BrowserBackendKind`)**:
  1. `desktop_bridge`: attaches live to Electron Desktop's isolated per-profile `<webview>` partition via the main-process browser controller (`apps/desktop/src/main/browser.ts`).
  2. `headless_cdp`: launches or attaches to a Host-managed headless Chromium CDP session when Desktop is absent or background automation is preferred.

## Passkey sign-in

If a site shows no prompt, open **Browser menu → Passkey sign-in**. On macOS, [app signing and site authorization](../../../apps/desktop/README.md#passkey-sign-in) determine which platform authenticators the embedded browser can use.

**Open in system browser** signs in separately in the local browser. The original tab stays open and its login state does not change.

Navigation preserves an active human handoff. Resume the Agent only after confirming sign-in in the browser used for the task.

## Remote Browser viewing

The [Client SDK](../../../packages/client/src/browser-client.ts) selects the picture transport for a visible Browser session. The Host checks viewing and control separately. Opening the stream grants no input lease.

| Path | Picture delivery | Input |
| --- | --- | --- |
| Direct, including same-origin Web/H5 | The client exchanges a session ticket for a binary WebSocket (`encodeBrowserFrame` 8-byte viewport header + raw JPEG, zero Base64 JSON). Electron Desktop `<webview>` sessions push dirty frames at up to 60 FPS via `webContents.beginFrameSubscription(onlyDirty=true)` over `/session/stream`, and `ramulus-media-browser` handles direct `headless_cdp` single-pass decoding. HTTPS pages skip plain WS for non-loopback HTTP Hosts. | HTTP carries input during fallback and while a touch probe awaits a matching socket echo. |
| Paired direct HTTP or unmetered Relay with push capture | A paired device with read access to the session opens `GET /api/browser/sessions/:id/stream-http`. The Host pushes binary JPEG frames as the page changes. | Authenticated HTTP sends input independently of picture updates. |
| Metered Relay or unknown budget | The client requests one JPEG at a time at quality 52, normally every 2.5 seconds (carrying true image dimensions and CSS viewport size). The first authenticated response can confirm an unmetered route and trigger a stream attempt. | After input, the client schedules a refresh within 250 ms of the first completed action in a burst. An in-flight request finishes before the refresh. |

For sustained motion, remote direct viewers prefer a receive-only WebRTC video track. The [Host sender](../../../apps/host/src/browser/video.ts) takes the existing JPEG capture from either driver and pipes it through an optional FFmpeg `libvpx` encoder. It limits output to 1600 × 1000 with an initial pacing limit of 60 FPS, keeps the latest waiting capture under backpressure and allows four simultaneous video peers per Host process. A missing encoder or a busy Host leaves JPEG delivery active.

Signaling travels on the session's ticketed socket. The Host binds ICE to that socket's private local address and filters pairs by the viewer address. It accepts one receive-only VP8 offer per motion interval, without client candidates, audio, data channels, external STUN servers or TURN. The application data channel and Relay routes remain separate. Loopback viewers keep the binary socket. Changing workspace, revoking a device grant or closing the socket stops capture delivery and releases the encoder.

JPEG continues until the viewer paints video. On supported browsers the viewer feeds decoded track frames into its bounded canvas queue. Other browsers use video frame callbacks. Setup has four seconds. Once playback starts, the viewer falls back after 600 ms without a paint. If fresh wheel confirmations keep arriving on the socket at intervals of at most 100 ms for 180 ms without a paint, the visible viewer falls back early. Only the video peer closes. The Host independently stops video after two seconds without a playback report. If setup fails before the first video paint, the viewer stays on JPEG for the rest of that socket connection. An interruption after playback has started returns to JPEG immediately. Continuing motion can trigger another negotiation after one second. Repeated disruptions defer further attempts for 30 seconds, with no idle probes. After 350 ms of stillness, the Host closes the peer, sends the last retained image and requests a high-quality refresh. A new frame or input invalidates pending refreshes.

Direct sockets also accept H.264 from capable drivers. A decoder error, excessive backlog or two seconds without initial output disables H.264 for this connection. Screenshots cover the wait for a fresh JPEG on the socket.

The [Host](../../../apps/host/src/browser/http.ts) returns `204` when the Relay budget or capture driver precludes streaming. The SDK falls back to screenshots if the stream ends, the first frame takes over 10 seconds, or a running stream is silent for 35 seconds. On unmetered Relay, fallback polls every 750 ms and schedules a refresh 50 ms after input. Authorization failures stop delivery. Device revocation and changes to the session's workspace close the stream. On a paired direct route the first screenshot advertises HTTP streaming with `streamHttp`. After a transient stream loss, successful screenshots drive retries with backoff until a complete stream image replaces the preview.

The [CDP driver](../../../apps/host/src/browser/driver.ts) shares one screencast per page. Each [Relay subscriber](../../../apps/host/src/browser/live-frames.ts) keeps only the newest capture awaiting transport credit. Chrome acknowledgments slow down only when all receivers report pressure. Static pages use empty packets to keep the stream alive. The [binary framing](../../../packages/core/src/browser-stream.ts) carries the page viewport in CSS pixels. The SDK reads the encoded image dimensions separately.

[BrowserRemoteCanvas](../../../packages/workbench-ui/src/workbench/browser/BrowserRemoteCanvas.tsx) decodes one frame at a time and keeps only the latest pending frame. It maps input through the displayed picture after scaling and panning, excluding letterbox margins. Hiding the tab or document closes the connection and discards pending paints. Returning creates a fresh subscription. Browser viewing captures the page. Opening a separate [Computer session](computer-control.md) uses its own window or display capture and permissions.

When `ready` advertises `controlReceipts`, a viewer can include `receipt: { streamId, id }` in the JSON body of an HTTP lease acquisition or individual input. The stream ID comes from `wheelStream` and the number is unique within that connection. After successful execution the Host can send `{ type: "control_ack", id, result }` on that same authorized socket. The result is the granted lease or `{ ok: true }` for input. The first valid matching reply completes the write. No replay log is created. Older peers use plain HTTP. Cumulative scrolling has its own receipt sequence.

A human viewer can use the optional `wheelStream` from `ready` on the socket and HTTP input endpoint. Each `wheel_position` includes a monotonic sequence, the first sequence of this gesture and its cumulative distances. The Host reserves the unseen difference before calling the driver and sends `wheel_ack` on the same socket after successful dispatch from either transport. A duplicate of the latest position shares its dispatch result. An HTTP write can finish as soon as its exact sequence is confirmed on the socket. Once a sequence is reserved, a late socket copy is ignored. Only the original dispatch reports the result. This receipt proves the downlink is alive, while a matching pong restores socket input. If acknowledgement progress stalls, the viewer submits the latest position over HTTP. A new touch keeps the previous unconfirmed position at its original target until it settles. A delayed socket packet or a duplicate update cannot apply the same distance again. A new connection starts without a prior position. Without negotiation, both sides keep the relative `wheel` action.

On high-latency HTTP fallback, a Host advertising `wheelSamples` can receive the preceding two real positions in the same write. Samples stay inside one gesture. The Host paces them for at most 34 ms of scheduled waits and skips any remaining positions when a newer sequence takes over. A duplicate of the latest request shares the entire dispatch result. Clients omit samples on sockets and with older Hosts.

## Observation, batching, and telemetry

- **Incremental `@eN` DOM/AX snapshots**: `browser snapshot <session>` injects the bounded snapshot collector (`apps/host/src/browser/snapshot-script.ts`) to emit compact interactive element refs (`@e1`, `@e2`, …), a monotonic `revision`, and a text excerpt. Passing `--since <rev>` returns minimal structural diffs.
- **Bounded multi-step batching**: `browser batch` executes up to 64 typed steps (`act`, `navigate`, `wait`, `sleep`) inside one round-trip, saving tokens and latency on forms and multi-step QA.
- **Diagnostics & dev-server discovery**: `DevServerDiscovery` (`apps/host/src/browser/dev-servers.ts`) discovers active local workspace dev servers; sessions buffer console messages (`error`/`warn`/`info`/`log`/`debug`), network requests/failures, and exportable HAR traces, while screenshots save to temp files and return file paths rather than Base64 blobs.

## Safety fences and human handoff

- **Sensitive-field protection**: Agents are blocked from entering values into password or payment fields (refused by Host with exit code `3`, triggering an automatic human handoff with `error.nextAction`).
- **Interactive handoff across all clients**: `ramulus browser handoff` pauses Agent writes for login, 2FA, or CAPTCHA completion. Humans can watch and take over live from Desktop (`BrowserSurface.tsx`) or over interactive remote canvas streaming on Web/H5 and Mobile (`BrowserRemoteCanvas.tsx`), then resume the Agent cleanly.
- **Session ownership & profiles**: Temporary `--lifecycle task` sessions can be closed by Agents on completion; user-owned tabs and named browser profiles remain protected. Desktop supports profile isolation, Chrome unpacked extension loading, and local browser cookie/bookmark import (`apps/desktop/src/main/browser-import.ts`).

## Workbench UI and CLI surfaces

- **Workbench UI** (`packages/workbench-ui/src/workbench/browser/`): palette-adaptive `BrowserToolbar`, `BrowserSurface`, `BrowserStartPage`, `BrowserCaptureDock`, `BrowserDevToolsPanel`, `BrowserCoPilotDrawer`, `BrowserDialogs`, and `BrowserRemoteCanvas`.
- **CLI & Skill**: the `ramulus browser` command family (`apps/cli/src/commands/browser.ts`) and built-in `ramulus-browser` Skill (`builtins/skills/ramulus-browser/SKILL.md`) expose the full workflow over `@ramulus/client`.
