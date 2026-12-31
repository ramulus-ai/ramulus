[简体中文](README.zh-CN.md)

# Ramulus Computer (`native/computer/`)

Cross-platform native desktop observation and background input daemon for Ramulus, licensed under the **MIT License**.

## Relay bridge compatibility

Each native device session has at most 8 MiB and 4,096 frames queued before encryption. Exceeding either limit retires that session. Discard its queued writes before handing new traffic to a reused session ID. An IPC loss closes bridge connections and blocks dispatch until configuration is acknowledged again. During recovery the registration outcome can be unknown. Avoid a parallel registration with the same identity.

Each native registration groups authenticated sessions by their Noise peer key. A single WebSocket writer selects plaintext with control priority, a burst limit of eight interactive or media records, and a 32 KiB bulk quantum per key. It charges encoded Mux bytes including the header. The HTTP bridge can hold at most eight concurrent bulk reads and 512 KiB in bulk body reservations. Each bulk stream holds one slice at a time, from reservation until dequeue or cancellation. The limits exclude HTTP headers, socket buffers, and the record being encrypted or written.

The writer maintains one send deadline for bulk data. Only consumed bytes confirmed by ordinary Mux credits count toward `deliveredBulkBytes`. It samples elapsed time at complete grant boundaries, uses the registration's ping RTT, and forgets the estimate after 1.2 seconds without feedback. A bounded startup allowance renews even when no single stream has earned its first grant. Control and interactive records can run while bulk waits. A stream ending or resetting releases its outstanding flight. Uncredited tails are excluded from the delivery counter.

The optional `egress` field of `media.relay.status` reports registration-local counters and live gauges on demand. Tier arrays run from control to bulk. Dequeued bytes measure admission to encryption. Delivery and application acknowledgement require separate client evidence. Reconnection starts a fresh set of counters. Notifications omit these counters.

The optional single-region Rust Relay requires the `relayMuxBridgeAuth` and `relayMuxProbe` IPC capabilities and a per-start secret for the Host loopback HTTP bridge. The bridge removes transport headers before dispatch. Host device checks still apply. The Rust registration supports Noise XX. Older daemons, multiple regions, registration scheduling trials and configured peer services stay on the Node path at startup. Keep `RAMULUS_RUST_RELAY_MUX` unset for the default Node implementation.

The Host requests an active edge check with `media.relay.probe`. Concurrent checks share one ping and the earliest deadline. Only a pong on the same registration confirms connectivity. During reconnect backoff the check wakes the retry and reports no acknowledgement.

## Android emulator video on macOS

The Host can start a short-lived encoder child independently of the desktop daemon. It derives a read-only shared memory name from the verified emulator port, checks ownership and geometry, and waits for a new publication. Closing stdin ends the session. This path needs no desktop screen capture or Accessibility access.

The emulator writes pixels, then a frame number, then a timestamp. The reader waits for both fields to change and requires a nonzero timestamp. The frame number can wrap or skip values. Rechecking the pair after conversion catches a changed header. A single shared buffer still allows the producer to start overwriting pixels before either field changes.

Once the emulator publishes a new frame, the child requests latency-sensitive scheduling from macOS for the lifetime of the stream. It uses the same activity options as Studio recording and allows idle system sleep. It makes no scheduling request while probing a missing or stale mapping.

The child writes the 16-byte video header and H.264 payload together using vectored I/O on the binary pipe. It resumes partial writes at the first unsent byte. The Host still accepts split or batched packets and header-only heartbeats.

The capture thread uses Accelerate to convert shared BGRA pixels into pooled Core Video NV12 buffers with video-range BT.709 color. If converter or pool creation fails, or filling a buffer fails, it falls back to pooled BGRA. Both paths recheck the publication stamp before sending an independent buffer to VideoToolbox for low-delay H.264 encoding. Only the emulator preview requests encoding speed over quality. Desktop capture retains its quality preference. The private pipe carries the original capture time.

