[简体中文](../../zh-CN/product/mobile-devices-roadmap.md) · [Product docs](../index.md) · [Current controls](../../../packages/workbench-ui/README.md) · [Verification guide](../engineering/verification.md)

# Simulator experience and management roadmap

**Goal** — Open a simulator on a Mac, scroll a list, enter Chinese text, restore a test environment and share a problem with an Agent without leaving the Workbench. Verify the Android emulator first, then extend support to iOS simulators and physical devices as Host capabilities allow.

**Visual direction** — Keep the device in focus. Reuse Workbench translucency, radii and motion without stacking another background tint. Keep frequent actions in reach, group management actions in menus and limit guidance to risks and recovery.

## Baseline

- [x] Startup protection, first-frame alignment, immersive controls, app and log filters, APK installation and Android snapshot creation and restore are available. An Android 36 emulator reconnected after a restore and refreshed the app list.
- [x] In one screenshot polling sample, two arrow key requests took 140 and 86 ms. The following screen read took 342 ms. These timings exclude decoding and presentation and cannot establish end-to-end latency.

## Delivery order

**The first Android emulator pass is complete.** Checks cover the flows below on Android 36 and H5. Agent handoff ends at an editable draft. The user decides when to send. The Mac video path is available for supported Android emulators. Keep the sustained 60 fps check open across host loads and verify a physical Mac trackpad, iOS and real devices separately.

| Progress | Deliverable | Acceptance criteria |
| --- | --- | --- |
| [x] M1 | Input latency baseline | Repeat taps, scrolling and typing on the same device at the same resolution. Record median and 95th percentile time from input to the first corresponding visible change, delivered frame rate, traffic and Host load. |
| [x] M2 | Live preview and adaptive quality | Replay M1 scenarios and show lower input latency and smoother continuous scrolling. Stop frame reads when paused or hidden. Fall back to screenshots after stream loss or on older Hosts without replaying input on recovery. |
| [x] M3 | Trackpad, dragging and Chinese input | Two fingers scroll device content without interfering with canvas zoom or pan. Drags respond continuously and stop on release or blur. Send only committed text and transfer clipboard data only on explicit action. |
| [x] M4 | Startup, restart, pause, rotation, disconnect and restore | Keep the screen centered, controls stable and translucency continuous. Keep the last frame during a short disconnect with input disabled. Clear it on device change or snapshot restore. Explain only when action is needed. |
| [x] M5 | App icons and snapshot thumbnails | Identify targets by icon, version, preview and time. Provide fallbacks for missing images. Canceling a restore preserves the device state. Deleting a snapshot clears its thumbnail. |
| [x] M6 | File drop and export | Show the device, path and progress. Confirm replacement, support cancellation and retry, and verify transferred contents. |
| [x] M7 | Android virtual device management | Create, duplicate a configuration, rename and delete devices, then refresh inventory. Offer to install missing images, block destructive actions on running devices and verify the device name before deletion. |
| [x] M8 | Share a problem with an Agent | Select a screen region, optionally include device details and logs, preview and add to a draft for manual sending. Compare views on the same device. |
| [ ] M9 | Low-latency video | Sustain 60 distinct pictures per second on a 60 Hz source and display. Measure content changes across two lease renewals, source rate, frame intervals and capture age. Check interruption, recovery, rotation and older clients. |

## Verification and progress

The scrolling test app draws a wrapping 12-bit counter. Read IDs and publication timestamps independently from the shared emulator image. Unwrap the counter and match canvas draws and compositor reports by timestamp within a predefined interval. Count only the last distinct picture per refresh. Exclude heartbeats and repeated keyframes. Report source stalls, unconfirmed pictures, publication-to-report latency and input feedback separately.

- Show controls according to platform capabilities. Verify device identity, query the original receipt for unknown outcomes and avoid duplicate actions. Keep older Hosts usable.
- Check success, waiting, empty, error, cancellation and recovery where applicable. Inspect visual changes in light and dark themes on narrow desktop panes, landscape and portrait tablets and phones. Cover reduced motion and reduced transparency. Test native interactions separately.
- Check the completed row and update the record below. If blocked, record the reason and continue independent items. Reference only scrubbed evidence suitable for sharing.

