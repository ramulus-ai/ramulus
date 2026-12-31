[简体中文](../../zh-CN/product/mobile-device-video-measurements.md) · [Roadmap](mobile-devices-roadmap.md)

# Simulator video measurements

The trials below are in chronological order. Early runs counted canvas changes. Later runs matched picture IDs to compositor reports. Compare runs that use the same measurement. Follow the roadmap for current priorities. Each section preserves the questions raised at that stage.

## Video measurements

| Run | Source → distinct canvas fps | Capture to canvas median / p95 (ms) | Missed pictures |
| --- | --- | --- | --- |
| A | 59.25 → 59.20 | 33.24 / 37.16 | 6 |
| B | 58.39 → 58.28 | 28.48 / 31.65 | 13 |
| C | 53.21 → 52.99 | 25.33 / 40.26 | 26 |
| D | 58.69 → 58.62 | 33.24 / 36.82 | 8 |

Across nine non-overlapping windows of 600 refresh intervals with a mean source rate of 60 ± 0.05 fps, three pictures were missed. For runs C and D, read the marker at each new shared framebuffer timestamp. Of 34 missed pictures, 29 were already missing there, four disappeared before decoder submission and one after decoding.

## Refresh timing and input

On December 28, 2026, Perfetto linked app draws to Android composition on the same Android 36 emulator. Each marker was matched against the shared framebuffer, WebCodecs output and canvas samples. Each 120-second run crossed two renewals. Rates use changes over the same sampling interval. Counts include the first picture.

Drawing immediately after decode during continuous input produced 59.93 draws per second, but 128 pictures were overwritten before sampling. The canvas showed 58.86 distinct pictures per second. Playback now paints at most once per refresh during motion. Only the first response after idle can paint early. The final revision also clears a second stale picture after a stall.

| Scenario | Source → canvas fps | Seen / drawn | Android drops | Capture age median / p95 (ms) |
| --- | ---: | ---: | ---: | ---: |
| Paced input | 59.969 → 59.928 | 7192 / 7197 | 1 | 33.39 / 38.47 |
| Scrolling under load | 57.811 → 57.720 | 6927 / 6938 | 10 | 29.38 / 44.42 |
| Combined sampling | 58.611 → 58.503 | 7021 / 7034 | 9 | 27.16 / 44.65 |
| Final mixed run | 59.902 → 59.894 | 7188 / 7189 | 1 | 31.46 / 34.68 |
| Mixed repeat | 59.961 → 59.961 | 7196 / 7196 | 0 | 27.25 / 41.99 |
| Final scrolling run | 59.995 → 59.995 | 7200 / 7200 | 0 | 23.00 / 36.82 |

The final three runs displayed 21,584 of 21,585 app pictures. Android explicitly dropped the missing picture. All 32 non-overlapping windows of 600 refresh intervals with a mean source rate of 60 ± 0.05 fps retained every marker. The scrolling run still repeated a picture on one refresh. The mixed repeat had five repeated refreshes, two during a single 51.55 ms capture gap.

Combined sampling checks the frame number and all three input markers in one readback. The mixed repeat used 20 events per kind. Median / p95 feedback in ms was 105 / 107 for taps, 156 / 164 for drags and 105 / 106 for typing.

## Native encoding and delivery

On December 28, 2026 we matched capture timestamps across the macOS helper, Host and H5, with local clock corrections. Two adjacent 32-second trials used the same 1080 × 2400 Android 36 emulator. The NV12 trial ran first. System load varied. The table shows median / p95 milliseconds for each stage. The end-to-end row includes earlier stages. Percentiles cannot be added.

| Stage | BGRA copy (1,895 matched packets) | NV12 conversion (1,925 matched packets) |
| --- | ---: | ---: |
| Copy or convert | 0.80 / 1.42 | 1.00 / 1.70 |
| VideoToolbox submission to callback | 8.49 / 9.04 | 7.39 / 7.93 |
| Native write start to complete Host packet | 0.13 / 0.22 | 0.11 / 0.19 |
| Host response write to browser read | 0.35 / 0.58 | 0.32 / 0.52 |
| WebCodecs decode | 1.40 / 2.00 | 1.30 / 1.70 |
| Capture to decoded picture | 11.99 / 15.31 | 10.89 / 12.85 |
| Decoded picture to canvas draw completion | 20.50 / 36.00 | 23.50 / 26.10 |

The emulator now converts directly into pooled video-range NV12 with Accelerate on the capture thread. Parallel conversion took 23.87% of one core in a separate trial. Full-range NV12 took 2.50 ms to decode at the median in the single-thread trial. The selected path used 11.63% of one core and 56.2 MiB peak resident memory versus 10.27% and 69.5 MiB for BGRA. The source ran at 60.001 and 59.255 fps respectively. The Host dispatched and queued each NV12 packet in under 0.03 ms at the median. Browser reads reached the decoder within 0.10 ms at p95. Refresh timing still accounts for much of the delay.

## Refresh timing and recovery

One callback ran 6.6 ms after its frame timestamp. A decoded picture expired after 38.6 ms. The viewer now compensates for at most 4.17 ms of callback delay while playback continues. After two frame intervals without drawing, the usual expiry applies. If a working stream breaks, the viewer tries video once after three seconds of fresh, idle fallback display. Two forced interruptions confirmed automatic recovery followed by a usable image preview until manual resume. Neither triggered an input.

Each H5 run below used uninstrumented macOS helper and Host code for 120 seconds and crossed two lease renewals. Counts include the initial picture with a capture timestamp. Rates count changes over the same elapsed time. Delays use local clock correction.

| Run | Source → canvas fps | Shown / drawn | Missing | Repeats | Capture to sample, median / p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Mixed input | 59.760 → 59.727 | 7168 / 7172 | 4 | 33 | 36.15 / 38.86 |
| Scrolling | 59.110 → 59.052 | 7086 / 7093 | 7 | 114 | 29.93 / 44.81 |
| Mixed repeat | 58.427 → 58.211 | 6986 / 7012 | 26 | 215 | 26.36 / 42.44 |
| Scroll repeat | 59.612 → 59.595 | 7152 / 7154 | 2 | 49 | 28.76 / 45.95 |

Of 28,431 app pictures, 28,392 reached the canvas. Android explicitly dropped 23. The shared surface showed 15 others that did not reach the decoder. One picture was missing after decoder submission. Starting with the first readable marker, 13 of 14 non-overlapping 600-refresh windows near 60 source fps showed a new consecutive number every refresh. An earlier pressure trial lost video and timed out during input. Its partial record is excluded.

The two mixed runs used 20 events per kind. Median / p95 in ms ranged from 123 / 129 to 139 / 180 for taps, 190 / 240 to 224 / 288 for drags and 124 / 157 to 154 / 174 for letters. System load varied. Next, trace missing submissions under contention, check real display timing in packaged Desktop and repeat input with a physical trackpad.

## Capture scheduling

The first VideoToolbox submission blocked the capture loop for up to 57.7 ms in a set of short trials. Capture and submission now run on separate threads with space for one pending picture. The reader checks more frequently near a regular 60 Hz update and backs off during idle periods. In instrumented short trials, the median / p95 delay from publication to detection was 0.62 / 1.21 ms before and 0.31 / 0.58 ms after. Load and startup times varied.

The following 120-second H5 runs used the uninstrumented helper with the same Android 36 probe. The fourth run also recorded browser reads. Each covered at least two lease renewals. Latency covers the first sample of each new picture. Repeated samples are counted separately.

| Run | Source → canvas (fps) | Sampled / drawn | Missing | Repeated | Capture to sample median / p95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Scroll under load | 55.136 → 54.828 | 6580 / 6617 | 37 | 617 | 36.58 / 39.50 |
| Mixed input | 58.694 → 58.602 | 7033 / 7044 | 11 | 163 | 33.70 / 46.42 |
| Scroll repeat | 58.619 → 58.477 | 7018 / 7035 | 17 | 177 | 27.46 / 44.11 |
| Scroll with read timing | 55.861 → 55.653 | 6679 / 6704 | 25 | 522 | 34.42 / 37.79 |

Across these runs, Android dropped 54 pictures. One picture reported as presented on time was absent from the observed shared publications. Another 8 went missing before decoder submission and 27 after decoding. The longest sequence spanned 3,050 consecutive refresh intervals. In the first run there was a 368 ms gap in decoder submissions. Thirteen decoded pictures in the subsequent burst never reached the canvas. The oldest picture sampled during a hold was 393 ms old. In the fourth run, 6,686 complete packets matched a browser read. Time from read to decoder submission was 0.10 ms at p95. This measurement does not locate the earlier stall. Sustained 60 fps remains open. Next, correlate helper writes with Host dispatch and browser reads under contention, then check physical presentation and input timing on Desktop.

## Packet ownership and recovery

An instrumented Android 36 run showed a 491 ms gap between decoder submissions. One packet spent 486 ms between the Host response write and the Vite proxy write. The proxy event loop also went 492 ms without a timer sample. This localizes one development run. The earlier 368 ms gap remains unattributed.

The Host and SDK now reuse a validated whole packet when it owns the entire buffer. A separate browser check found that 1,226 of 1,230 decoder submissions used the original fetch buffer. Fragmented or batched reads still produce independent, transferable packets. During playback the renderer uses capture timing to recognize brief decoder jitter. After queue overflow it paints the newest available output at the next refresh.

Each row covers 120 seconds and at least two renewals in the production Web build served by the Host on macOS. The same 1080 × 2400 emulator workload ran in a 1440 × 813 headless browser. The rates count changes in the visible sequence number. Sampling a canvas does not measure physical display presentation.