The reader predicts a 60 Hz update only when both publication and observation intervals are 13–20 ms. It counts conversion time toward an initial wait to 11 ms after detection, then checks more often near the expected update. From 14.5 to 18 ms it requests 200 µs sleeps. A late frame may be overwritten almost immediately, so the reader checks every 180 µs from 20 to 34 ms. Startup and irregular updates use the regular polling path until both clocks agree again.

After 80 ms of inactivity the reader backs off to 5 ms waits. Keyframe requests and closing the control pipe wake the capture thread during longer waits. The pending flag keeps a request alive if the submission queue is full. These intervals are scheduling requests. Actual wake times depend on system load.

A separate thread submits frames to VideoToolbox. The submission queue holds up to 12 pictures and the output queue holds up to 24 packets. Before converting pixels, capture reserves one slot in each queue. The output reservation follows the picture through the asynchronous encoder callback, so a full pipe cannot discard the final encoded reference when motion stops. The submission thread asks VideoToolbox to finish the first picture and requested keyframes immediately, so a static screen can appear without another input. It also drains pending pictures before an idle heartbeat and at shutdown. Ordinary motion frames remain asynchronous. Heartbeats use the same capacity. Skipping a duplicate or detecting a changed publication releases the reservation.

For local diagnostics, set `RAMULUS_DEVICE_VIDEO_TRACE_NATIVE` to a private CSV path unique to the stream. A separate worker publishes atomic snapshots every 256 events or 500 ms and flushes the tail on shutdown. Capture, encoder and packet threads enqueue events without waiting for the filesystem. Check the whole file for rows with `kind=0` before filtering by capture time. Their `value` counts dropped timing events, which invalidate the trace. These rows have no capture timestamp. Leave tracing disabled during normal playback.

If either queue is full, the reader leaves the stamp and any keyframe request pending. When capacity returns it samples the current publication. Intermediate pictures can be overwritten while the consumer is stalled.

The submission thread retains one pooled buffer per stream. Before encoding a regular frame, it compares all visible bytes with the previous submission, including BGRA rows or both NV12 planes. Identical pictures keep the stream alive with periodic heartbeats. Keyframe requests always pass through, as do frames that cannot be compared. Encoded references remain intact.

Between publications, a keyframe request reuses the retained picture with the latest accepted capture time. Only the encoder presentation timestamp advances for a repeat. A pending request takes priority over a heartbeat and stays pending until a picture and a queue slot are available.

## Standalone endpoints

`ramulus-computer-nightly` uses a separate `ramulus-computer-nightly` socket and PID file namespace. Stable and Beta keep `ramulus-computer`. Older standalone Nightly daemons used the shared default. To reconnect to one, pass its verified path with `--socket`. Check the owning process before stopping it. Desktop and Host continue to pass explicit per-profile endpoints.

## Browser input and snapshots

The native CDP adapter compares `semantic_v2` layout bounds with the viewport in CSS pixels. It derives the scale from the document and CSS content widths when both are available. Snapshot selection counts include nodes without actionable references.

`browser_type` uses native selection to replace email and number values. It checks readable fields after focus and selection succeed. Only text absent before delivery and present afterward confirms a write. Click and typing checks skip password field values. The action record includes the result without the field value. Submission, pre-existing text, sanitized values and unavailable readback leave the effect unverifiable. Inspect the field before retrying a suspected no-op.

Click readback stops when the page changes. A truncated browser window title can identify a target only when the match is unique. A timeout stops retries at shallower DOM depths during a semantic snapshot.

## Native windows and input

- macOS reports a text field's placeholder, help and value separately. Writing `0012` to a text field preserves leading zeros. A background pixel click that resolves to an actionable Accessibility element guards the original focus and reports windows opened during the action. Check the filename before retrying an unconfirmed Finder rename.
- Windows checks whether the pointer can reach the requested window position. Background typing checks the ownership of the addressed control. If UI Automation cannot read a value needed for editing, the driver declines the write. Multiline readback accepts Windows line endings.
- Linux falls back to the AT-SPI role number when the role name is missing, skips defunct controls and keeps password masks out of field content. A timed-out menu command may have taken effect. Check for a dialog before retrying. X11 background clicks on text fields and grid cells use the pointer route or report it unavailable. An AT-SPI action alone can leave keyboard focus on the previous control. Wayland virtual pointers use the active mode of the target output.