| Date | Verified | Remaining work or next step |
| --- | --- | --- |
| 2026-12-27 | Snapshot restore, first-frame placement and narrow panel switching on an Android 36 emulator with H5 | Measure the existing screenshot path for M1. Verify native Mac gestures, iOS and physical devices separately. |
| 2026-12-27 | M1 on Android 36 at 1080 × 2400 in a 1440 × 900 H5 pane. For 20 taps, 20 scroll gestures and 20 typed letters, median / p95 latency was 622 / 1890, 1029 / 2454 and 1204 / 2456 ms. The three runs delivered 1.04, 0.64 and 0.67 changed frames/s with 121, 77 and 77 KiB/s of image payload. Host CPU averaged 3.7%, 2.5% and 3.1% of one core. Peak Host RSS was 138 MiB. | High background load. Repeat both paths on the same emulator. Measure from the first Workbench event to the first animation frame with the corresponding marker changed on the decoded image. Latency includes transport and excludes emulator startup and display scanout. Traffic counts image bytes only. |
| 2026-12-28 | M2 on the same emulator, 20 trials per action per path. Screenshot → stream median / p95 in ms for taps 328 / 440 → 324 / 404, scrolls 822 / 908 → 674 / 953 and typing 420 / 539 → 387 / 489. Scrolling delivered 1.02 → 1.95 changed frames/s. Pause, hiding and fallback stopped the old read without replaying input. | Scrolling p95 rose. Scroll image traffic went from 123 to 490 KiB/s, Host CPU from 2.3% to 4.0% of a core and peak RSS from 154 to 172 MiB. Use screenshots on constrained links. |
| 2026-12-28 | M3 on H5 and Android 36. Four wheel events produced one swipe. Dragging updated the screen before release. Release and blur ended the contact once. With ADB Keyboard selected, one Chinese composition and one explicit paste each sent one command. Candidates and cancellation sent none. | With continuous dragging, another 20 trials each gave tap, drag and typing medians / p95 of 646 / 922, 588 / 811 and 497 / 654 ms. Load varied between runs. Browser wheel and pointer events were driven via CDP. Physical Mac trackpad gestures, iOS and physical devices remain unverified. |
| 2026-12-28 | M4 The screen stayed centered through pause, rotation and simulated network loss. Input stopped until revalidation. Restart and snapshot restore both reconnected. | During Host reconnect the last frame stays read-only for up to 15 seconds. Losing access or changing device identity clears it. |
| 2026-12-28 | M5 Read an app icon, version and snapshot preview. Canceling restore issued no command. Deleting the snapshot removed the source image. | Common PNG and WebP launcher icons are supported. Names and package IDs remain available without artwork. |
| 2026-12-28 | M6 Dropped a file with Chinese characters and a space in its name and compared the export byte for byte. After confirmed replacement, a failed export passed verification on retry. Canceling an 8 MiB upload left no target or staging file. | Limited to the primary emulator user's `/sdcard/Download`, one file up to 32 MiB at a time. |
| 2026-12-28 | M7 Created a test device from a local image, duplicated its configuration, renamed and deleted profiles and verified inventory changes. A mismatched name blocked deletion. | Duplication reuses only the hardware profile and system image. The missing-image path used test tools. No image was downloaded. |
| 2026-12-28 | M8 Kept a region for comparison, scrolled and compared the same area. Previewed logs and deselected them. Only the crop was attached to the draft. | Details and logs are off by default. Logs include at most the last 20 lines and 3,000 characters. No Agent message was sent. |
| 2026-12-28 | M9 on macOS with Android 36 at 1080 × 2400 in H5. After keyframe handoff, four 120-second trials displayed 26,557 of 26,651 source changes. With input-aware pacing, four further trials displayed 27,490 of 27,543 changes. Each trial crossed two renewals. | Load varied. A high retention rate alone cannot establish sustained 60 fps. Physical display timing and packaged Desktop remain unverified. |
| 2026-12-28 | M9 reused the verified transport for live input and removed the initial typing delay during video. Median / p95 time from input to visible response in ms, 20 trials each, before → after. Tap 533 / 1102 → 135 / 150, drag 679 / 991 → 213 / 259, typing 416 / 569 → 152 / 202. | Synthetic browser events on the same emulator. System load was not controlled. After a forced channel interruption, all 18 fallback and 18 resumed actions completed. Median typing time after resuming was 503 ms over six letters. Investigate slow command receipts and recheck with a Mac trackpad and sustained typing. |
| 2026-12-29 | M9 The controlled source delivered all 7,800 pictures, with 7,799 uninterrupted 60 Hz intervals. | The fixture covers transport and presentation. Android also needs app drawing and emulator publication checks. |
| 2026-12-29 | M9 Packaged Desktop at 860 × 640 with Android 36 at 1080 × 2400. The compositor confirmed all 7,377 pictures in 122.98 seconds. Publication to report took 24.51 ms at P95. | Two 33.33 ms gaps limited the longest run to 7,038 intervals. At 1440 × 900 the compositor confirmed 56.17 fps under higher load. |
| 2026-12-29 | M9 NV12 preferred with encoding speed priority. Packaged Desktop at 860 × 640, Android 36 at 1080 × 1920. Two renewals succeeded in 122.99 seconds. The compositor confirmed 7,196 of 7,197 observed pictures at 58.50 fps. | Publication to report took 65.06 ms at P95. The longest 60 Hz run was 927 intervals. Pausing stopped capture. Resuming restored video and input. |

### M9 current status

On macOS, the reader converts shared pixels to NV12 with Accelerate and falls back to BGRA when needed. Only emulator previews request faster VideoToolbox encoding. The Workbench sizes the canvas to the visible preview and preserves device coordinates for input. Renewals reuse the decoder. The image preview supports input during video recovery.

The [full-window check](../../../scripts/README.md#device-video-presentation) requires at least 7,200 consecutive 60 Hz intervals across the fixed sample, complete ID matching and less than one refresh of source phase variation. Verify two renewals separately.

**M9 remains open.** The Android app itself drew about 58.53 fps in the latest trial. Compare the app alone, shared readback and the full preview at matched load before repeating both window sizes with the release helper. Verify physical trackpad input and scanout separately.

[Measurements and verification methods](mobile-device-video-measurements.md)

## Later candidates

Screen recording, simulated location, network and battery conditions, language, font and appearance controls, side-by-side previews and automated checks across devices. Schedule these once their prerequisites are available.