| Scenario | Source → canvas (fps) | Seen / drawn | Missed | Repeats | Capture to sample, median / P95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Scroll | 58.444 → 58.310 | 6995 / 7011 | 16 | 203 | 29.86 / 45.14 |
| Mixed input | 59.977 → 59.969 | 7197 / 7198 | 1 | 4 | 40.37 / 42.99 |
| Scroll repeat | 59.877 → 59.877 | 7186 / 7186 | 0 | 15 | 33.62 / 37.11 |

The canvas showed 21,378 of 21,395 application pictures. Of the 17 missing pictures, Android dropped 12. One went missing before decoder submission and 4 after submission. The longest run of consecutive changes lasted 96.10 seconds (5,766 refresh intervals). All 25 non-overlapping windows of 600 refresh intervals with a source rate within 0.05 fps of 60 showed a new consecutive picture every refresh. In 20 trials each, median / P95 feedback times in milliseconds for tap, drag and typing were 122 / 123, 173 / 194, 107 / 123.

Two further 120-second runs disabled Android tracing, CPU sampling and the second shared surface reader. The marker sequence alone cannot locate a missing picture.

| Viewport | Canvas (fps) | Seen | Skipped markers | Repeats | Capture to sample, median / P95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1440 × 813 | 59.994 | 7199 | 1 | 1 | 27.68 / 29.82 |
| 1440 × 900 | 57.319 | 6880 | 10 | 322 | 34.27 / 37.85 |

In three controlled 490 ms read interruptions, the first paint after the read resumed still showed an old picture. A picture less than 50 ms old appeared after 32, 28 and 30 ms respectively.

The production runs used a different delivery path and host load varied. They cannot isolate the gain from buffer reuse. Keep M9 open until repeated runs sustain 60 distinct pictures per second. Check presentation and input on packaged Desktop and repeat under contention.

## First picture after a stall

Each trial delayed one video read on the same Android 36 emulator and production Web viewer, then let the stream run normally. Canvas pixels identified distinct pictures. Arrows show results before and after the change. Age runs from capture to sampling. Wait runs from release of the read. For this test a fresh picture was less than 50 ms old. Times are in milliseconds.

| Hold | Trials | Fresh first pictures | Median first age | Median wait for change | Median wait for fresh | Longest wait for fresh |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 490 | 12 | 0 → 12 | 336.9 → 27.6 | 15.4 → 36.8 | 33.1 → 36.8 | 61.2 → 44.2 |
| 120 | 8 | 5 → 8 | 22.6 → 28.5 | 13.9 → 23.3 | 17.3 → 23.3 | 60.8 → 25.5 |

The decoder keeps processing references and gets up to two frame intervals to catch up. Both groups took longer to show the first change and had a shorter worst wait for a fresh picture. Median age of the first picture increased after short holds.

Each subsequent run used a 1440 × 900 headless browser and 1080 × 2400 application for 120 seconds across at least two renewals. Rates count changes in the sequence number read from the canvas.