## Agent cursors

On X11, the cursor and live annotations need RandR and an input-transparent SHAPE window. When the overlay cannot start, the daemon reports `liveAnnotations: false` and declines annotation requests. Desktop capture and input remain independent. A fresh Computer status check updates this capability without restarting the driver.

The Host sends optional `cursor.configure` notifications before input on the same control connection. Task cursors use the minimal badge by default, keeping the name hidden while moving and revealing it on hover. A detailed badge can still show action context, and the label can be explicitly hidden. Each session has its own badge mode, idle timeout, halo, rotation and float settings. A null presentation or disconnect removes the overlay. Display metadata never replaces the session key. Older daemons ignore this notification.

## Architecture

- `ramulus-computer-contract` — Shared tool and wire contract schemas, including `live_ipc.rs` (`BlackoutMode`/`PrivacyBlackoutSyncParams`, `LiveAnnotation`/`OverlayAnnotationsUpsertParams`/`OverlayAnnotationsClearParams`, `FrameAnchor`/`StaleFrameNack`, `ObserveAfterParams`/`ObserveAfterResult`, and `GlobalSafetyEvent`).
- `ramulus-computer-core` — Platform-independent session, authorization, capture, browser CDP, sandboxed script engine, and Live Co-Presence subsystems: `global_safety.rs` (`RAMULUS_INJECT_TAG`, `DoubleEscDetector`, `PhysicalPreemptMonitor`, `GlobalSafetyCoordinator`), `lease_fastpath.rs` (human fast-path plus tracked autonomous agent leases strictly for sub-millisecond cutoff and held-key release), `blackout.rs` (`BlackoutMasker` in-place BGRA/RGBA/NV12 physical pixel masking), `ai_vision.rs` (`AiVisionHub`/`AiVisionSubscriber` depth-2 ring + `DisplayFrameFence` stale-frame guard), and `ax_prune.rs` (9-step semantic AX pruning and `AxTreeDiff`).
- `ramulus-computer-macos` — macOS Accessibility, ScreenCaptureKit, CoreGraphics, SkyLight background focus, and AppKit overlay.
- `ramulus-computer-windows` — Windows Win32, UI Automation, Windows.Graphics.Capture, and layered overlay.
- `ramulus-computer-linux` — Linux X11/MIT-SHM, AT-SPI over D-Bus (`zbus`), Wayland, and xdg-desktop-portal + libei.
- `ramulus-computer-uia` — Windows UI Automation helper binary.
- `ramulus-computer-overlay` & `ramulus-computer-motion` — Agent cursor motion curves and vector overlay rendering (`annotations.rs` adds thread-safe `AnnotationRegistry` and capture-excluded `tiny-skia` rendering for `circle`, `rect`, `arrow`, `label`, `highlight`, and `confirm_ring` live guide overlays; runtime OS system font lookup with no embedded OFL fonts).
- `ramulus-computer-runtime` — Pure-Rust driver runtime (no UniFFI / MPL-2.0 bindings).
- `ramulus-media-core` — Zero-copy `bytes::Bytes` `MediaFrame` hub, `RMC2 v2` 64-byte header framing (v1 32B compatible), unified `BweController`, `RenditionGraph`, `ResolutionFpsScheduler`, and pure-Rust `rusty-opus` 48 kHz Opus encoder.
- `ramulus-media-rtc` — Native Rust WebRTC media plane (`str0m` + `dimpl` + `str0m-rust-crypto`, H.264/HEVC RTP + Leaky-Bucket Pacing + TWCC/NACK/PLI + Opus track + `control`/`telemetry`/`detail` SCTP DataChannels + strict `LanOnly`/`PublicDirect`/`ManagedTurnRelayOnly` ICE driver + `sei.rs` H.264 Annex-B `user_data_unregistered` SEI frame-anchor injection/parsing with ITU-T EPB escaping).
- `ramulus-media-transport` — Direct binary WebSocket server (Loopback + LAN + Tailscale private-NIC binding, Host-minted 30s single-use SHA-256 tickets, `ramulus-computer-flow-v2` dual `frame_ack`, instant device/session revocation).
- `ramulus-media-browser` — Native Rust Browser media pipeline (`headless_cdp` direct single-pass decode + SOF/IHDR size probe and Electron `beginFrameSubscription` binary ingest).
- `ramulus-relay-core` — Host-side outbound Relay WSS client, libp2p-compatible `Noise_XX_25519_ChaChaPoly_SHA256`, exact 9-byte `RelayMux`, and 4-tier pre-encryption priority scheduler with zero-UDS-copy media stream injection.
- `ramulus-computer` — Single self-contained daemon and CLI binary (`serve`, `status`, `stop`, `permissions`, `call`, `list-tools`, `describe`, `revoke`, `manifest`) preserving macOS TCC responsibility attribution.
- `helpers/` — Optional MIT-licensed Linux compositor helpers (KWin, GNOME Shell Wayland, Hyprland).

Model image pulls mask pixels before scaling and encoding on a blocking worker. Only the validated anchor is kept for target checks. The viewer retains its own stream cache. With a window stream, `lookupUs` includes conversion and checks for a recent protected frame. `acquireUs` covers any additional capture. The development profile optimizes the image crate to keep the same Lanczos filter and encoding parameters in debug builds.

On macOS, Live JPEG requests can downscale interleaved RGBA pixels with Accelerate after the mask check. Images with newly masked pixels, PNG output and native scaling failures use the portable resizer. The requested bounds and JPEG quality stay the same. Resampling can change individual pixels and encoded bytes.

The ordered IPC queue keeps the frame sequence and expected geometry for Agent input carrying an explicit `observeAfter.mode` of `none` and a protected frame. These actions stay in session order and cannot be coalesced with viewer moves. The driver checks the anchor before input and skips the extra capture when the Host owns the observation. On macOS the driver shortens the cursor animation for these window actions. The planned time to arrival is capped at 48 ms for click and wheel feedback and 100 ms for pointing. Each command carries its own timing. The path, post-arrival motion and other sessions keep their original settings. An explicit move still waits for arrival. Frame scheduling and background event delivery can take longer. The existing batch wait applies only to feedback. `RAMULUS_COMPUTER_BATCH_PACING=full` keeps the original timing and waits.

When a background macOS Live point reaches an accessibility target, the driver waits for the synchronous `AXShowAlternateUI` result and preserves restoration on the next move. For a non-Chromium target it leaves subsequent observation to the Host, saving an extra subtree comparison and up to 150 ms of repaint waiting. A sent action does not establish that controls appeared. Chromium still needs the comparison to select the browser fallback. Direct calls, batches outside Live and full pacing keep their original inspection.

For these frame-anchored clicks, wheel gestures and moves, the macOS adapter can carry the exact window bounds and scale used to convert normalized coordinates through one native tool invocation. This requires the expected owner and window size, the registry's native-pixel marker and the Live dispatch scope. Before translating those pixels back into screen points, the tool re-reads the owner, window ID, screen origin, size and scale. A change stops the input. This avoids a second screenshot just to measure scale. Standalone screenshot coordinates still require capture validation. The background delivery checks, focus protection and subsequent visual observation remain in effect.

For single-window screenshots on macOS, the ScreenCaptureKit and SkyLight capture calls each have a separate worker slot and a three-second timeout. A stalled call keeps only its own slot until it returns. The caller discards late results. SkyLight rechecks window identity after copying the pixels. These limits apply to each native backend separately and do not cover the optional shell fallback.

On macOS, ScreenCaptureKit startup and teardown run on dedicated threads. Up to four native starts may be pending independently of screenshot capture. The caller waits at most five seconds for startup. A timed-out worker holds its slot until it exits. A late stream is discarded and stopped. Stream closure reports success only when the source confirms shutdown.

After startup, an active viewer can recover from a ScreenCaptureKit application connection interruption. The source retries on the same target up to three times with increasing delays, revalidating ownership, capture permission and privacy masks. User stops, denied permission and other errors do not trigger recovery.