| Run | App → canvas (fps) | Seen / drawn | Missed | Repeats | Median / P95 age (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Scroll | 52.669 → 52.561 | 6308 / 6321 | 13 | 891 | 38.08 / 40.13 |
| Mixed input | 59.869 → 59.860 | 7184 / 7185 | 1 | 17 | 35.51 / 37.86 |
| Reduced tracing | 59.886 → 59.886 | 7187 / 7187 | 0 | 14 | 29.83 / 32.70 |

The last run omitted Android tracing, the extra surface reader and CPU sampling. Its app count comes from marker deltas. In 281 of 357 full seconds starting at each run’s first valid sample, all 60 samples advanced by one. The longest uninterrupted run lasted 68.38 seconds. Across 20 trials each, median / P95 feedback times in milliseconds for tap, drag and typing were 106 / 124, 157 / 191, 106 / 120 respectively.

A refresh near a one-second boundary can give adjacent seconds 59 and 61 changes. Grouping the two traced runs by 600 refresh intervals gave 23 windows. All 10 windows whose source rate was within 0.05 fps of 60 advanced by one picture every refresh. Of 14 pictures missed across both runs, Android dropped 6, the independent surface reader did not see 2, 2 went missing before decode submission and 4 were decoded but absent from the samples.

In the two traced runs, median decode times were 1.7 and 1.3 ms. Median waits from decoder output to draw were 25.0 and 24.3 ms. M9 remains open. Test whether shorter waits preserve the same picture counts without extra repeats, investigate slowdowns in the emulator app separately and check presentation timing on packaged Desktop.

## Duplicate pictures and packaged Desktop

The emulator sometimes publishes identical pixels with a new timestamp. In a 35-second sample, 28 of 1,560 publications repeated the entire BGRA buffer. The macOS encoder now checks the owned buffer before submitting it to VideoToolbox. Recovery and viewer keyframes bypass the check.

Two runs per build used a controlled 1080 × 2400 source at 60 Hz and decoded the resulting H.264 to check picture numbers. Both runs gave the counts below. The stationary segment requested two keyframes.

| Publications | Distinct pictures | Encoded before → after | Missing after |
| --- | ---: | ---: | ---: |
| 600 in identical pairs | 300 | 600 → 300 | 0 |
| 240 identical | 1 | 240 → 3 | 0 |
| 600 changing | 600 | 600 → 600 | 0 |

The stationary segment also produced two heartbeats in each new run. For continuous motion, P95 from publication to the local pipe reader was 8.81 and 7.93 ms before the change and 9.64 and 8.96 ms after it. The reduction in redundant encoding came with a small increase in observed tail latency.

The packaged helper also received a 120-second stream with a changing stripe on an otherwise static surface. All 7,200 decoded numbers matched their publications, including two forced keyframes. Throughput averaged 59.997 fps. P95 to the pipe reader was 12.12 ms and the P95 arrival gap was 24 ms. This isolates native throughput from application drawing, transport to the viewer and display.

We also tested a locally packaged macOS Desktop build with an instrumented launch entry, an Android 36 emulator and a 1440 × 900 window on a 120 Hz display. Each 120-second run sampled a scrolling app's picture numbers from the canvas. Each had two overlapping keyframe handoffs with no backward timestamps. A repeat below means another sampled draw with the same number. Refreshes with no draw are excluded.

| Run | App → canvas (fps) | Skipped numbers | Repeated draws | Capture to sample median / P95 (ms) |
| --- | ---: | ---: | ---: | ---: |
| Before 1 | 46.426 → 45.542 | 106 | 60 | 23.49 / 32.14 |
| Before 2 | 28.995 → 28.345 | 78 | 340 | 24.18 / 40.24 |
| Before 3 | 41.585 → 40.643 | 113 | 104 | 24.66 / 34.74 |
| After | 40.281 → 39.647 | 76 | 1 | 23.60 / 36.45 |

Load varied. The new run sampled 4,756 of 4,832 picture numbers and the P95 gap between changes was 58.7 ms. Two short trials with the canvas hidden kept app drawing above 58 fps. Reducing canvas size, disabling blur and routing frames through a video element did not reach the target. M9 remains open. Next, isolate the load from visible window composition and verify presentation timing on a 60 Hz display. Canvas sampling does not measure physical scanout.

## Window composition and safe startup

On a Mac with a 120 Hz external display, a guest ANGLE emulator exited when shared readback started. The Host now checks the graphics backend with the first display query. The same Android 36 device stayed live on image preview with guest ANGLE. The default backend opened the 1080 × 2400 video canvas.

At 120 Hz, the compositor sometimes reported the same presentation time for two consecutive paints. When one fresh frame arrives early, the viewer can wait one refresh. Input, rotation and backlog bypass that wait. The window, blur and opacity stayed unchanged.

| Packaged Desktop, 120 s of scrolling | Source → distinct canvas fps | Missed numbers | Capture to canvas median / P95 (ms) | Change interval P95 (ms) |
| --- | --- | ---: | --- | ---: |
| Earlier | 52.29 → 51.96 | 39 | 22.2 / 30.5 | 34.1 |
| With pacing | 58.05 → 57.92 | 16 | 24.7 / 28.2 | 25.0 |
| With pacing and macOS capture activity | 51.35 → 50.93 | 51 | 23.5 / 30.6 | 35.0 |

Host load and source rates differed. In the paced run, neither overlapping keyframe sequence lost a number within one second on either side. A separate 60 Hz numbered source isolated the renderer from Android. In two 25-second traces without pixel reads, repeated presentation times fell from 62 to 9. With pixel reads, they rose from 11 to 67 over the matched ranges. Matching a paint to a nearby compositor report estimates timing only. It cannot establish physical scanout.

The encoder now requests latency-sensitive scheduling while capturing. Two helpers read the same publications in two trials with their launch order reversed. Both received all 1,800 numbers each time. Median arrival time fell from 13.91 to 12.16 ms and from 15.07 to 12.27 ms. P95 stayed near 17.4 ms.

In the first 120-second controlled trace, 290 of 7,194 publications were missing before decoder submission. A later run with the activity had a lighter host load. All 7,194 numbers decoded, 7,187 reached the draw call and 7,053 had separate matched presentation times. This does not isolate the effect of the activity. On the emulator the last 120-second run sampled 6,109 of 6,160 numbers. Neither renewal lost a number in the surrounding two seconds. A separate 30-second trace without pixel reads still drew only 53.84 fps.

## Retest on a 60 Hz Mac display

The local Desktop package ran in a 1440 × 900 background window with a 1080 × 2400 stream. Each 120-second run below crossed two keyframe handoffs. The [trace query](../../../scripts/device-video-presentation.sql) follows each marked draw through its Chromium surface and display swap. It requires matching presentation times for both. The last column measures elapsed time from publication to that report. The window could be partially covered. These results do not measure physical scanout.

| Source | Source fps | IDs in range | Submitted / decoded | Drawn | Distinct report times | Report fps | Age P50 / P95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Android 36, scroll 1 | 56.20 | 6,736 | 6,704 | 6,703 | 6,689 | 55.81 | 58.21 / 59.83 |
| Android 36, scroll 2 | 57.42 | 6,882 | 6,865 | 6,863 | 6,851 | 57.16 | 53.89 / 55.98 |
| Numbered source 1 | 60.00 | 7,202 | 7,202 | 7,201 | 7,198 | 59.96 | 58.28 / 62.46 |
| Numbered source 2 | 60.00 | 7,204 | 7,169 | 7,159 | 7,152 | 59.57 | 56.34 / 61.07 |
| Numbered source 3 | 60.00 | 7,202 | 7,153 | 7,134 | 7,130 | 59.40 | 56.47 / 60.39 |

Counts use the same trimmed range within each run. Rates count changes. The Android observer missed four publications per run, so the counts include only confirmed IDs. Android reported 26 and 15 dropped frames. Without the viewer, the Host received all 1,601 IDs over 26.67 seconds. With the viewer but without either system trace, the app still advanced at 56.53 fps.

The controlled source replaced Android drawing with a changing stripe in the same shared buffer format. Its average was 60 Hz but some publications were less than 1 ms apart. The longest uninterrupted sequence covered 5,604 refresh intervals (93.4 seconds). The other two runs lost 35 and 49 IDs before decoder submission. Synchronous pixel checks were kept separate. In a 25-second Android trial with readback, 76 draws shared a report time with another draw.

## Binary pipe

Raising capture thread priority gave no consistent improvement in four paired trials. We kept the existing scheduling policy. The macOS helper now writes each header and payload together without passing video bytes through a line buffer. A short write resumes at the first unsent byte. The wire format stays the same.

Two helpers read the same 1080 × 2400 numbered source simultaneously. We reversed their order for the second trial of each pattern. Both delivered all 7,200 scored IDs after warmup. Buffer counts include startup, which varied. The moving pattern gave equal packet counts and total bytes for both helpers.

| Source | Packets requiring reassembly, before → after | Bytes copied, before → after |
| --- | --- | --- |
| Changing stripe | 11 / 3,935 → 0 / 3,867 | 1,817 → 0 |
| Moving pattern | 80 / 3,933 → 17 / 3,933 | 1,485,264 → 897,330 |

The parser reused more complete input buffers. Publication to pipe reader P95 varied from 16.61 to 17.19 ms before and 16.79 to 17.34 ms after. This test does not establish a latency reduction.

Two more 120-second runs used the rebuilt helper in the same Desktop package. Both retained every independently observed publication ID in the one second on each side of both handoffs. The Android run used a cold boot under higher host load. Nine publications escaped the second reader, so only confirmed IDs are counted.

| Source | Source fps | IDs in range | Submitted / decoded | Drawn | Distinct report times | Report fps | Age P50 / P95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Numbered source | 60.00 | 7,203 | 7,196 | 7,194 | 7,193 | 59.91 | 57.52 / 62.68 |
| Android 36, scroll | 52.20 | 6,255 | 6,204 | 6,204 | 6,187 | 51.63 | 57.71 / 59.63 |

With both system traces, the second reader and pixel sampling disabled, 7,201 animation callbacks in 120 seconds produced 6,425 video draws (53.54/s). Android logs measured 53.78 fps between markers. In the next Host-only sample the same emulator produced 1,600 IDs in 26.68 seconds (59.92 fps), all received. The workload changed between runs.

The controlled run missed seven IDs before decoder submission, two after decoding and one at composition.

## Capture timing and recovery

The [cadence check](../../../scripts/README.md#device-video-presentation) joins unwrapped picture IDs to compositor reports. It counts a shared presentation time once and records both the longest gap and the longest sequence of consecutive pictures at 60 Hz.

In a 120-second Android stress run, 7,166 animation callbacks yielded 2,683 video draws. The guest produced 22.84 fps and matched reports reached 22.10 fps after grouping near-simultaneous reports. The longest report gap was 683 ms. The guest also stalled with the viewer closed. Direct WebGPU texture import showed no consistent benefit in the short comparisons.

With a separate numbered source and a timing probe, the helper missed 72 of 7,204 publications before capture and rejected 90 overwritten copies. All 7,042 encoder submissions reached the decoder. The longest source gap was 707 ms, followed by closely spaced publications. A single buffer cannot recover overwritten pixels.

## Adaptive capture on macOS

When the emulator overwrites pixels during conversion, the helper discards that copy and lets Accelerate split the work for the next second. A full queue alone leaves serial conversion in place. In two trials with deliberately uneven publication times and reversed start order, the two versions read the same 3,600 IDs. Misses fell from 280 to 230 (17.9%). Median publication-to-pipe times fell from 14.33 to 9.65 ms and 14.10 to 9.28 ms. P95 changed from 16.20 to 16.06 ms and 15.68 to 15.90 ms.

Earlier measurements separated reports by exact timestamp. On this fixed 60 Hz display, some reports arrived just 1–4 µs apart. The updated check counts only the last draw within 5 µs of a group's first report and excludes ambiguous capture timestamps. Two independent counts agreed across 15 recordings. These results measure compositor feedback. Physical scanout remains unverified.

Each packaged Desktop run lasted 120 seconds at 1080 × 2400 and crossed at least two lease renewals. Rates use the common interval. The numbered source catches up after delays, so a 60 fps average can include long stalls. Age runs from publication to compositor feedback.

| Source | Source fps | Confirmed fps | Longest 60 Hz run (s) | Longest gap (ms) | Age P95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Numbered, higher load A | 60.00 | 48.57 | 5.05 | 400 | 93.40 |
| Numbered, higher load B | 60.00 | 36.05 | 0.93 | 483 | 108.99 |
| Numbered, lower load A | 60.00 | 57.67 | 22.65 | 167 | 71.74 |
| Numbered, lower load B | 60.00 | 58.58 | 23.47 | 117 | 70.27 |
| Android 36, scrolling | 33.89 | 32.67 | 0.55 | 300 | 68.99 |

In the lower-load runs, 352 of 450 missing matches were absent before decoder submission. All 39 pictures available for less than 2 ms were among them. A further 135 missing submissions had at least 16 ms before the next publication. Check capture scheduling and encoder backpressure together.

The first Android connection fell back before decoding a picture. The first timed attempt lost video and failed the final input check. After recovery the repeat had 118.17 seconds of aligned data. Of 4,006 app IDs, the independent reader saw 3,951 and confirmed reports covered 3,862. The two handoff windows retained 61/66 and 93/96 observed IDs within one second of each change.

**M9 remains open.** Investigate cold startup and stalls under load. Compare frame notifications with polling on the same workload. Check for overwritten pixels and missed IDs before changing the transport. Repeat the sustained 60 Hz test across loads and verify physical presentation separately.

## Startup and delivery across renewals

An accepted stream that misses the 6.5-second deadline for its first complete keyframe can now recover once. The viewer waits for a decoded preview and three uninterrupted seconds of fresh, idle playback. Input stays disabled during the switch until the new video paints. A second failure leaves the image preview in place. An unrelated request timeout does not trigger this retry.

On an isolated Android 36 emulator at 1080 × 2400, four alternating 34-second capture probes compared native screenshot notifications with polling. Both copied the pixels before reading two rows of frame IDs. Each notification run saw 2,042 distinct IDs. Each polling run saw 2,039 plus three repeats. Neither skipped an ID between its first and last observations. The longest gaps were 24–28 ms for notifications and 34–38 ms for polling. This single workload does not establish buffer ownership or justify switching transports.

Two further 124-second runs used the release helper, Host video source and SDK reader in one local harness. Offline H.264 decoding checked both ID rows against an independent observer of the emulator surface. The common spans exclude startup and shutdown. The latency column ends when the SDK receives the encoded frame.

| Run | App draws in common span | Observed IDs | Decoded IDs in common span | Capture to SDK p95 | Longest gap between distinct pictures at SDK |
| --- | ---: | ---: | ---: | ---: | ---: |
| A | 7,225 | 7,223 | 7,223 | 10.68 ms | 124.55 ms |
| B | 7,261 | 7,261 | 7,261 | 10.96 ms | 26.19 ms |

Android marked the two unobserved draws in A as dropped and late. All 480 observed IDs within one second either side of the four handoffs survived decoding. These runs bypassed HTTP and the desktop renderer. They measure delivery to the reader.

## Packaged Desktop with the release helper

A controlled Desktop test withheld the first complete keyframe after 17 bytes. The image preview became usable, then the viewer made one retry after three idle seconds. The old image remained visible while input was off. Input resumed when the new video painted.

Three 120-second runs used a scrolling Android 36 test app, a 1080 × 2400 stream and a 60 Hz Mac display. Each run covered two renewals. The table counts distinct IDs in the common observation window. Delay starts at the emulator publication timestamp and ends at the compositor report.

| Window | App draws | Observed IDs | Confirmed IDs | Confirmed fps | Longest 60 Hz run (s) | Max gap (ms) | Delay p95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 860 × 640 | 7,175 | 7,174 | 7,174 | 59.86 | 63.28 | 33.33 | 66.62 |
| 1440 × 900 A | 7,077 | 7,070 | 7,063 | 58.93 | 21.60 | 83.33 | 63.82 |
| 1440 × 900 B | 6,941 | 6,931 | 6,904 | 57.59 | 12.50 | 166.66 | 63.48 |

Of the 18 app IDs absent from the surface observations, Android marked 16 as dropped and two as late. All 21,175 observed IDs reached the canvas. Of those, 33 were superseded within a refresh and one had no unique report. All 720 observed IDs in the six handoff windows were confirmed.

A separate numbered fixture reached 59.90 fps at 860 × 640. At 1440 × 900, 3,987 of 6,843 draw marks lacked a unique match. Most fell between compositor frames. Treat this trace as inconclusive. The [cadence check](../../../scripts/README.md#device-video-presentation) now separates IDs without draw evidence, draws without unique reports and IDs superseded within the same refresh.

**M9 remains open.** Check Android scheduling under load and the timing of canvas draws relative to frame generation. Use per-picture presentation evidence to evaluate changes. Do not count repeated pixels or assume physical scanout from a compositor acknowledgement.

## Scheduling the next refresh

A trial that drew immediately after a pause reduced median decode-to-draw wait from about 8 ms to 0.2 ms. In two runs, the next draw arrived before the compositor generated a frame 38 times. A separate pixel check found only 57 of 62 first pictures after a pause. We rejected that approach.

A low-latency canvas now requests the next refresh after each paced draw. If no picture is ready the callback stops. To measure this change, record clocks at draw time. An independent animation loop in the observer can also schedule refreshes and conceal the cost of waiting for decoder output.

In four 28-second trials with a numbered source, the first and last trials used on-demand scheduling. The middle trials requested a callback after each draw. The [timing check](../../../scripts/README.md#device-video-presentation) measured P95 from draw to compositor report at 40.93, 24.30, 24.42 and 40.40 ms in that order. The first trial included longer stalls. A separate 120-second probe had 2,582 drawn IDs with no unique report. We cannot establish a presentation rate for that probe.

The packaged Desktop tests ran at 1080 × 2400 for 120 seconds each. The first four runs scrolled the same Android 36 emulator, with the previous build tested last. Host load varied, so these runs cannot isolate the effect of the change. A numbered source bypassed Android to test the release helper, transport and updated renderer. Delays start at canvas draw or source publication and end at compositor feedback.

| Build or source | Window | Source fps | Confirmed fps | Longest 60 Hz run (s) | Draw P95 (ms) | Publication P95 (ms) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Updated | 1440 × 900 A | 56.51 | 56.10 | 25.42 | 24.51 | 57.60 |
| Updated | 860 × 640 | 58.63 | 58.52 | 29.25 | 24.62 | 57.00 |
| Updated | 1440 × 900 B | 52.65 | 52.02 | 20.13 | 24.54 | 59.36 |
| Previous | 1440 × 900 | 39.01 | 37.03 | 4.47 | 35.62 | 59.27 |
| Numbered | 860 × 640 | 60.00 | 56.70 | 11.43 | 24.11 | 65.17 |
| Numbered | 1440 × 900 | 60.00 | 45.65 | 4.35 | 24.41 | 80.37 |

In the three updated Android runs, 20,063 of 20,069 observed IDs reached the canvas. The compositor confirmed 19,970. Another 67 were superseded on the same refresh and 26 lacked a unique report. The one-second windows on either side of six renewals contained 710 observed IDs and 709 confirmations. The first run had a gap of 459 ms between guest draws.

The numbered source caught up after stalls. In the narrow window it averaged 60 publications per second but had a 146 ms gap. Of the 295 IDs missing before decoder submission, 91 were replaced within 4 ms and 112 remained available for at least 16 ms. Correlate capture, encode and write times to locate the latter losses.

**M9 remains open.** Investigate guest draw stalls and pictures superseded within a refresh. Verify physical scanout and input latency separately.

## Catching late publications

A numbered 1080 × 2400 source drove the macOS helper directly. Each trial warmed up for six seconds. Two processes read the same source in two 26-second trials per comparison, reversing the launch order for the second trial. The stress case delayed one in twelve frames by 12.2 to 15.5 ms without rescheduling its successor. The last trial ran the updated helper alone for 120 seconds. Latency runs from publication to reading the encoded packet, in milliseconds. CPU is a percentage of one core. Wakeups count process interrupt wakeups per second.

| Input and build | Version | Received / published | Missing | Median | P95 | CPU % | Wakeups |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Steady, instrumented | Previous | 3120 / 3120 | 0 | 13.13 | 15.30 | 11.05 | 656 |
| Steady, instrumented | Updated | 3120 / 3120 | 0 | 10.23 | 15.21 | 11.08 | 658 |
| Late frames, instrumented | Previous | 3059 / 3120 | 61 | 10.65 | 19.26 | 20.66 | 759 |
| Late frames, instrumented | Updated | 3087 / 3120 | 33 | 13.63 | 18.88 | 17.60 | 876 |
| Late frames, release | Previous | 2901 / 3120 | 219 | 14.76 | 28.99 | 19.91 | 586 |
| Late frames, release | Updated | 2900 / 3120 | 220 | 14.60 | 28.54 | 19.43 | 674 |
| Steady, release | Updated | 6977 / 7200 | 223 | 9.97 | 26.66 | 15.65 | 594 |

In the instrumented stress trials, P95 time to detect a late publication dropped from 1.28 to 0.60 ms. Copying a full snapshot first increased latency. Polling faster during regular motion increased wakeups. The update checks more often only when a picture is overdue after a regular interval.

Load was higher in the release comparisons. Among pictures held for less than 6 ms, losses fell from 110 to 99. Losses among longer publications rose from 109 to 121. Overall throughput was close between versions. Native packet counts cannot establish sustained 60 fps presentation on Desktop.

In the 120-second run the first 1,800 publications all arrived. The final 40 seconds accounted for 199 of the 223 missing IDs. Across the run, 100 missing pictures had remained available for at least 16 ms. Two markers in each of the 14,191 packets from the release trials, including warmup, matched their publication IDs after decoding.

Two separate experiments under heavier load compared the previous polling policy with shorter sleeps plus early parallel conversion. Among 585 pictures missed by the previous policy despite at least 16 ms of availability, 421 were overwritten during conversion, 163 were never observed and one encountered a full queue. The experimental combination missed 619 such pictures. We retained the existing conversion policy.

In these experiments three pictures had markers inconsistent with the timestamp. Two contained parts of adjacent frames. The fixture writes pixels before advancing the header. Checking that header twice can detect a completed update, but cannot rule out an update still in progress. Investigate producer synchronization and scheduling under load before increasing polling further.

## Desktop after the capture change

The local package ran twice on the same 60 Hz Mac display for 120 seconds each. A test adapter supplied a controlled 1080 × 2400 numbered source in place of the Android guest. Counts use the common source and compositor interval. Age runs from publication to compositor feedback. Ages and gaps are milliseconds. Renewals show confirmed versus published counts in the second before and after each renewal.

| Window | Published | Submitted | Decoded | Drawn | Confirmed | Confirmed fps | Longest 60 Hz run (s) | P95 age | Max source gap | Renewals |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1440 × 900 | 7204 | 6483 | 6483 | 6401 | 6304 | 52.50 | 6.63 | 77.51 | 342.33 | 120/120, 105/120 |
| 860 × 640 | 7203 | 6994 | 6994 | 6958 | 6925 | 57.68 | 9.93 | 62.26 | 208.57 | 110/120, 117/120 |

Of 1178 unconfirmed pictures across both trials, 930 were never submitted for decoding, 0 were submitted without a decoded frame, 118 were decoded without a draw, 124 were superseded within a refresh and 6 lacked a unique report. The source caught up after stalls, masking these gaps in the average. Neither trial established sustained 60 fps. Physical scanout remains unmeasured.

## Shared frame publication and keyframe recovery

Android Emulator's `VideoFrameSharer::frameAvailable` writes pixels, the frame number and then the timestamp. The reference is the Android Open Source Project's `platform/external/qemu`, file `VideoFrameSharer.cpp`, Git blob `6ac4828299f47bc6ff62531bcdc18aa38754c2c0`. The test producer follows this order. The installed binary may differ.

Two release helpers read the same 1080 × 2400 buffer. We reversed launch order for the second run of each case. After six seconds of warmup, each run scheduled 720 pictures in 12 seconds. Every twelfth picture widened one race. Offline H.264 decoding checked two 12-bit markers at different heights against each capture time. The counts describe deliberately induced races.

| Case | Previous errors | Current errors | Distinct IDs with a correct picture, previous → current |
| --- | ---: | ---: | ---: |
| Wait 5.4 ms between the frame number and timestamp | 120 wrong timestamps | 0 | 1320 → 1440 of 1440 |
| Request a keyframe between marker writes 8.2 ms apart | 120 mixed pictures | 0 | 1439 → 1439 of 1440 |

Both helpers missed the same publication that lasted 1.84 ms. All 120 recovery requests received intact keyframes from the current helper. The reader waits for both header fields to change. Between publications it reuses an owned picture. A producer can still overwrite pixels before updating the header, especially when the reader has missed a publication. Two markers cannot detect every partial write.

In a separate pause, the helper returned a keyframe with its original capture time in 10.45 ms. Heartbeats arrived 1.00 and 2.01 seconds after the request. The first resumed picture arrived in 15.77 ms. All 420 scored IDs matched. These timings end at the binary pipe reader.

Two 17-second runs per launch order pair also tested ordinary motion and periodic late publications without the two forced races. Both versions delivered all 2040 IDs on the regular schedule. With every twelfth update delayed by 12.2–15.5 ms, the previous helper delivered 2018 of 2040 and the current helper delivered 2019. All missing IDs lasted less than 6 ms. Neither version had a marker error in these runs. Publication-to-reader P95 went from 16.79 to 16.86 ms on the regular schedule and from 18.13 to 18.51 ms with delayed updates. The two helpers shared hardware. These comparisons show a correctness improvement in the race tests and provide no evidence of faster encoding.

## Android 36 after the publication change

The release helper ran in a local desktop package on a Mac with a 60 Hz display. The 1080 × 2400 emulator ran a scrolling app. Each 120-second trace covered two renewals. We counted distinct IDs over the time shared by the emulator and compositor records. A refresh credits only its final picture. No screenshots or canvas reads ran during these intervals. Latency ends at the compositor report.

| Window | App draws | Published IDs | Submitted | Decoded | Drawn | Confirmed | Confirmed fps | Longest 60 Hz run (s) | P95 age (ms) | Max source gap (ms) | Renewals |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1440 × 900 | 7046 | 7042 | 7042 | 7042 | 7042 | 7027 | 58.631 | 49.02 | 58.86 | 121.01 | 119/119, 99/100 |
| 860 × 640 | 6610 | 6596 | 6590 | 6590 | 6588 | 6559 | 54.725 | 27.67 | 58.03 | 324.52 | 121/121, 89/91 |

Of the 52 published IDs without confirmation, 6 lacked a matching decode submission, 2 had no draw, 32 were superseded within one refresh and 12 lacked a unique report. Every submitted ID was decoded. The watcher missed two publications in each run. Reported timings and missing IDs cannot establish the cause of a particular stall. Load varied and the emulator supplied only 58.756 and 55.034 distinct IDs per second. Physical scanout remains unmeasured.

Returning to the launcher and reopening the scrolling app kept the same decoder. Two overlapping keyframes during a still interval were decoded without repainting. Later the app slowed to about 8 fps under load. The viewer exhausted its one retry and stayed on screenshots. This prompted a separate recovery change after these measurements.

## Recovery under load

The viewer now makes up to two attempts after the first keyframe times out or a previously painted stream stops. The fallback must be current and idle for 3 seconds, then 30 seconds before the last attempt. A minute of playback after first paint restores both attempts. An image heartbeat can confirm only the image. On switching to video, input waits for a new canvas paint.

In a rebuilt local desktop package, a test adapter delivered only 17 bytes of each of the first two video responses. The viewer kept the fallback actionable for 3.004 and 30.006 seconds and resumed video on the third connection. The first two decoders received no complete pictures. During a subsequent 120-second trace at 1440 × 900 the same video connection remained usable across two renewals.

The controlled producer published 7201 IDs, averaging 60 fps with a 297.16 ms maximum gap. The viewer submitted and decoded 6050 IDs, drew 5936 and received 5767 distinct confirmations (48.05 fps). The longest uninterrupted 60 Hz interval was 6.12 seconds. Publication to confirmation took 60.30 ms at the median and 84.72 ms at P95. Of 1151 IDs missing before decode submission, 300 lasted less than 6 ms, 333 lasted from 6 to under 16 ms and 518 lasted at least 16 ms. Catch-up bursts explain only part of the loss. Neither a high average source rate nor a successful reconnect establishes sustained 60 fps.

## Full-window cadence and latency after one missed refresh

Run the [cadence check](../../../scripts/README.md#device-video-presentation) with `--require-60hz` on the full common interval. It requires at least 7,200 consecutive refresh intervals with adjacent IDs, complete unambiguous reports and less than one interval of cumulative timing variation at the source. Keep the report when it fails. Inspect both lease renewals separately. A successful sample establishes compositor cadence for that run only.

A controlled 1080 × 2400 source published a numbered pattern through the emulator memory layout. Packaged Desktop ran on a fixed 60 Hz Mac display. The first trial used a diagnostic build of the native helper. The next two used the release helper with the same renderer. Each trial covered 7,202 distinct pictures, two renewals and at least 120 seconds. Every ID reached the compositor. Sampling added no animation loop or synchronous pixel reads. Latencies are in milliseconds.

| Helper and window | Longest 60 Hz run (s) | Maximum report gap | Draw to report P95 | Publication to report P50 / P95 | Check |
| --- | ---: | ---: | ---: | ---: | --- |
| Diagnostic, 1440 × 900 | 120.02 | 16.668 | 24.39 | 61.01 / 61.46 | Pass |
| Release, 1440 × 900 | 88.05 | 33.333 | 24.10 | 42.71 / 59.02 | One interruption |
| Release, 860 × 640 | 120.02 | 16.668 | 41.28 | 74.98 / 75.43 | Pass |

In the wide release run, adjacent publications were 17.120 ms apart at the interruption. The later picture took 20.94 ms to reach decoder submission. The draws were 33.674 ms apart. Across the 5,284 earlier pictures and 1,917 later pictures the median time from publication to submission changed from 9.57 to 9.75 ms. The median delay from decode output to draw completion changed from 8.9 to 25.1 ms. The median time to confirmation rose from 42.59 to 58.88 ms. Once an interval is lost, a fixed 60 Hz display has no spare refresh to recover the delay while preserving every picture from a continuous 60 Hz source.

The diagnostic run kept per-picture events in memory. Publication to native write completion took 10.25 ms at P95, including the hardware encoder callback. Write completion to decoder submission took 0.49 ms, decoding 1.90 ms and decode output to draw completion 28.60 ms at P95. These percentiles refer to different samples and cannot be added.

Replaying 30 seconds of previous publication timing targets twice at lower load did not reproduce the earlier loss of long-held pictures. The adaptive and single-threaded readers each received 3,452 of 3,600 IDs. For each reader, 142 were unseen and six were overwritten during capture. Neither missed an ID available for at least 16 ms. Offline decoding found no mismatch between the two sampled rows and the expected ID. Timing targets cannot reproduce the original scheduling pressure. The earlier 518 omissions remain unattributed.

## Android 36 after the recovery change

The same packaged viewer displayed a scrolling Android 36 app at 1080 × 2400. Each run crossed two lease renewals. Count distinct IDs in the interval common to the emulator and display traces. Confirmation stops at the compositor. The first two rows used the release helper. The third used the diagnostic helper. The system load varied.

| Window | Sample (s) | App draws | Observed IDs | Submitted, decoded and drawn | Confirmed | Source / confirmed fps | Longest 60 Hz (s) | Publication to confirmation P95 (ms) | Renewals |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1440 × 900 | 119.82 | 6881 | 6866 | 6862 | 6840 | 57.296 / 57.079 | 33.90 | 55.87 | 121/121, 116/116 |
| 860 × 640 | 120.82 | 7192 | 7192 | 7192 | 7189 | 59.520 / 59.495 | 55.28 | 52.93 | 120/120, 121/121 |
| 1440 × 900 with probe | 120.81 | 7059 | 7050 | 7048 | 7023 | 58.350 / 58.126 | 12.32 | 66.69 | 119/119, 118/118 |

In the wide release run four IDs lacked a matching submission, 20 were superseded on the same refresh and two lacked unique reports. All three losses in the smaller release run were superseded draws. Maximum publication gaps reached 90.80 and 82.27 ms. An earlier smaller trial drew all 7,189 observed IDs but the trace could not uniquely link any to display reports. We excluded that trial from the table, verified the links in a short sample and recorded a new 121-second trace.

In the diagnostic run two IDs with no matching submission were available for 8.469 and 30.025 ms. Both reached the reader and finished conversion within 1.16 ms. The duplicate check found the same visible pixels as the preceding buffer. In each case the previous publication, just 1.326 or 1.248 ms earlier, had reached the compositor but was missing from the independent source sample. Its ID remains unknown. We kept both unmatched IDs in the loss count. A missing timestamp match alone cannot locate a capture failure.

## Verifying missed pictures in the native reader

On a separate Android 36 emulator at 1440 × 900, the diagnostic helper read 12 marker bits from each of two rows in the converted buffer before checking for duplicates. All 6,756 samples matched the independently observed IDs in both rows. The 13 suppressed duplicates all carried the previous ID. Marker reads and the first timestamp record took 18.58 µs at the median and 36 µs at P95. The two earlier cases with unknown preceding IDs did not recur.

Three of 6,746 distinct observed pictures lacked a decoder submission. Two were overwritten during conversion after 7.219 and 11.717 ms. The third remained available for 37.640 ms while the capture thread took 124.160 ms to return from a requested 0.850 ms sleep. This identifies a missed sampling opportunity. It does not explain what delayed the thread. The compositor confirmed 6,660 pictures at 55.117 fps.

With the release helper restored on the same running emulator, 7,076 observed IDs yielded 7,075 submissions, decodes and draws. The compositor confirmed 7,056 pictures, or 58.394 fps from a 58.560 fps source. P95 was 58.80 ms. The longest uninterrupted 60 Hz run was 15.47 seconds. Around the two successful renewals, 119 of 119 and 103 of 105 pictures were confirmed. Each trial covered 120.82 seconds. Load varied, so this comparison cannot isolate the probe's cost.

**M9 stays open.** Compare capture wake delays, publication gaps and shared refreshes under comparable load. Verify input feedback and physical scanout independently.

## Interruptible capture waits

The macOS reader now checks the emulator’s publication interval and the time between its own observations. Both must be 13–20 ms for the reader to predict the next update. A reader catching up after a stall can see two normally spaced publications only milliseconds apart. In that case it keeps polling. Keyframe requests and control pipe closure interrupt longer waits.

Two release helpers read the same 1080 × 2400 source, reversing launch order in the second trial. Each build returned all 80 keyframes requested on a static picture. P95 time from request to the pipe reader fell from 16.033 to 10.012 ms and from 15.958 to 9.376 ms. Both builds delivered two heartbeats in each final pause.

Each moving trial excluded six seconds of warmup. CPU and interrupt wakeups were sampled over the following 16 seconds for regular and burst motion and 28 seconds for replay. Two rows of markers matched the expected ID in all 9,824 decoded pictures per build, including warmup.

| Pattern | Received before → after | Interrupt wakeups/s before → after | CPU, % of one core before → after | Publication to pipe P95 in ms before → after |
| --- | --- | --- | --- | --- |
| Regular, 2 × 1,080 | 2,160 → 2,160 | 638 → 419, 638 → 417 | 20.13 → 20.72, 19.48 → 20.06 | 16.91 → 16.88, 16.69 → 16.74 |
| Bursts, 2 × 1,080 | 2,135 → 2,134 | 877 → 668, 879 → 669 | 24.05 → 24.65, 26.14 → 26.73 | 18.34 → 19.41, 19.01 → 19.12 |
| Android interval replay, 2 × 1,800 | 3,447 → 3,448 | 835 → 690, 844 → 677 | 22.58 → 23.52, 23.51 → 23.57 | 17.50 → 17.46, 17.39 → 17.46 |

The burst source delayed one publication every twelve frames by 12.2–15.5 ms. During replay, every missing picture was replaced within 3.728 ms. The reader woke less often but used slightly more CPU. Motion P95 varied with the trial. The pipe measurements include concurrent encoder load and exclude Desktop decoding and presentation.

## Desktop with interruptible capture

The ad-hoc packaged Desktop used the updated release helper, a 60 Hz display and a 1080 × 2400 video stream. The test observer added no animation loop or pixel readback during scoring. Publication and display traces share only part of each 121-second recording. The last column counts confirmations over observed pictures within one second on either side of each renewal keyframe, clipped at the sample boundaries. Every renewal returned HTTP 200. The last renewal in the controlled narrow run occurred near the end.

| Source and window | Seconds | Observed IDs | Submitted / decoded / drawn | Confirmed | Source / confirmed fps | Longest 60 Hz (s) | Publication to report P95 (ms) | Confirmed around renewals |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- |
| Controlled 1440 × 900 | 121.03 | 7263 | 7263 / 7263 / 7263 | 7262 | 60.000 / 59.992 | 107.82 | 58.32 | 120/120, 120/120 |
| Controlled 860 × 640 | 121.03 | 7263 | 7263 / 7263 / 7263 | 7263 | 60.000 / 60.000 | 121.03 | 57.34 | 120/120, 120/120, 103/103 |
| Android 36 1440 × 900 | 120.77 | 6746 | 6745 / 6745 / 6745 | 6506 | 55.852 / 53.864 | 46.65 | 65.40 | 120/120, 81/102 |
| Android 36 860 × 640 | 120.83 | 6979 | 6979 / 6979 / 6979 | 6960 | 57.748 / 57.591 | 46.10 | 66.38 | 120/120, 105/105 |
| Android 36 retest 1440 × 900 | 120.84 | 7055 | 7055 / 7055 / 7055 | 7028 | 58.377 / 58.153 | 22.93 | 64.21 | 112/113, 118/118 |

With the release helper and a controlled 60 Hz source, both Desktop windows decoded and drew all 7,263 scored pictures over 121.03 seconds. The 860 × 640 window passed all 7,262 intervals. In the 1440 × 900 window the compositor confirmed 7,262 pictures. The longest uninterrupted run was 107.82 seconds.

At the single wide-window interruption, the two successive decode gaps were 16.3 and 17.5 ms. Draws were 23.446 and 11.654 ms apart. The first presentation gap reached 33.332 ms, and the next two reports were only 1 µs apart. Only the later picture counts. This locates an interruption after decode. It does not establish why the callback was late.

In the first wide Android run one observed ID lacked a matching submission and six draws lacked unique reports. Of the 233 pictures superseded on the same refresh, 230 were drawn 13–20 ms before their successors. Median time from the start of `Graphics.Pipeline.DrawAndSwap` to the display report was 37.22 ms for the earlier picture and 21.71 ms for its successor. Counting from `STEP_SUBMIT_COMPOSITOR_FRAME` instead gives 37.75 and 22.16 ms. The largest publication gap reached 169.23 ms between adjacent IDs whose guest draws were 43.99 ms apart. The longest gap between guest draws occurred elsewhere. In the smaller window all observed IDs were drawn. Two lacked a unique report and 17 were superseded.

Resizing back to 1440 × 900 on the same running emulator gave 7,028 confirmations from 7,055 observed pictures. All 7,055 were drawn. Two lacked unique reports and 25 were superseded. The largest publication gap was 117.58 ms. The two corresponding guest draws were 177.35 ms apart. The longest uninterrupted 60 Hz sequence was shorter despite a higher average rate. Load varied between trials, so the window size alone cannot account for the difference.

**M9 remains open.** Check guest drawing and publication separately from compositor submission and presentation. Repeat at comparable load and measure input response and physical scanout independently.

## Locating presentation delays

The [presentation query](../../../scripts/README.md#device-video-presentation) now records compositor submission, the start of draw and swap, and the corresponding wait for presentation. Reprocessing the preceding five traces reproduced every original CSV column, frame count and cadence decision. The earlier timing label conflated submission with the start of draw and swap. In the first Android wide run, the median wait after `WaitForPresentation` was 34.03 ms for the 233 superseded draws and 18.80 ms for their replacements.

We compared the release viewer’s 2D canvas, an identically placed 2D canvas and a bitmap renderer using `createImageBitmap` and `transferFromImageBitmap`. The two alternatives used a temporary overlay at full resolution. Six 24-second Android 36 samples ran in forward and reverse order. The first five confirmed every observed ID. The last confirmed 1,413 of 1,415. All three paths initially waited about 16 ms between compositor submission and the start of draw and swap. In the last two samples that median fell below 0.3 ms. The same 2D overlay measured 69.69 and 51.72 ms at P95 from publication to report. The bitmap path measured 69.47 and 68.86 ms. We kept the existing renderer. These short runs do not establish a consistent advantage for either presentation API.

On the same running Android 36 emulator, the 860 × 640 Desktop run passed the full 60 Hz check. A separate pass matched guest draw IDs 25,836 through 33,085 with their shared pixel markers, source timestamps, canvas draws and unique compositor reports in order. The 7,249 report intervals ranged from 16.666 to 16.668 ms. Source phase variation was 8.36 ms. Both renewals returned HTTP 200. Four additional reference keyframes were decoded at handoff and never painted. A final unpaired draw in the raw trace was 167.155 ms beyond the common sample. No draw in the scored interval was unmatched.

The observer measured the same 1080 × 2400 release path as before. There was no change to shipping playback between these runs. Each long run covers the common interval of the source and presentation traces, excluding 150 ms at either edge. Counts include distinct pictures only. Delays run from shared frame publication to compositor report. They exclude physical scanout.

| Desktop trial | Observed IDs | Drawn | Confirmed | Source / confirmed fps | Longest 60 Hz (s) | P95 (ms) | Confirmed around renewals |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1440 × 900 | 7199 | 7198 | 7197 | 59.578 / 59.562 | 69.50 | 67.16 | 110/110, 120/120 |
| 860 × 640 | 7250 | 7250 | 7250 | 60.000 / 60.000 | 120.82 | 50.02 | 120/120, 119/119 |
| 1440 × 900 retest | 7141 | 7141 | 7133 | 59.099 / 59.032 | 17.45 | 64.11 | 120/120, 120/120 |

In the first wide run, one ID had no matching draw and one was superseded. In the second, all observed IDs were drawn and eight were superseded. All six renewals succeeded. The renewal column counts confirmations over observed IDs in the second before and after each handoff.

We also counted guest draws in separate 121-second intervals on the Android clock, starting one second into each guest trace. The two wide runs had 18 and 45 gaps of at least two refresh periods. The narrow run and a final run after closing the viewer had none. The app alone drew 7,260 pictures in 120.98 seconds, with a maximum gap of 27.45 ms. These runs were sequential. The one-minute Mac load average fell from 6.15 to 3.07 during the app-only sample. The results cannot isolate the cost of a larger window.

**M9 remains open.** Repeat the Android runs under comparable load and correlate guest stalls with host scheduling and display waits. Verify input response and physical scanout separately.

## Reducing compositor work in a wide macOS window

The first version of the Electron optimization clipped the static tab strip separately while a single wide pane showed an embedded video. The pane kept its rounded background and border. The pane body and inset device area still clipped their own contents. This left the screen radius, shadow, 1080 × 2400 canvas, input coordinates and snapshot resolution unchanged. The table below records the original same-refresh analysis. The next section revisits the recordings using main-frame IDs.

We measured the Desktop GPU subprocess separately from the emulator. For each sample, take the delta of the process’s Metal `accumulatedGPUTime` counters over the interior of the run and divide by the number of canvas draws in that interval. This estimates GPU time per draw across the process. It includes other rendering in that process and excludes the system window server. The timing does not measure physical scanout.

Four eight-second trials in a 1440 × 900 window alternated the new clipping, the original twice, then the new clipping again. They used the same Android 36 emulator, each drawing about 60 pictures per second. The original measured 1.228 and 1.232 ms per draw. The new clipping measured 0.867 and 0.870 ms. Chromium recorded two quads in the remaining render pass instead of six. Removing only the identity transform also reduced the quad count, but showed no consistent GPU saving. Moving rounded clipping onto the entire pane body took 1.48 ms per draw.

The first two long trials used the original build on the same emulator. The second applied only the candidate CSS rule. Host load and guest timing varied considerably. The difference in displayed fps cannot be attributed solely to the change in GPU work.

The last three trials used the rebuilt renderer on a second emulator. Each sample spans at least 120 seconds after excluding 150 ms per edge. P95 measures publication to the compositor report for matched pictures. Each of the eleven authorization renewals returned HTTP 200.

| Desktop | Source / confirmed fps | Observed → drawn → confirmed | Longest 60 Hz stretch (s) | GPU ms/draw | P95 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Original · 1440 × 900 | 54.852 / 54.355 | 6602 → 6595 → 6568 | 6.22 | 1.250 | 59.45 |
| Candidate CSS · 1440 × 900 | 59.927 / 59.910 | 7240 → 7239 → 7239 | 53.15 | 0.841 | 58.66 |
| Rebuilt · 1440 × 900 | 52.407 / 51.422 | 6304 → 6296 → 6215 | 4.38 | 0.977 | 63.58 |
| Rebuilt, repeat · 1440 × 900 | 58.610 / 58.345 | 7069 → 7067 → 7050 | 6.63 | 0.845 | 62.76 |
| Rebuilt, narrow · 860 × 640 | 59.850 / ≥36.339 | 7233 → 7233 → 4392 | 44.85 | 1.723 | 62.63 |

The rebuilt wide trials had 20 and one unconfirmed canvas draws. Another 61 and 16 pictures were superseded in a shared refresh. In separate 121-second guest traces the app had 369 and 61 gaps of at least two refresh periods. After closing Desktop, the app alone averaged 59.992 fps and still had one 44.59 ms gap. The system load also fell during that control.

The narrow trial has incomplete display evidence. The first 2,847 raw draw marks could not be linked to a unique compositor frame. Matching only between successful reports would discard 47.47 seconds. The [sampling procedure](../../../scripts/README.md) keeps the full interval. Of 7,233 distinct pictures drawn inside it, 2,838 lacked reports and three shared a refresh with a newer picture. The confirmed count is a lower bound. The other four trials retained their original counts.

In a separate recovery check we stopped only the test stream’s capture helper. The fallback was interactive at the 2.03-second observation and live video with input was back at the 5.47-second observation, measured from the last check before interruption. The new helper had a different process ID. All five cadence checks remained below the continuous 60 Hz requirement.

## Following a draw across refreshes

A canvas draw can share a refresh with the submission of a previous commit. We followed each mark through its enclosing main frame to the generated surface, then checked the begin-frame source and sequence, display ID and full presentation report. An independent pass used the renderer’s sequence and checked each accepted submission, swap and report timestamp. Replaying eight traces preserved every previously unique match, including the earlier 7,250-picture pass. These are revisions to the evidence from existing recordings. Playback and the 150 ms sample margins were unchanged.

The 860 × 640 trace now links all 7,251 marks, including the first 2,847. Of 7,233 distinct pictures inside the scored interval, three were superseded and 7,230 were confirmed. The rate was 59.825 fps with a longest continuous stretch of 51.48 seconds. The late submissions were real. P95 from canvas draw to submission was 17.70 ms. The rebuilt wide runs now confirm 6,235 and 7,051 pictures (51.588 and 58.353 fps). The initial wide control confirms 6,573 (54.396 fps) and the candidate style retains 7,239 (59.910 fps).

## Measuring the narrower Mac viewer

The same tab strip optimization now applies to single embedded videos in both medium layouts. Mobile layouts, inactive tabs, splits and popovers retain the original clipping. We kept the 1080 × 2400 backing surface, rounded screen and toolbar.

At 860 × 640, the first GPU comparison started counting before the first observed draw in one trial. We discarded that set and repeated four 14-second trials with a longer lead-in. In order, the new clip, original twice and new clip took 1.443, 2.023, 2.116 and 1.654 GPU ms per draw. The mean fell from 2.069 to 1.548 ms in the Desktop GPU process. The render pass went from six quads to two. Draw rates varied from 30.7 to 48.0 fps, so the estimated 25% saving applies only to that process’s cost per draw.

## Recovering from an empty video read

A cold start returned HTTP 200 and never reached the decoder. Image preview remained interactive after switching tabs. The original observation did not include response bytes, so we tested the empty response separately. A clean close before any payload now qualifies for one retry after three uninterrupted idle seconds on a fresh fallback image. A second empty response leaves image preview active. A truncated packet, decoder failure or rejected request does not qualify for this retry.

In a separate copy of the rebuilt Desktop app, a test wrapper exited before the native helper produced its first byte. The wrapper handed every subsequent invocation to the release helper. The first usable image remained interactive for 3.003 seconds before the retry. That attempt hit the existing 6.5-second keyframe deadline. The viewer restored the image, waited 30.008 idle seconds and recovered live video and input 47.41 seconds after the initial canvas appeared. The fallback was read-only during the switch. Returning to a wide window after the compact layout also restored video and input.

All four Android 36 trials below used the same resolution and the revised trace query. The third trial had two apparent keyframe handoffs but no independent HTTP status record. The other three had two HTTP 200 renewals each. The last trial used the rebuilt startup recovery path. Its timed sample began after recovery. P95 covers publication to compositor report.

| Window | Source / confirmed fps | Observed → drawn → confirmed | Longest 60 Hz stretch (s) | P95 (ms) |
| --- | ---: | ---: | ---: | ---: |
| 860 × 640 | 33.265 / 31.941 | 3974 → 3968 → 3860 | 1.77 | 62.74 |
| 820 × 880 | 27.842 / 26.559 | 3307 → 3287 → 3210 | 0.60 | 67.62 |
| 860 × 640, repeat | 57.465 / 57.117 | 6933 → 6932 → 6901 | 39.57 | 63.81 |
| 860 × 640, after recovery | 43.292 / 41.877 | 5198 → 5190 → 5061 | 6.63 | 65.52 |

All four traces linked every canvas mark. In the last sample 34 IDs were absent at observation, eight observed pictures never reached the canvas, and 129 were superseded in a shared refresh. The longest gap in the Android app was 522 ms. The two renewal windows confirmed 94 of 95 and 68 of 70 observed pictures.

With Desktop closed, the same app drew at 53.936 fps over 121 seconds and still had a 255 ms gap. The first and last ten seconds of a separate 120-second breakdown contained 599 and 373 draws. Mac CPU idle time in the corresponding approximate windows fell from 69.5% to 16.5%. The longest Android `postAndWait` span reached 261 ms with the viewer closed and 425 ms in the final playback trace. These sequential measurements cannot isolate the viewer’s contribution. Host load, guest scheduling and rendering waits still need a controlled comparison.

**M9 remains open.** None of the four sources sustained 60 changes per second. Measure the guest and playback together under comparable load, then repeat the full two-minute gate. Keep the startup recovery interval separate from steady playback.

### Input during video startup

Automatic video retries now share the active image preview until the first decoded video picture is drawn. A second startup timeout uses three more idle seconds. An interruption after a retry has already painted still uses 30. These intervals start only while the preview is fresh and idle. An unpainted canvas never accepts input. A denied read cancels both streams.

In an 860 × 640 macOS Desktop window with Android 36 at 1080 × 2400, a test launcher returned no bytes on the first video read and withheld the next keyframe until timeout. A renderer observer recorded availability from the first canvas mount. The image accepted input after 1.501 seconds and video took over at 16.877 seconds. One synthetic wheel event over the visible preview incremented the guest counter exactly once. It remained at one after video took over. Input was unavailable for 461 ms during the command. The previous run, with an injected empty response and a subsequent unplanned timeout, took 47.408 seconds and disabled input for 11.996 seconds after the first usable image. Host load and input differed. These are two startup observations, separate from steady playback and physical input latency.

### Playback and Android render waits

After the startup test, 120.815 seconds of motion crossed two verified renewals. The decoder stayed open. The source produced 30.170 fps and the compositor confirmed 29.442 fps. Of 3,646 picture IDs, 40 were absent at observation, five more did not reach the canvas and 43 were replaced on the same refresh. The other 3,558 were confirmed. The longest continuous 60 Hz run was 1.15 seconds. P95 latency from publication to compositor report was 64.56 ms. The strict check failed.

For each interval between consecutive app draw markers, sum the time that overlaps Android main-thread `postAndWait` slices in the same Perfetto trace. The first row uses the same picture IDs as the video sample. The other rows use independent app captures of about 121 seconds. Count gaps of at least two refresh intervals and waits covering at least one interval.

| Trial in order | App fps | Gaps ≥ 33.33 ms | Of those, wait ≥ 16.67 ms | Longest gap / wait within it (ms) |
| --- | ---: | ---: | ---: | ---: |
| Playback after injected failures | 30.159 | 909 | 732 | 703 / 688 |
| Viewer closed | 54.501 | 200 | 155 | 552 / 376 |
| Playback without injection | 15.156 | 859 | 676 | 1423 / 901 |

The app stalled even with the viewer closed. System load varied substantially. The measurements show where the guest spent time without identifying what blocked its render thread or isolating the cost of video.

The last trial hit a startup timeout without fault injection. The first image accepted input at 11.129 seconds and video replaced it at 17.316 seconds. In the later playback sample, only the first of two HTTP 200 video responses was a continuous renewal. At 54.38 seconds the viewer requested images. A new decoder took over after a 12.50-second gap in submitted video. At 113.27 seconds the viewer requested images again and ended on the fallback. The trace followed the original canvas only, so the trial failed the end-state check and has no full-window video rate. Verify decoder continuity, keyframe timing and image requests alongside response status. The cause of the two interruptions remains unresolved.

### Host recovery probe and a fresh 121-second sample

The Host recovery probe now keeps one encoder and both readers alive during a slow display query. It reports display-late after 1.8 seconds, accepts a cancellation for a held pointer, and resumes only after a geometry match and a new keyframe. A timeout, invalid geometry, size change or cancellation closes the stream. Nine focused Host suites passed with 132 tests, including the slow-query recovery cases. The production Host bundle also passed its manifest and code-signature checks.

An isolated Android 36 emulator at 1080 × 2400 completed a 121.17-second desktop sample without decoder errors or a fallback. The source supplied 6,594 packets at 54.411 fps. The renderer drew 6,587 pictures and the compositor confirmed 6,552. The strict cadence check failed with 35 same-refresh merges, 42 missing confirmations and a longest continuous 60 Hz stretch of 10.5 seconds. The first break followed a 42.796 ms source gap and a 50 ms presentation gap. The sample therefore provides recovery and lifecycle evidence, but it does not establish stable 60 fps.

The earlier Android traces still show the dominant stall shape. Across three recordings, 84.1% to 89.5% of long postAndWait intervals overlapped the previous DrawFrames slice. The largest waits were 688.33 ms, 375.51 ms and 901.22 ms. Perfetto did not provide enough scheduling-state rows in these traces to classify the remaining time as running, runnable, sleeping or I/O. The next M9 pass needs a controlled load comparison with scheduler tracing enabled.

### The final picture after a blocked pipe

The emulator reader now reserves output capacity before pixel conversion. A stalled consumer previously allowed VideoToolbox to encode a picture that the callback then discarded. If the screen stopped changing, no subsequent encoder callback could request repair. Idle heartbeats continued to arrive.

A controlled 1080 × 2400 source published pictures numbered 0–539. We paused the pipe reader, let motion stop, waited 320 ms and resumed reading. In the first scenario the reader requested keyframes during the stall, ending those requests well before motion stopped. The second scenario used no requests. The helpers were macOS debug builds. We decoded the H.264 and compared two independent pixel markers against each packet timestamp.

| Scenario | Last ID before fix | Last ID after fix | Resume to final picture at pipe (ms) |
| --- | ---: | ---: | --- |
| Requests during stall | 248 | 539 in all three runs | 14.18, 13.03, 14.18 |
| No request | 268 | 539 | 13.80 |

The previous helper sent two heartbeats during each 2.38-second observation without delivering the final picture. The revised helper delivered it exactly once each time. These timings exclude display latency.

In two paired runs with reversed launch order, both helpers delivered all 1,800 regularly spaced pictures. With every twelfth update delayed by 12.2–15.5 ms, both delivered 2,376 of 2,400. All misses lasted less than 16 ms. No decoded marker mismatched. Publication-to-pipe P95 for the two regular runs was 12.91 and 16.79 ms before the change and 12.93 and 16.46 ms afterwards. An independent trial raising capture, submission and writer thread priorities showed inconsistent tail latency. We kept the existing scheduling policy.

### Scheduling inside Android 36

We used the [Android wait query](../../../scripts/README.md#android-render-waits) on the same emulator with host graphics. Each row below covers a complete guest trace, including the margins around the Desktop sample. Mac CPU idle is the mean of two-second system samples excluding the initial cumulative reading.

| Viewer | Guest duration (s) | App draws/s | Long waits | Mac CPU idle |
| --- | ---: | ---: | ---: | ---: |
| Closed before playback | 17.97 | 59.835 | 5 | 76.6% |
| Short playback | 17.58 | 51.488 | 257 | 45.8% |
| Extended playback | 127.73 | 55.061 | 1,079 | 48.7% |
| Closed after playback | 22.72 | 60.002 | 0 | 76.7% |

During extended playback, 24.852 of 26.918 seconds in long main-thread waits overlapped a previous draw. Scheduler events covered the entire overlap. The render thread slept for 18.344 seconds, ran for 4.710 and was runnable for 1.798. Within that same overlap, 19.479 seconds (78.4%) fell inside `dequeueBuffer`. These categories overlap. The longest 172.36 ms wait included 162.01 ms acquiring a buffer. The trace identifies where the app waited. Load varied too much to isolate the cost of the viewer or establish why the buffer was unavailable.

The scored 860 × 640 Desktop window used the packaged client and Host with the revised debug helper. In 121.82 seconds the source sequence advanced at 55.434 fps and the compositor confirmed 6,727 different pictures at 55.212 fps. Of 6,754 expected IDs, 13 went unobserved, one lacked a draw and 13 appeared only in superseded draws. The longest continuous 60 Hz stretch was 1,288 intervals (21.47 seconds) with 441 breaks overall. Publication-to-report P95 was 62.56 ms. Two HTTP 200 lease renewals retained one decoder and the same canvas with no decoder errors or fallback. Both renewal windows confirmed every observed ID (119/119 and 115/115). The strict full-window check failed.

### Bounded native handoff and production trace flushing

The emulator reader now reserves both a frame-queue slot and a writer slot before copying BGRA pixels. The writer slot stays attached to the pending frame until the VideoToolbox callback completes. Desktop captures keep their existing nonblocking callback decision. A native pipeline trace is available only when `RAMULUS_DEVICE_VIDEO_TRACE_NATIVE` is set. It writes complete snapshots atomically and flushes every 256 events, after 500 ms, and at stream shutdown.

On December 29, 2026, a real Host video request used the isolated packaged Desktop and the rebuilt helper against Android 36 at 1080 × 2400. During a 4.56-second dynamic Settings sample, the trace recorded 186 unique source publications, 180 encoder outputs and 179 completed packet writes. Source gaps had a median of 16.64 ms, a P95 of 17.50 ms and one 644.81 ms gap during the short observation. No queue-full reservation or overwritten-pixel rejection was recorded. The request returned 4,362,928 bytes through the production Host route. Six source publications were outside the short encoder and shutdown overlap, so this sample is diagnostic evidence rather than a frame-rate gate.

The longer controlled fixture run already recorded 7,800 published pictures with zero missing pictures and zero 60 Hz breaks across 7,799 consecutive intervals. That evidence covers the numbered fixture path. It does not replace a 120-second dynamic Android run with complete source, compositor and physical-presentation evidence. The emulator tests for the bounded handoff passed 16 of 16 cases, and the presentation analysis passed 19 of 19 cases.

### Dynamic Android playback after the trace change

On December 29, 2026, the packaged Desktop at 860 × 640 streamed a live Android 36 surface at 1080 × 2400 for 122.983 seconds after fixed warm-up and end margins. The numbered source produced 7,377 distinct publications at 59.976 fps. Two HTTP 200 video responses were observed during the interval. The same decoder and canvas remained active, with no decoder error or image fallback. Every source publication reached the compositor, so `missing`, `withoutDraw` and `unobserved` were all zero. The native trace contained no `kind=0` dropped-event row.

The run still failed the strict gate. Two report gaps reached 33.333 ms, the longest uninterrupted 60 Hz stretch was 7,038 intervals, and the source phase range was 57.943 ms. Publication-to-report latency was 23.195 ms at P50 and 24.506 ms at P95. A 1440 × 900 comparison under the observed load reached 56.512 source fps and 56.171 confirmed fps, with 27 missing pictures and a longest run of 1,724 intervals. These results separate complete source-to-compositor matching from sustained refresh continuity. The wider layout remains a load-isolation follow-up.

## Desktop preview with NV12 preferred

On December 29, 2026, the packaged macOS Desktop used a debug helper with Android 36. The helper preferred NV12 and requested encoding speed priority from VideoToolbox. A 20-second Settings sample with intermittent scrolling completed 724 encodes and writes. The P95 from native observation to completed write was 7.63 ms. This sample included still pictures.

Continuous scrolling used a 1080 × 1920 device, an 860 × 640 light window and a 533 × 948 canvas. The 124-second recording reserved 0.5 seconds at each end in advance. Independently observed shared image IDs were matched to compositor reports by capture time. Renewals at 35.22 and 89.73 seconds both returned HTTP 200. The same decoder and canvas stayed active without decoder errors or image fallback.

| Distinct pictures over 122.99 seconds | Count | Pictures/s | Gaps over 25 ms | Maximum gap |
| --- | ---: | ---: | ---: | ---: |
| Shared emulator image | 7,197 | 58.51 | 158 | 95.13 ms |
| Compositor confirmations | 7,196 | 58.50 | 142 | 83.33 ms |

The source repeated 10 publications and six IDs went unobserved. All distinct observed pictures reached drawing. One was superseded within a refresh. The native trace lost no events. Publication to compositor report took 48.12 ms at the median and 65.06 ms at P95. The longest 60 Hz run was 927 intervals, about 15.45 seconds. The full-window check failed.

The app logged a counter every 120 draws. Between its first and last log entries inside the sample it drew 58.53 fps. After pausing the preview, the native trace stopped growing and the app drew 59.82 fps over a separate 18-second sample. Video and input resumed together. Load and duration differed, so these samples cannot quantify preview overhead. Compositor reports also cannot establish physical scanout time.