On macOS, streams targeting 60 FPS or higher keep ScreenCaptureKit at the source cadence and pace frames before encoding. A live stream can raise its capture cadence on demand. The Host can set `dynamicSmooth120` during a temporary rate reduction to preserve the high-refresh H.264 resolution budget and avoid rebuilding the encoder. Capture uses the existing display mode and never changes monitor layout or refresh rate.

If ScreenCaptureKit repeats a complete frame, each VideoToolbox rendition compares the visible pixels after masking and pacing. A quiet stream skips identical frames while retaining the latest capture for vision and detail refreshes. A change to pixels, window geometry or privacy policy, a new encoder configuration or a keyframe request resumes encoding. During motion the encoder spaces comparisons at least 80 ms apart. Capture FPS can therefore exceed submitted FPS even on a healthy connection. Delivering a pending final frame consumes the same frame deadline as a regular capture, so a late callback cannot submit another frame for that slot. Above 60 FPS, the capture pool can hold six frames to accommodate surfaces still in use by the encoder. When a full detail refresh is already needed, capture skips reading dirty rectangles unless a damage watcher is armed.

On macOS 14+, `daemon.hello` advertises `capabilities.targetedRecording` when the required ScreenCaptureKit controls are available. For targeted MP4 capture, `start_recording` accepts `record_video: true` and `video_options` with `target` (`{kind: "display", display_id}` or `{kind: "window", window_id, pid}`), `fps` (30, 60, 120), `codec` (`h264`, `hevc`) and `quality` (`standard`, `high`). ScreenCaptureKit captures the selected surface at backing resolution. AVAssetWriter preserves source timestamps and the final still interval. This mode produces a silent MP4 and a manifest without recording desktop cursor logs or per-action traces. An unavailable target or encoder fails the request. Omitting `video_options` preserves the trajectory recorder and its optional default-display video (macOS 15+).

On macOS 15+, `studioRecording` enables the optional `video_options.studio` tracks. With explicit authorization, `mic.wav` and `system.wav` use the screen clock. The microphone defaults to the system input. With `studioMicrophoneSelection`, pass `microphone_name` only with `microphone`. On each start or resume the driver resolves an exact, unique device name to a native ID. A missing or ambiguous input fails with `studio_mic_unavailable`. The browser device ID is local to its origin.

System audio requires a whole display without application or rectangle protections. With `studioApplicationAudio`, an operator can opt into `application_audio` for one eligible window. That includes audio from **all windows of the owning application**. The driver checks ownership and sensitive applications and rejects a crop or simultaneous device-wide audio. `region` uses display-local logical points. `excluded_window_ids` identifies recorder windows to omit.

For each finished PCM track, the local Studio manifest counts missing sample frames in gaps longer than 1 ms between packets as `gapFrames`. The total `paddedFrames` also includes initial alignment and small clock adjustments. Silent samples do not count as gaps.

For an editable pointer, request `cursor_events` and `hide_cursor` together only for a target listed in `separateCursorTargets`. An absent list permits only the legacy `studioCursorEvents` window path. An empty list permits none. The sampler checks permission, privacy settings, target geometry and visible ownership. It rejects points outside the window, display or crop before normalizing against the captured pixels. Excluded windows break the path, including crossings between samples. `cursor.jsonl` records verified movement, primary button changes and exits. Before writing a sample the recorder checks the original and latest pointer positions against the same fresh set of visible windows. Normalized coordinates are stored with seven decimal places after both checks. This keeps an hour of continuous 120 Hz motion within the 32 MiB reader limit. Extra path breaks also use space. Brief clicks can be missed.

`studioShortcutHints` requires a separate `shortcut_hints` opt-in for a window and Input Monitoring access. Sampling checks secure input, the frontmost app, exact focused window and an allowed Accessibility control role. Uncertain or text input ends the hint. After focus returns, the sampler must observe Command released, then a permitted modifier combination with both candidate keys up before a new press. A held key or a change of modifiers alone cannot trigger a hint. Very short chords can be missed. Only Save (`⌘S`), Undo (`⌘Z`) and Redo (`⇧⌘Z`) actions and their times can enter `studio.json`. The sampler does not store key codes, typed text or clipboard contents. The screen may still show that content.

On macOS, `targets.focusedWindow` checks the supplied PID and window ID against the current foreground window. The Host must already be observing the user's window in the same workspace with privacy rules synchronized. Both selection and dispatch require native proof. Losing focus, taking control, entering secure input or revoking permission invalidates the choice. The native side checks sensitive titles locally. No title, image, text or input handle reaches the plugin.

On macOS, run `pnpm computer:test --runner cargo -p ramulus-computer-macos -- video_sckit::studio --show-output` from the repository root to replay the F5 input cases. The tests supply screen geometry, pointer, focus, permission and key states to the production filters and event writer. Verify system permission changes, physical displays and device capture separately.

Video Studio selects frames on the requested output clock using the timestamps from ScreenCaptureKit. At 30 fps, Studio samples changes at up to 60 Hz to avoid both a competing 30 Hz timer and excess work on high-refresh displays. At 120 fps, Studio limits single-window sampling to 144 Hz to reduce repeated updates during startup while allowing for timing jitter. Display capture at 120 fps and all 60 fps captures follow the native cadence. At 60 and 120 fps, Studio prepares the writer in parallel with the target check and stream setup. It supplies the pixel format and dimensions before capture and keeps the first protected frame as the time origin. Idle periods and interruptions retain their elapsed time without a burst of duplicate frames.

Studio samples can carry an optional `shape` of `arrow`, `hand` or `text`. Classification runs only on samples inside the verified target. A shape change can produce a move at unchanged coordinates. Unknown and custom cursors use the arrow category. The sidecar never stores cursor images.

With `studioDisplayGeometry`, the Host supplies the selected display bounds and pixel scale in `expected_display` for region capture and independent display cursor events. The driver checks these values and the actual crop before capture and monitors changes during sampling. A Studio start can return a `studio_generation` value. Cancellation, disconnect cleanup and a matching stop use that value to avoid stopping a newer take. The Host periodically calls `get_recording_state` on the owning session while the take is active. Idle timeouts still reclaim abandoned sessions.

Studio writes the first screen timestamp atomically to `studio.clock.json` before reporting readiness. The interrupt marker also covers recordings without pointer or shortcut collection. Recovery uses the verified first frame for camera alignment. A missing clock leaves synchronization unverified and requires review before keeping a partial camera track.

Targeted recordings on macOS write MP4 fragments during capture. During a static scene, the Studio watchdog rechecks protection and periodically resubmits the last protected image so that the writer can finish a fragment. This leaves the source frame count unchanged. Studio limits H.264 keyframe spacing to two seconds. After stop begins, the recorder ignores queued audio and video callbacks. Each audio track closes independently and a failed close records the interrupted track.

Studio also updates the WAV header after the first packet and about once per second. An interruption may leave a playable prefix. The last samples or a short recording with no completed fragment may be lost. A partial file does not indicate a successful stop.

On interruption, the Studio writer keeps the first reason in memory before attempting to publish a marker. A read of `get_recording_state` can then report `recording: true`, `video_active: false`, the original `studio_generation` and a `studio_interruption` category (screen, target, input, microphone or audio). The owner still needs to stop that generation to seal the readable prefix.

Loss of input isolation interrupts sampling and can leave `studio.interrupted`. Only a successful finish publishes `studio.json`. A stray event file is insufficient to reconstruct a separate pointer. Screen recovery and camera uploads are independent [Host responsibilities](../../apps/host/README.md#video-studio). For device checks, use a disposable target with synthetic content and compare raw events, the recovered take and the final export across display scales, exclusions and permission changes. Capability flags alone cannot establish capture accuracy or recovery duration.

An unmodified single click from the interactive desktop viewer uses a short pointer-settle and button gap. It checks the protected-prompt boundary before moving the pointer. Modifier clicks, multi-clicks, and cursor-restoring actions use their existing pacing.

Live window clicks, scrolls, and drags translate coordinates using the current WindowServer frame. A single unmodified Viewer left click uses shorter activation and pointer preparation intervals on the standard macOS background route for non-Chromium windows. The target gate and focus restoration still apply.

An unmodified Viewer left drag uses the short activation interval and a shorter replay on the same macOS background route. Short paths use fewer intermediate replay points and keep the settling interval at the exact drop point. The route checks the target, watches window IDs at the native dragging layer through drop, and restores focus.

These click and drag paths reuse focus when WindowServer and Accessibility confirm the exact target is already frontmost and key. Background pixel scrolling with deferred observation retains the intervals between notches and returns without a pause after the final notch. Focus protection still applies.

The macOS stream reports capture, encoder submissions, completed encodes and encoder turnaround in `stream.stats.pipeline`. Window geometry fallback and static PNG compression run outside the capture callback and video delivery loop, respectively. A static refresh is discarded when motion resumes before it is ready.

When capture pacing defers a sample, the media loop wakes for its deadline. This delivers the last visual change before an idle period without waiting for the next media poll. A newer live sample can supersede the deferred sample.

When the macOS encoder output queue fills, the callback skips packaging unusable frames and resumes delivery at a keyframe. Rate changes update only the affected VideoToolbox settings.

Each media subscriber has a bounded queue. If its queue drops a video frame, that subscriber resumes at a keyframe once it has capacity. Other subscribers can keep receiving the same stream.

PCM audio has its own queue and frame sequence. Delayed or dropped audio does not interrupt the video decoder's prediction chain. Optional region refreshes include an 8-byte little-endian header with the crop origin and the full source dimensions, followed by the cropped PNG.

The Linux video source dynamically probes system `libva.so.2`, `libnvidia-encode.so.1`, and `libopenh264.so.7` via `libloading` (advertising `"h264"` only after a runtime encoder self-test succeeds), uses `XDamage` dirty-rect ROI cropping on X11, encodes PipeWire audio to 48 kHz Opus, and falls back cleanly to lossless frames. On Windows, `ramulus-computer-windows` provides D3D11 single-texture dual-rendition GPU scaling, original-pixel BGRA ROI crops, WASAPI Loopback → Opus, and `StreamPipelineStats`.

### Live Co-Presence Safety, Blackout & Vision Pipeline

For opt-in Live Co-Presence (`mode: "live"`), the native daemon enforces safety, privacy, and frame-locking invariants directly in Rust:

- **Synthetic Event Tagging & Global Kill-Switch (`global_safety.rs`, `lease_fastpath.rs`):** Synthetic events injected by Ramulus carry `RAMULUS_INJECT_TAG` (`0x5241_4D55_4C55_5301`) so OS event monitors distinguish real human input. `DoubleEscDetector` (400 ms window) and `PhysicalPreemptMonitor` (default `16` px pointer displacement, mouse clicks, or key presses) revoke tracked autonomous agent leases immediately in Rust (`revoke_all_agent_leases` / `preempt_lease`) and release only the keys/buttons held by those revoked leases, without waiting on Host IPC.
- **Physical Pixel Blackout (`blackout.rs`):** Host syncs `BlackoutMode` (`exclude_and_mask` default, `mask_only`, or `off`), sensitive app blocklists, and normalized `customRects` via `privacy.blackout.sync`. `BlackoutMasker` physically overwrites BGRA/RGBA and NV12 buffers (including every overlapping 2×2 UV chroma block set to neutral `(128, 128)`) before video encoding, screenshots, `AiVisionHub` taps, or MP4 recording.
- **Capture-Excluded Live Guide Overlay (`ramulus-computer-overlay/src/annotations.rs`):** `AnnotationRegistry` manages up to 64 TTL-bounded annotations per session (`circle`, `rect`, `arrow`, `label`, `highlight`, `confirm_ring`) painted onto the capture-excluded physical overlay so human guidance never leaks into captured frames. A guide uses normalized coordinates from the selected window or display. The driver checks the window owner, resolves the target frame and translates it into each intersecting display tile at its backing scale. A window capture keeps its window ID and PID together. If either is missing, the capture fails.
- **AI Vision Tap, Stale-Frame Fence & H.264 SEI (`ai_vision.rs`, `sei.rs`, `ax_prune.rs`):** `AiVisionSubscriber` buffers the latest 2 post-blackout frames (gated by damage, `max_fps`, `max_edge`, and `heartbeat_ms`) with monotonic `FrameAnchor`s; `DisplayFrameFence` rejects outdated anchors with structured `StaleFrameNack`; `ramulus-media-rtc/src/sei.rs` embeds 25-byte `SeiFrameAnchor` payloads into H.264 `user_data_unregistered` SEI NAL units (UUIDv5 `4abd1049-99e9-5d8c-a341-6546d2927bcb`); and `ax_prune.rs` computes compact pruned AX trees and `AxTreeDiff`s.

A daemon advertising `scopedVisionFrames` can reuse a complete protected PNG or JPEG refresh. On macOS it can also copy the current window sample before video compression. It checks the owner, geometry, privacy generation and 180 ms age limit. If reuse is unavailable it captures the selected target on demand. Explicit post-action observations request a fresh image. Partial regions and compressed video deltas never serve as model images.

For fresh `ai.vision.frame` window captures with a verified owner and a session ID, the daemon may keep one protected base64 JPEG up to 1 MiB for one second. After applying masks and resizing each new capture, it checks the full SHA-256 digest of the pixel buffer, dimensions, session, target, process, display, geometry, privacy generation, size limit and quality. A match saves only the encoding step. Each sample retains its own timestamp and sequence. Privacy updates clear the entry. The driver reports `reusedJpeg` in the raw capture metrics.

In development builds the JPEG writer is compiled in `ramulus-computer-core`, where the image helpers instantiate it. The development profile optimizes that crate as well as the image library. Compare `encodeUs` on changed pixels separately from cache hits. The quality setting and release profile are unchanged.

The macOS targeted recorder advertises `protectedRecording`. It applies the capture policy before retaining or encoding each video sample and discards deferred buffers after policy changes.

## Build & Verification Tiers

Run `pnpm verify:local` and check PR CI first. Use `pnpm verify:remote run --scope rust` for separate Rust coverage. The local steps below are for reproduction or native checks.

```sh
# 1. Scoped unit tests (always pass -p <crate>; add a filter when iterating)
cargo test --manifest-path native/computer/Cargo.toml -p <crate> [test_filter]

# 2. Fast compile check of the daemon binary
cargo check --manifest-path native/computer/Cargo.toml -p ramulus-computer

# 3. Debug daemon build (only when daemon / IPC / runtime / OS-backend code changed)
pnpm computer:build
# Pin debug output explicitly when running isolated Host/Desktop tests
# (default lookup prefers target/release over target/debug):
export RAMULUS_COMPUTER_BIN="$PWD/native/computer/target/debug/ramulus-computer"

# 4. License audit (only when Cargo.toml, Cargo.lock, or deny.toml changed)
pnpm computer:check-licenses
```

- **TS-only Computer edits** (`native/computer/` untouched): skip all Cargo commands and license checks; reuse an existing binary (`RAMULUS_COMPUTER_BIN` or `--skip-cargo` when staging bundles).
- **Pure-logic Rust edits** (`contract`, `motion`, `overlay`, pure logic in `core`, `uia` policy): run scoped `cargo test -p <crate>` + `cargo check -p ramulus-computer` (T0); skip `--workspace`, `--release`, and live T3 sessions.
- **Hardware / display-server `#[ignore]` tests**: run selectively (`-- --ignored <test_name>`) only when modifying the matching OS capture, overlay, or input path on that target OS. Non-host OS crates compile stubs only and never prove native OS behavior.
- **Full workspace & release builds** (`cargo test --workspace`, `cargo build --release`, Desktop release packaging): reserve for cross-crate refactors, Rust toolchain/workspace dependency upgrades, or release packaging. See [Verification](../../docs/en/engineering/verification.md).

## License & Attribution

The [MIT license](LICENSE.md) applies to this fork of the [Cua Rust driver](https://github.com/trycua/cua/tree/d9566517240c77bbeda2415ca0b1c1b7c0e41bfe/libs/cua-driver/rust). Retain the copyright lines, license text and [third-party notices](../../THIRD_PARTY_NOTICES.md) when redistributing it. The upstream Hyprland packaging examples target the original Cua checkout and are outside the Ramulus Desktop build.
