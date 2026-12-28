// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

mod output;
mod queue;

use output::Output;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use ramulus_computer_core::video::{VideoBackend, VideoMetadata, VideoOptions, VideoStats, VideoTarget};
use screencapturekit::audio_devices::AudioInputDevice;
use screencapturekit::cm::SCFrameStatus;
use screencapturekit::prelude::{
    CMSampleBuffer, CMSampleBufferExt, CMSampleBufferSCExt, CMTime, ErrorHandler, PixelFormat, SCContentFilter,
    SCShareableContent, SCStream, SCStreamConfiguration, SCStreamOutputType,
};
use screencapturekit::stream::configuration::SCCaptureResolutionType;
use screencapturekit::CVPixelBuffer;

use super::studio::{ApplicationAudio, InputTracks, Interruption, Studio};
use super::writer::{Writer, TIMESCALE};
use crate::stream_source::{
    blackout_generation, build_recording_display_filter, global_blackout_masker, CapturePacer, CapturePrivacy,
    DisplayCrop,
};
use screencapturekit::cg::CGRect;

pub(super) struct TargetedRecording {
    stream: Arc<SCStream>,
    watchdog: Option<Watchdog>,
    interruption: Arc<OnceLock<Interruption>>,
    output_path: PathBuf,
    capture: Arc<Mutex<Option<Capture>>>,
}

/// Stills may not generate another video callback. Keep watching the selected
/// target and microphone independently, releasing devices even if the Host has
/// not yet sent stop. Never synchronously stop SCK on its own callback queue.
struct Watchdog {
    stop: mpsc::Sender<()>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl Watchdog {
    fn stalled_audio(mic: Option<Instant>, system: Option<Instant>) -> Option<Interruption> {
        if mic.is_some_and(|last| last.elapsed() > Duration::from_secs(1)) {
            Some(Interruption::Microphone)
        } else if system.is_some_and(|last| last.elapsed() >= Duration::from_secs(5)) {
            // System/app audio allows gaps up to the WAV discontinuity limit.
            Some(Interruption::Audio)
        } else {
            None
        }
    }

    fn target_available(target: VideoTarget) -> bool {
        match target {
            VideoTarget::Window { window_id, pid } => crate::windows::describe_window(window_id)
                .is_some_and(|window| window.pid == pid && window.is_on_screen),
            VideoTarget::Display { display_id } => crate::display::input_display_geometry(Some(display_id)).is_some(),
        }
    }

    fn start(stream: Arc<SCStream>, capture: Arc<Mutex<Option<Capture>>>, target: VideoTarget) -> Result<Self> {
        let (stop, rx) = mpsc::channel();
        let worker = std::thread::Builder::new().name("studio-guard".into()).spawn(move || {
            while matches!(
                rx.recv_timeout(Duration::from_millis(180)),
                Err(mpsc::RecvTimeoutError::Timeout)
            ) {
                let visible = Self::target_available(target);
                {
                    let mut state = capture.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(active) = state.as_mut() else { return };
                    if active.sealed {
                        return;
                    }
                    if let Some(error) = active.output.failure() {
                        active.fail(error);
                    }
                    if !visible {
                        active.fail_track(Interruption::Target, "Studio recording target unavailable".into());
                    }
                    if let Some(reason) = Self::stalled_audio(active.last_mic, active.last_system) {
                        active.fail_track(reason, format!("{reason:?} stopped delivering samples"));
                    }
                    if active.verify_scope() {
                        match active.checkpoint_idle(Instant::now()) {
                            Ok(()) => continue,
                            Err(error) => active.fail(error.to_string()),
                        }
                    }
                    if let Some(studio) = &mut active.studio {
                        let _ = studio.stop_cursor();
                    }
                }
                if stream.stop_capture().is_ok() {
                    if let Some(active) = capture.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                        active.stopping = true;
                    }
                }
                return;
            }
        })?;
        Ok(Self {
            stop,
            worker: Some(worker),
        })
    }
}

impl Drop for Watchdog {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

// ScreenCaptureKit delivers changes, not a fixed-rate movie. Give each
// Studio sample one presentation slot on the same clock as export. A late
// callback must not move every later frame, and an idle period must not
// produce a burst of copies. Ordinary targeted MP4s keep source PTS.
enum RecordingClock {
    Source(CapturePacer),
    Studio { fps: f64, next: u64 },
}

impl RecordingClock {
    fn interval(&self) -> f64 {
        match self {
            Self::Source(pacer) => pacer.interval(),
            Self::Studio { fps, .. } => 1.0 / fps,
        }
    }

    fn deadline(&self) -> f64 {
        match self {
            Self::Source(pacer) => pacer.next_deadline().unwrap_or_default(),
            Self::Studio { fps, next } => *next as f64 / fps,
        }
    }

    fn select(&mut self, seconds: f64) -> Option<f64> {
        let deadline = self.deadline();
        let tolerance = (self.interval() / 3.0).min(0.004);
        match self {
            Self::Source(pacer) => pacer.accepts(seconds).then_some(seconds),
            Self::Studio { fps, next } => {
                if seconds + tolerance < deadline {
                    return None;
                }
                // At high rates, skip only fully missed slots. Rounding
                // e.g. slot 2.7 up to 3 after slot 0 makes a two-refresh
                // gap last three refreshes. Re-sync after a longer pause.
                // Subtracting a non-zero host origin can put an exact
                // two-refresh gap just below slot 2. Compare on the MP4
                // timebase so the next change cannot occupy the missed slot.
                let ticks = (seconds * f64::from(TIMESCALE)).round();
                let position = ticks / (f64::from(TIMESCALE) / *fps);
                if position >= *next as f64 + 1.0 {
                    if *fps >= 60.0 && position < *next as f64 + 2.0 {
                        *next += 1;
                    } else {
                        *next = position.round() as u64;
                    }
                }
                let pts = *next as f64 / *fps;
                *next += 1;
                Some(pts)
            }
        }
    }
}

// Per-recording powers-of-two histograms, in microseconds. Never retain a
// sample buffer or log the recording path, process or sample contents.
#[derive(Default)]
struct CallbackTimes {
    wait: [u64; 32],
    elapsed: [u64; 32],
}

impl CallbackTimes {
    fn observe(&mut self, wait: Duration, elapsed: Duration) {
        let bucket = |duration: Duration| {
            let us = duration.as_nanos().div_ceil(1_000).max(1);
            (u128::BITS - (us - 1).leading_zeros()).min(31) as usize
        };
        self.wait[bucket(wait)] += 1;
        self.elapsed[bucket(elapsed)] += 1;
    }

    fn percentile_us(buckets: &[u64; 32], percentile: u64) -> u64 {
        let mut left = (buckets.iter().sum::<u64>() * percentile).div_ceil(100);
        for (index, count) in buckets.iter().enumerate() {
            if left <= *count {
                return 1 << index;
            }
            left -= count;
        }
        0
    }

    fn report(&self, source: &str) {
        let count = self.wait.iter().sum::<u64>();
        if count == 0 {
            return;
        }
        tracing::debug!(target: "recording", source, count,
            wait_p95_us = Self::percentile_us(&self.wait, 95),
            wait_p99_us = Self::percentile_us(&self.wait, 99),
            callback_p95_us = Self::percentile_us(&self.elapsed, 95),
            callback_p99_us = Self::percentile_us(&self.elapsed, 99),
            "recording callback duration upper bounds");
    }
}

fn receive_sample(
    capture: &Mutex<Option<Capture>>,
    source: usize,
    diagnostics: bool,
    receive: impl FnOnce(&mut Capture),
) {
    let started = diagnostics.then(Instant::now);
    let mut state = capture.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(active) = state.as_mut().filter(|active| !active.sealed) {
        let waited = started.map(|time| time.elapsed());
        receive(active);
        if let (Some(start), Some(waited)) = (started, waited) {
            active.times.get_or_insert_with(Default::default)[source].observe(waited, start.elapsed());
        }
    }
}

struct Capture {
    times: Option<Box<[CallbackTimes; 3]>>,
    last_mic: Option<Instant>,
    last_system: Option<Instant>,
    output: Output,
    sealed: bool,
    studio: Option<Studio>,
    clock: RecordingClock,
    source_frames: u64,
    origin: Option<(f64, Instant)>,
    deferred: Option<(CVPixelBuffer, f64, u64)>,
    // One retained Studio surface, shared with the writer, for idle fragments.
    last_video: Option<(CVPixelBuffer, f64, u64)>,
    privacy: CapturePrivacy,
    first_frame: Option<mpsc::Sender<Result<()>>>,
    error: Option<(String, Instant)>,
    interruption: Arc<OnceLock<Interruption>>,
    stopping: bool,
}

impl Capture {
    fn new(output: Output, fps: u32, first_frame: mpsc::Sender<Result<()>>, privacy: CapturePrivacy) -> Self {
        Self {
            privacy,
            output,
            sealed: false,
            studio: None,
            times: None,
            last_mic: None,
            last_system: None,
            clock: RecordingClock::Source(CapturePacer::new(fps)),
            source_frames: 0,
            origin: None,
            deferred: None,
            last_video: None,
            first_frame: Some(first_frame),
            error: None,
            interruption: Arc::default(),
            stopping: false,
        }
    }

    fn fail(&mut self, message: String) {
        self.fail_track(Interruption::Screen, message);
    }

    fn fail_track(&mut self, reason: Interruption, message: String) {
        if self.error.is_some() {
            return;
        }
        let (reason, failed_at) = self
            .studio
            .as_ref()
            .and_then(Studio::track_failure)
            .unwrap_or_else(|| (reason, Instant::now()));
        self.output.close();
        self.last_video = None;
        self.deferred = None;
        if let Some(first) = self.first_frame.take() {
            let _ = first.send(Err(anyhow!(message.clone())));
        } else if let Some(studio) = &self.studio {
            // A full or disconnected volume can reject even an empty marker.
            // Publish the reason before any filesystem work.
            let _ = self.interruption.set(reason);
            studio.interrupt(reason);
        }
        self.error = Some((message, failed_at));
    }

    fn begin_stop(&mut self, cursor: Result<Option<InputTracks>>) -> (Option<InputTracks>, bool) {
        let stopped = std::mem::replace(&mut self.stopping, true);
        // On a still frame the operator can stop before the watchdog sees
        // the sampler failure. Publish the same interruption in either order.
        let tracks = cursor.unwrap_or_else(|err| {
            self.fail_track(Interruption::Input, err.to_string());
            None
        });
        (tracks, stopped)
    }

    fn verify_scope(&mut self) -> bool {
        if self.error.is_some() {
            return false;
        }
        if let Some(studio) = self.studio.as_mut() {
            if let Err(err) = studio.verify_scope() {
                let reason = studio.scope_failure();
                self.fail_track(reason, err.to_string());
                return false;
            }
        }
        true
    }

    fn checkpoint_idle(&mut self, now: Instant) -> Result<()> {
        let Some((_, start)) = self.origin else {
            return Ok(());
        };
        // Leave room for an in-flight frame and commit the most recent
        // protected change before extending the stationary image.
        let until = now.saturating_duration_since(start).as_secs_f64() - 0.2;
        // A watchdog tick isn't a new image. It must not evict a pending
        // update while the following presentation slot is still undecided.
        if until <= 0.0
            || self
                .deferred
                .as_ref()
                .is_some_and(|(_, deadline, _)| until < deadline + self.clock.interval() * 0.5)
        {
            return Ok(());
        }
        self.flush_deferred(until)?;
        let Some((buffer, previous, generation)) = self.last_video.as_mut() else {
            return Ok(());
        };
        let RecordingClock::Studio { fps, next } = &mut self.clock else {
            return Ok(());
        };
        // Use the same half-second interval and slot rounding as Writer.
        // Re-enter the FIFO so a heartbeat cannot overtake a protected change.
        let slot = (until * *fps).floor();
        let pts = slot / *fps;
        if pts - *previous >= 0.5 {
            anyhow::ensure!(
                *generation == blackout_generation(),
                "recording protection policy changed"
            );
            self.output.video(buffer.clone(), pts, *generation)?;
            *previous = pts;
            *next = (*next).max(slot as u64 + 1);
        }
        Ok(())
    }

    fn submit_video(&mut self, buffer: CVPixelBuffer, pts: f64, generation: u64) -> Result<()> {
        if self.studio.is_some() {
            self.output.video(buffer.clone(), pts, generation)?;
            self.last_video = Some((buffer, pts, generation));
        } else {
            self.output.video(buffer, pts, generation)?;
        }
        Ok(())
    }

    // A paced-out UI change can be the final change before a long pause.
    // Keep it when the next frame (or stop) is nearer the following slot.
    // Waiting a whole interval loses it on even slight negative jitter
    // (e.g. 0, 25, 58 ms at 30 FPS).
    fn take_deferred(&mut self, until: f64) -> Option<(CVPixelBuffer, f64, u64)> {
        if let Some((buffer, deadline, generation)) = self.deferred.take() {
            if generation == blackout_generation()
                && until >= deadline + self.clock.interval() * 0.5
                && self.clock.select(deadline).is_some()
            {
                return Some((buffer, deadline, generation));
            }
        }
        None
    }

    fn flush_deferred(&mut self, until: f64) -> Result<()> {
        if let Some((buffer, deadline, generation)) = self.take_deferred(until) {
            self.submit_video(buffer, deadline, generation)?;
        }
        Ok(())
    }

    fn ready(&mut self) {
        if !self.output.deferred() && self.studio.as_ref().is_none_or(Studio::ready) {
            if let Some(first) = self.first_frame.take() {
                let _ = first.send(Ok(()));
            }
        }
    }

    fn audio(&mut self, sample: CMSampleBuffer, ty: SCStreamOutputType) {
        if self.stopping || self.error.is_some() {
            return;
        }
        // Output::audio checks scope before writing or enqueueing. Pre-roll
        // never reaches Output, but must still notice a loss of isolation.
        let Some((origin, _)) = self.origin else {
            self.verify_scope();
            return;
        };
        if let Some(studio) = self.studio.as_mut() {
            let reason = if matches!(ty, SCStreamOutputType::Microphone) {
                self.last_mic = Some(Instant::now());
                Interruption::Microphone
            } else {
                self.last_system = Some(Instant::now());
                Interruption::Audio
            };
            if let Err(err) = self.output.audio(studio, sample, ty, origin) {
                self.fail_track(reason, err.to_string());
                return;
            }
            self.ready();
        }
    }

    fn receive(&mut self, sample: CMSampleBuffer) {
        // SCStream may drain queued frames during stop_capture. The camera
        // has already stopped and these frames must not extend the screen.
        if self.stopping {
            return;
        }
        let status = sample.frame_status();
        if status == Some(SCFrameStatus::Stopped) && self.studio.is_some() {
            self.fail("screen stream stopped".into());
        }
        if self.error.is_some() || status.is_some_and(|s| s != SCFrameStatus::Complete) {
            return;
        }
        let generation = blackout_generation();
        let Some(buffer) = sample.image_buffer() else { return };
        let Some(pts) = sample.presentation_timestamp().as_seconds().filter(|t| t.is_finite()) else {
            return;
        };
        if !self.verify_scope() {
            return;
        }
        let (start, _) = self.origin.unwrap_or_else(|| (pts, Instant::now()));
        let seconds = pts - start;
        if seconds < 0.0 {
            return;
        }
        // Both the immediate and deferred paths feed the writer. Never queue a
        // raw surface or encode a frame retained under an older privacy policy.
        if !self.privacy.protect(&buffer, generation) {
            return;
        }
        self.source_frames += 1;
        if let Err(error) = self.flush_deferred(seconds) {
            self.fail(error.to_string());
            return;
        }
        let Some(presentation) = self.clock.select(seconds) else {
            self.deferred = Some((buffer, self.clock.deadline(), generation));
            return;
        };
        if generation != blackout_generation() {
            return;
        }
        // Install the cursor and wall-clock origin before the asynchronous
        // writer can report startup. Queue latency never moves this clock.
        let first = self.origin.is_none();
        if first && self.output.deferred() {
            if let Err(err) = self.start_clock(start) {
                self.fail(err.to_string());
                return;
            }
        }
        if let Err(error) = self.submit_video(buffer, presentation, generation) {
            self.fail(error.to_string());
        } else if first && !self.output.deferred() {
            if let Err(err) = self.start_clock(start) {
                self.fail(err.to_string());
                return;
            }
            self.ready();
        }
    }

    fn start_clock(&mut self, pts: f64) -> Result<()> {
        let now = self
            .studio
            .as_ref()
            .map(|studio| studio.origin(pts))
            .transpose()?
            .unwrap_or_else(Instant::now);
        self.origin = Some((pts, now));
        if let Some(studio) = self.studio.as_mut() {
            self.output.stage_clock(studio.first_screen(now)?)?;
        }
        Ok(())
    }

    fn finish(
        mut self,
        stopped_at: Instant,
        stop_error: Option<String>,
        cursor: Option<InputTracks>,
    ) -> Result<(VideoStats, Duration)> {
        if let Some(times) = self.times.take() {
            for (track, source) in times.iter().zip(["screen", "mic", "system"]) {
                track.report(source);
            }
        }
        // Once admission is sealed, drain the FIFO before submitting a final
        // paced change. It must not compete for capacity with earlier frames.
        let deferred = self.output.deferred();
        let elapsed = self
            .origin
            .map(|(_, start)| stopped_at.saturating_duration_since(start));
        if self.error.is_none() && stop_error.is_none() && self.output.failure().is_none() {
            self.verify_scope();
        }
        let last = elapsed.and_then(|elapsed| self.take_deferred(elapsed.as_secs_f64()));
        let idle_generation = self.last_video.take().map(|(_, _, generation)| generation);
        let notify = |studio: &Studio, reason| {
            if self.interruption.set(reason).is_ok() {
                studio.interrupt(reason);
            }
        };
        let (mut writer, write_error) = match self.output.drain(&mut self.studio) {
            Ok(drained) => drained,
            Err(err) => {
                // A timed-out worker still owns the media. Never attempt a
                // second close or publish a successful manifest in that case.
                if let Some(studio) = &self.studio {
                    notify(
                        studio,
                        studio
                            .track_failure()
                            .map_or(Interruption::Screen, |(reason, _)| reason),
                    );
                }
                if let Some((first, _)) = self.error {
                    tracing::warn!(target: "recording", %err, "could not drain interrupted recording");
                    anyhow::bail!(first);
                }
                return Err(err);
            }
        };
        let mut error = self
            .error
            .or_else(|| write_error.or(stop_error).map(|err| (err, stopped_at)));
        if error.is_none() {
            if let Some((buffer, pts, generation)) = last {
                let result = if deferred {
                    writer.push_queued(buffer, pts, generation)
                } else if generation == blackout_generation() {
                    writer.push(buffer, pts)
                } else {
                    Ok(())
                };
                error = result.err().map(|err| (err.to_string(), stopped_at));
            } else if !deferred && idle_generation == Some(blackout_generation()) {
                // Stop may cancel a watchdog tick during the target lookup.
                // Only the inline writer can checkpoint its pending surface
                // directly. Queued samples must retain their generation.
                if let Some(elapsed) = elapsed {
                    error = writer
                        .checkpoint_idle(elapsed.as_secs_f64() - 0.2)
                        .err()
                        .map(|err| (err.to_string(), stopped_at));
                }
            }
        }
        if let Some((error, failed_at)) = error {
            let result = if let (Some(studio), Some((_, start))) = (self.studio, self.origin) {
                let (reason, failure) = studio.track_failure().unwrap_or((Interruption::Screen, failed_at));
                notify(&studio, reason);
                // Seal a still frame at the first failure, excluding both the
                // Host polling delay and the time spent draining the queue.
                let duration = failure.min(failed_at).min(stopped_at).saturating_duration_since(start);
                studio.finish_interrupted(duration);
                writer.finish(duration, self.source_frames).map(|_| ())
            } else {
                writer.finish_interrupted()
            };
            if let Err(err) = result {
                tracing::warn!(target: "recording", %err, "could not finalize interrupted recording");
            }
            anyhow::bail!(error);
        }
        let elapsed = elapsed.ok_or_else(|| anyhow!("no frames to finalize"))?;
        let (stats, duration) = writer.finish(elapsed, self.source_frames).inspect_err(|_| {
            if let Some(studio) = &mut self.studio {
                notify(studio, Interruption::Screen);
                studio.tracks.checkpoint();
            }
        })?;
        if let Some(studio) = self.studio {
            studio.finish(duration, cursor.unwrap_or_default())?;
        }
        Ok((stats, duration))
    }
}

fn recording_size(width: f64, height: f64, scale: f64) -> anyhow::Result<(u32, u32)> {
    // The filter reports logical points. Both MP4 encoders need even dimensions.
    let dimension = |points: f64, label| crate::capture::rounded_pixel_dim(points * scale, label).map(|n| (n + 1) & !1);
    Ok((dimension(width, "width")?, dimension(height, "height")?))
}

fn check_start_deadline(deadline: Instant) -> Result<()> {
    anyhow::ensure!(Instant::now() < deadline, "recording startup timed out");
    Ok(())
}

// SCStream::start_capture waits synchronously for a WindowServer completion
// that may outlive the Host RPC. Ownership transfers only while the caller
// is still waiting. A late success must stop its own stream.
fn start_before_deadline(
    deadline: Instant,
    start: impl FnOnce() -> Result<()> + Send + 'static,
    stop_late: impl FnOnce() + Send + 'static,
) -> Result<()> {
    check_start_deadline(deadline)?;
    let (tx, rx) = mpsc::sync_channel(0);
    std::thread::Builder::new().name("studio-start".into()).spawn(move || {
        objc2::rc::autoreleasepool(|_| {
            let result = start();
            if matches!(tx.send(result), Err(mpsc::SendError(Ok(())))) {
                stop_late();
            }
        });
    })?;
    rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|_| anyhow!("recording startup timed out"))?
}

fn wait_for_first_frame(rx: mpsc::Receiver<Result<()>>, deadline: Instant) -> Result<()> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    rx.recv_timeout(remaining.min(Duration::from_secs(5)))
        .map_err(|_| anyhow!("no video frame arrived before the recording start timeout"))??;
    // A queued success can be received even after recv_timeout's budget expires.
    check_start_deadline(deadline)
}

// A 30 Hz SCK timer can drift against the display and produce 33/50 ms
// gaps. Sample Studio at twice the requested rate for 30 fps, avoiding
// the cost of every refresh on ProMotion. Zero means native cadence.
fn capture_limit(options: &VideoOptions) -> u32 {
    // During startup a single window can deliver multiple samples of
    // the same refresh. At 120 fps these bursts compete with real changes
    // for output slots. Allow 20% headroom for jitter without locking a
    // second 120 Hz timer to the display.
    if options.fps == 120 && options.studio.is_some() && matches!(options.target, VideoTarget::Window { .. }) {
        return 144;
    }
    if options.fps >= 60 {
        0
    } else if options.studio.is_some() {
        options.fps * 2
    } else if matches!(options.target, VideoTarget::Window { .. }) {
        0
    } else {
        options.fps
    }
}

// A browser's deviceId is origin-scoped and is not an AVCaptureDevice ID.
// Resolve the opted-in input again on every start and resume. A disappeared
// or ambiguous device must never fall back to a different microphone.
fn microphone_id(name: &str, devices: Vec<AudioInputDevice>) -> Result<String> {
    let mut matches = devices.into_iter().filter(|d| d.name == name);
    let device = matches.next().ok_or_else(|| anyhow!("studio_mic_unavailable"))?;
    anyhow::ensure!(
        matches.next().is_none() && !device.id.is_empty(),
        "studio_mic_unavailable"
    );
    Ok(device.id)
}

impl TargetedRecording {
    pub(super) fn start(output_path: &Path, options: VideoOptions) -> Result<Self> {
        // A blocked display service can resume after the 30 s Host RPC is
        // gone. Never leave an unowned stream running on a late start.
        let deadline = Instant::now() + Duration::from_secs(25);
        let fps = options.fps;
        let target = options.target;
        if let Some(studio) = &options.studio {
            anyhow::ensure!(super::supports_studio_recording(), "Studio requires macOS 15 or later");
            studio.validate(target).map_err(|msg| anyhow!(msg))?;
        }
        let settings = options.studio.as_ref().cloned().unwrap_or_default();
        if settings.cursor_events || settings.shortcut_hints {
            anyhow::ensure!(
                crate::permissions::current_status().all_granted()
                    && (!settings.shortcut_hints || super::studio::shortcut_access()),
                "Studio input permission unavailable"
            );
        }
        let content = SCShareableContent::get().map_err(|e| anyhow::anyhow!("SCShareableContent::get failed: {e}"))?;
        let generation = blackout_generation();
        let policy = global_blackout_masker().config();
        let blocked = if settings.cursor_events || settings.shortcut_hints {
            content
                .applications()
                .into_iter()
                .filter(|app| {
                    policy.matches_app(&app.application_name()) || policy.matches_app(&app.bundle_identifier())
                })
                .map(|app| app.process_id())
                .collect()
        } else {
            Vec::new()
        };
        let mut application = None;
        let (filter, mut privacy, display_frame) = match target {
            VideoTarget::Window { window_id, pid } => {
                let window = content
                    .windows()
                    .into_iter()
                    .find(|w| {
                        w.window_id() == window_id && w.owning_application().is_some_and(|app| app.process_id() == pid)
                    })
                    .ok_or_else(|| anyhow::anyhow!("recording window {window_id} for pid {pid} unavailable"))?;
                if settings.application_audio {
                    let app = window
                        .owning_application()
                        .ok_or_else(|| anyhow!("missing application audio owner"))?;
                    anyhow::ensure!(app.process_id() == pid, "application audio owner changed");
                    application = Some(ApplicationAudio::new(
                        window_id,
                        pid,
                        app.application_name(),
                        app.bundle_identifier(),
                    ));
                }
                (
                    SCContentFilter::create().with_window(&window).build(),
                    CapturePrivacy::window(window_id, Some(i64::from(pid))),
                    None,
                )
            }
            VideoTarget::Display { display_id } => {
                let (filter, rect) =
                    build_recording_display_filter(&content, display_id, true, &policy, &settings.excluded_window_ids)?;
                (
                    filter,
                    CapturePrivacy::display(
                        display_id,
                        (rect.origin.x, rect.origin.y, rect.size.width, rect.size.height),
                    ),
                    Some(rect),
                )
            }
        };
        // SCK's sourceRect is in display-local logical points, while blocked-app
        // projection and the display-change guard need the global display frame.
        let rect = display_frame.unwrap_or_else(|| filter.content_rect());
        let scale = f64::from(filter.point_pixel_scale());
        if let Some(expected) = settings.expected_display {
            anyhow::ensure!(
                expected.matches((rect.origin.x, rect.origin.y, rect.size.width, rect.size.height), scale),
                "studio_region_changed"
            );
        }
        let full_pixels = recording_size(rect.size.width, rect.size.height, scale)?;
        let mut source_rect = None;
        let (pixel_width, pixel_height) =
            if let (VideoTarget::Display { display_id }, Some(r)) = (target, settings.region) {
                let region = CGRect::new(f64::from(r.x), f64::from(r.y), f64::from(r.width), f64::from(r.height));
                anyhow::ensure!(
                    region.origin.x + region.size.width <= rect.size.width
                        && region.origin.y + region.size.height <= rect.size.height,
                    "recording region is outside selected display"
                );
                source_rect = Some(region);
                privacy = CapturePrivacy::display(
                    display_id,
                    (
                        rect.origin.x + region.origin.x,
                        rect.origin.y + region.origin.y,
                        region.size.width,
                        region.size.height,
                    ),
                );
                privacy.display_crop = Some(DisplayCrop {
                    full_pixels,
                    source_pixels: (
                        region.origin.x * scale,
                        region.origin.y * scale,
                        region.size.width * scale,
                        region.size.height * scale,
                    ),
                });
                recording_size(region.size.width, region.size.height, scale)?
            } else {
                full_pixels
            };
        let limit = capture_limit(&options);
        let frame_interval = if limit == 0 {
            CMTime::new(0, 1)
        } else {
            CMTime::new(1, limit as i32)
        };
        let mut config = SCStreamConfiguration::new()
            .with_width(pixel_width)
            .with_height(pixel_height)
            .with_pixel_format(PixelFormat::YCbCr_420f)
            .with_color_space_name("kCGColorSpaceSRGB")
            .with_color_matrix("ITU_R_709_2")
            .with_capture_resolution_type(SCCaptureResolutionType::Best)
            // Leave room for the writer's pending image, the deferred
            // change and frames still in flight in the hardware encoder.
            .with_queue_depth(if limit == 30 { 4 } else { 6 })
            .with_minimum_frame_interval(&frame_interval)
            .with_shows_cursor(!settings.hide_cursor);
        if let Some(crop) = source_rect {
            config = config.with_source_rect(crop);
        }
        if settings.hide_cursor {
            anyhow::ensure!(!config.shows_cursor(), "cannot hide embedded cursor");
        }
        if let Some(crop) = source_rect {
            let actual = config.source_rect();
            anyhow::ensure!(
                actual.origin.x == crop.origin.x
                    && actual.origin.y == crop.origin.y
                    && actual.size.width == crop.size.width
                    && actual.size.height == crop.size.height,
                "studio_region_changed"
            );
        }
        if settings.microphone {
            config = config.with_captures_microphone(true);
            if let Some(name) = &settings.microphone_name {
                let id = microphone_id(name, AudioInputDevice::list())?;
                config = config.with_microphone_capture_device_id(&id);
                anyhow::ensure!(
                    config.microphone_capture_device_id().as_ref() == Some(&id),
                    "studio_mic_unavailable"
                );
            }
        }
        if settings.system_audio || settings.application_audio {
            config = config
                .with_captures_audio(true)
                .with_sample_rate(48000)
                .with_channel_count(2)
                .with_excludes_current_process_audio(true);
        }
        if matches!(target, VideoTarget::Window { .. }) {
            config = config
                .with_ignores_shadows_single_window(true)
                .with_should_be_opaque(true);
        }

        check_start_deadline(deadline)?;
        let mut studio = options
            .studio
            .as_ref()
            .map(|s| {
                Studio::prepare(
                    output_path,
                    s.clone(),
                    target,
                    rect,
                    (pixel_width, pixel_height),
                    application,
                    blocked,
                )
            })
            .transpose()?;
        if let Some(s) = &mut studio {
            anyhow::ensure!(
                generation == blackout_generation(),
                "recording protection policy changed"
            );
            s.verify_scope()?;
        } else {
            super::prepare_output(output_path)?;
        }
        let monitoring = studio.is_some();
        let capture: Arc<Mutex<Option<Capture>>> = Arc::new(Mutex::new(None));
        let errors = capture.clone();
        let make_stream = || {
            SCStream::new_with_delegate(
                &filter,
                &config,
                ErrorHandler::new(move |error| {
                    if let Some(active) = errors.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                        active.fail(format!("recording stream failed: {error}"));
                    }
                }),
            )
        };
        let make_writer = move || Writer::new(output_path, pixel_width, pixel_height, options);
        // A cold encoder and a cold WindowServer lookup can each take
        // longer than a frame. Overlap them before the stream starts. The
        // scoped worker cannot outlive this request, even on failure.
        let (writer, mut stream) = if monitoring && fps >= 60 {
            std::thread::scope(|scope| -> Result<_> {
                let worker = std::thread::Builder::new()
                    .name("studio-writer".into())
                    .spawn_scoped(scope, move || objc2::rc::autoreleasepool(|_| make_writer()))?;
                let visible = Watchdog::target_available(target);
                let stream = make_stream();
                let writer = worker
                    .join()
                    .map_err(|_| anyhow!("MP4 writer initialization failed"))??;
                anyhow::ensure!(visible, "Studio recording target unavailable");
                Ok((writer, stream))
            })?
        } else {
            (make_writer()?, make_stream())
        };
        let (tx, rx) = mpsc::channel();
        // Internal A/B only until the per-platform slow-disk and A/V checks
        // pass. Read once per recording, never switch a live stream.
        let deferred = std::env::var("RAMULUS_COMPUTER_EXPERIMENTAL_SCKIT_WRITER").as_deref() == Ok("1");
        let output = if deferred {
            Output::queued(writer, &mut studio, tx.clone())?
        } else {
            Output::inline(writer)
        };
        tracing::debug!(target: "recording", deferred, "targeted recording writer");
        let mut state = Capture::new(output, fps, tx, privacy);
        if monitoring {
            state.clock = RecordingClock::Studio {
                fps: f64::from(fps),
                next: 0,
            };
        }
        state.studio = studio;
        let interruption = state.interruption.clone();
        *capture.lock().unwrap_or_else(|e| e.into_inner()) = Some(state);
        let diagnostics = tracing::enabled!(target: "recording", tracing::Level::DEBUG);
        let frames = capture.clone();
        stream
            .add_output_handler(
                move |sample: CMSampleBuffer, ty: SCStreamOutputType| {
                    if matches!(ty, SCStreamOutputType::Screen) {
                        receive_sample(&frames, 0, diagnostics, |active| active.receive(sample));
                    }
                },
                SCStreamOutputType::Screen,
            )
            .ok_or_else(|| anyhow!("cannot attach screen recorder"))?;
        for (enabled, kind) in [
            (settings.microphone, SCStreamOutputType::Microphone),
            (
                settings.system_audio || settings.application_audio,
                SCStreamOutputType::Audio,
            ),
        ] {
            if !enabled {
                continue;
            }
            let audio = capture.clone();
            stream
                .add_output_handler(
                    move |sample: CMSampleBuffer, ty: SCStreamOutputType| {
                        let source = if matches!(ty, SCStreamOutputType::Microphone) {
                            1
                        } else {
                            2
                        };
                        receive_sample(&audio, source, diagnostics, |active| active.audio(sample, ty));
                    },
                    kind,
                )
                .ok_or_else(|| anyhow!("cannot attach requested audio output"))?;
        }
        let stream = Arc::new(stream);
        let starting = stream.clone();
        let late = stream.clone();
        if let Err(err) = start_before_deadline(
            deadline,
            move || {
                starting
                    .start_capture()
                    .map_err(|e| anyhow!("cannot start recording: {e}"))
            },
            move || {
                let _ = late.stop_capture();
            },
        ) {
            let abandoned = capture.lock().unwrap_or_else(|e| e.into_inner()).take();
            drop(abandoned);
            return Err(err);
        }
        let started = wait_for_first_frame(rx, deadline).and_then(|()| {
            if deferred {
                let mut guard = capture.lock().unwrap_or_else(|e| e.into_inner());
                let active = guard
                    .as_mut()
                    .ok_or_else(|| anyhow!("recording stopped during startup"))?;
                active.first_frame.take();
                if let Some(error) = active
                    .error
                    .as_ref()
                    .map(|(message, _)| message.clone())
                    .or_else(|| active.output.failure())
                {
                    anyhow::bail!(error);
                }
                check_start_deadline(deadline)?;
            }
            Ok(())
        });
        if let Err(err) = started {
            let abandoned = capture.lock().unwrap_or_else(|e| e.into_inner()).take();
            let _ = stream.stop_capture();
            drop(abandoned);
            return Err(err);
        }
        let watchdog = if monitoring || deferred {
            match Watchdog::start(stream.clone(), capture.clone(), target) {
                Ok(guard) => Some(guard),
                Err(err) => {
                    let abandoned = capture.lock().unwrap_or_else(|e| e.into_inner()).take();
                    let _ = stream.stop_capture();
                    drop(abandoned);
                    return Err(err);
                }
            }
        } else {
            None
        };
        Ok(Self {
            stream,
            watchdog,
            interruption,
            output_path: output_path.to_owned(),
            capture,
        })
    }
}

impl VideoBackend for TargetedRecording {
    fn studio_interruption(&self) -> Option<Interruption> {
        self.interruption.get().copied()
    }

    fn stop(self: Box<Self>) -> Result<VideoMetadata> {
        self.stop_with_stats().map(|(metadata, _)| metadata)
    }

    fn stop_with_stats(self: Box<Self>) -> Result<(VideoMetadata, Option<VideoStats>)> {
        let stopped_at = Instant::now();
        // Fence new admissions before waiting for an in-progress target
        // lookup. The error delegate remains attached through stop_capture.
        if let Some(capture) = self.capture.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            capture.sealed = true;
            capture.output.close();
        }
        drop(self.watchdog);
        let (cursor, already_stopped) = {
            let mut active = self.capture.lock().unwrap_or_else(|e| e.into_inner());
            let c = active.as_mut().ok_or_else(|| anyhow!("recording is already stopped"))?;
            if let Some(error) = c.output.failure() {
                c.fail(error);
            }
            let cursor = c.studio.as_mut().map(Studio::stop_cursor).transpose();
            c.begin_stop(cursor)
        };
        let stopped = if already_stopped {
            Ok(())
        } else {
            self.stream.stop_capture()
        };
        // Take exclusive ownership before finalization. Late callbacks only see None.
        let capture = self
            .capture
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .ok_or_else(|| anyhow!("recording is already stopped"))?;
        let stop_error = stopped.err().map(|err| format!("cannot stop recording: {err}"));
        let (stats, duration) = capture.finish(stopped_at, stop_error, cursor)?;
        Ok((
            VideoMetadata {
                path: self.output_path,
                duration_ms: duration.as_millis() as u64,
                finalized: true,
            },
            Some(stats),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn callback_diagnostics_distinguish_wait_from_slow_work() {
        let mut times = CallbackTimes::default();
        for i in 0..100 {
            let wait = if i < 95 { 2 } else { 33 };
            let work = if i < 98 { 123 } else { 10_000 };
            times.observe(Duration::from_micros(wait), Duration::from_micros(wait + work));
        }
        assert_eq!(CallbackTimes::percentile_us(&times.wait, 95), 2);
        assert_eq!(CallbackTimes::percentile_us(&times.wait, 99), 64);
        assert_eq!(CallbackTimes::percentile_us(&times.elapsed, 95), 128);
        assert_eq!(CallbackTimes::percentile_us(&times.elapsed, 99), 16_384);
    }

    #[test]
    fn studio_watches_audio_independently_of_idle_screen_and_input_tracks() {
        let now = Instant::now();
        assert_eq!(Watchdog::stalled_audio(None, None), None);
        assert_eq!(Watchdog::stalled_audio(Some(now), Some(now)), None);
        assert_eq!(
            Watchdog::stalled_audio(Some(now - Duration::from_secs(2)), None),
            Some(Interruption::Microphone)
        );
        assert_eq!(
            Watchdog::stalled_audio(None, Some(now - Duration::from_secs(6))),
            Some(Interruption::Audio)
        );
    }

    #[test]
    fn selected_input_requires_one_matching_native_device() {
        let mic = AudioInputDevice {
            id: "external-input".into(),
            name: "Studio Mic".into(),
            is_default: false,
        };
        assert_eq!(microphone_id("Studio Mic", vec![mic.clone()]).unwrap(), mic.id);
        assert!(microphone_id("Other", vec![mic.clone()]).is_err());
        assert!(microphone_id("Studio Mic", vec![mic.clone(), mic]).is_err());
    }

    #[test]
    fn studio_clock_locks_motion_to_output_slots_without_filling_idle_time() {
        for fps in [30.0, 60.0, 120.0] {
            let mut clock = RecordingClock::Studio { fps, next: 0 };
            for n in 0..600 {
                let expected = n as f64 / fps;
                let jitter = [0.0, 0.15, -0.06, 0.3][n % 4] / fps;
                assert_eq!(clock.select(expected + jitter), Some(expected));
                assert_eq!(clock.select(expected + 0.4 / fps), None);
            }
            assert_eq!(clock.select(120.002), Some(120.0));
            assert_eq!(clock.select(120.003), None);
            assert_eq!(clock.select(120.0 + 1.0 / fps), Some(120.0 + 1.0 / fps));
        }
        let mut source = RecordingClock::Source(CapturePacer::new(30));
        assert_eq!(source.select(0.0), Some(0.0));
        assert_eq!(source.select(0.041), Some(0.041));
    }

    #[test]
    fn missed_refreshes_stay_on_their_slots_with_a_nonzero_host_clock() {
        let origin = 4_294_967.0;
        for fps in [30.0, 60.0, 120.0] {
            let mut clock = RecordingClock::Studio { fps, next: 0 };
            for slot in [0, 2, 3, 5, 6, 8, 10, 12, 599 * fps as u64, 599 * fps as u64 + 2] {
                let expected = slot as f64 / fps;
                let pts = origin + expected;
                assert_eq!(clock.select(pts - origin), Some(expected));
            }
        }
    }

    #[test]
    fn short_high_rate_gaps_do_not_cost_an_extra_refresh() {
        for fps in [60.0, 120.0] {
            let mut clock = RecordingClock::Studio { fps, next: 0 };
            for (position, slot) in [(0.0, 0), (2.7, 2), (3.9, 3), (4.1, 4), (6.6, 6), (7.0, 7), (63.8, 64)] {
                assert_eq!(clock.select(position / fps), Some(f64::from(slot) / fps));
            }
            assert_eq!(clock.select(64.1 / fps), None);
            assert_eq!(clock.select(65.0 / fps), Some(65.0 / fps));
        }
    }

    #[test]
    fn refuses_to_record_a_surface_from_an_outdated_privacy_generation() {
        let pool = screencapturekit::CVPixelBufferPool::create(64, 64, u32::from_be_bytes(*b"420f"), 2).unwrap();
        let buffer = super::super::tests::test_frame(&pool, 0);
        let protection = CapturePrivacy::display(1, (0.0, 0.0, 64.0, 64.0));
        let generation = blackout_generation();
        assert!(protection.protect(&buffer, generation));
        assert!(!protection.protect(&buffer, generation.wrapping_sub(1)));
    }

    #[test]
    fn studio_late_start_stops_only_the_abandoned_stream() {
        let (release, held) = mpsc::channel();
        let (stopped, signal) = mpsc::channel();
        let err = start_before_deadline(
            Instant::now() + Duration::from_millis(100),
            move || {
                held.recv().unwrap();
                Ok(())
            },
            move || stopped.send(()).unwrap(),
        )
        .unwrap_err();
        assert_eq!(err.to_string(), "recording startup timed out");
        release.send(()).unwrap();
        signal.recv_timeout(Duration::from_secs(2)).unwrap();
        let err = start_before_deadline(
            Instant::now() + Duration::from_secs(2),
            || Err(anyhow!("access denied")),
            || panic!("no recording to stop"),
        )
        .unwrap_err();
        assert_eq!(err.to_string(), "access denied");
    }

    #[test]
    fn late_display_response_cannot_enable_recording_after_timeout() {
        let expired = Instant::now();
        let (tx, rx) = mpsc::channel();
        tx.send(Ok(())).unwrap();
        assert!(wait_for_first_frame(rx, expired).is_err());

        let (tx, rx) = mpsc::channel();
        tx.send(Err(anyhow!("target disappeared"))).unwrap();
        let err = wait_for_first_frame(rx, Instant::now() + Duration::from_secs(5)).unwrap_err();
        assert_eq!(err.to_string(), "target disappeared");
    }

    #[test]
    fn studio_oversamples_30_fps_without_an_unbounded_capture_rate() {
        use ramulus_computer_core::video::{RecordingRegion, StudioOptions, VideoCodec, VideoQuality};

        let mut options = VideoOptions {
            target: VideoTarget::Display { display_id: 1 },
            fps: 30,
            codec: VideoCodec::H264,
            quality: VideoQuality::High,
            studio: None,
        };
        assert_eq!(capture_limit(&options), 30);
        options.studio = Some(StudioOptions::default());
        assert_eq!(capture_limit(&options), 60);
        options.studio.as_mut().unwrap().region = Some(RecordingRegion {
            x: 0,
            y: 0,
            width: 640,
            height: 480,
        });
        assert_eq!(capture_limit(&options), 60);
        options.target = VideoTarget::Window { window_id: 1, pid: 1 };
        assert_eq!(capture_limit(&options), 60);
        options.fps = 60;
        assert_eq!(capture_limit(&options), 0);
    }

    #[test]
    fn limits_refresh_bursts_only_for_studio_windows_at_120_fps() {
        use ramulus_computer_core::video::{StudioOptions, VideoCodec, VideoQuality};

        let mut options = VideoOptions {
            target: VideoTarget::Window { window_id: 1, pid: 1 },
            fps: 120,
            codec: VideoCodec::H264,
            quality: VideoQuality::High,
            studio: None,
        };
        assert_eq!(capture_limit(&options), 0);
        options.studio = Some(StudioOptions::default());
        assert_eq!(capture_limit(&options), 144);
        options.target = VideoTarget::Display { display_id: 1 };
        assert_eq!(capture_limit(&options), 0);
    }

    #[test]
    fn chooses_even_backing_pixels_without_truncating_the_content() {
        assert_eq!(recording_size(1280.0, 720.0, 2.0).unwrap(), (2560, 1440));
        assert_eq!(recording_size(1511.0, 949.0, 1.0).unwrap(), (1512, 950));
        assert_eq!(recording_size(2560.0, 1440.0, 2.0).unwrap(), (5120, 2880));
        for invalid in [f64::NAN, f64::INFINITY, -1.0, 0.0, 32768.0] {
            assert!(recording_size(invalid, 720.0, 2.0).is_err());
            assert!(recording_size(1280.0, 720.0, invalid).is_err());
        }
    }

    #[test]
    #[ignore = "requires macOS video encoding hardware"]
    fn sampler_failure_is_retained_before_or_after_the_watchdog() {
        use ramulus_computer_core::video::{StudioOptions, VideoCodec, VideoQuality};
        for (watchdog_first, missing_volume) in [(false, false), (true, false), (true, true)] {
            let dir = tempfile::tempdir().unwrap();
            let take = dir.path().join("take");
            std::fs::create_dir(&take).unwrap();
            let target = VideoTarget::Window { window_id: 1, pid: 1 };
            let options = VideoOptions {
                target,
                fps: 30,
                codec: VideoCodec::H264,
                quality: VideoQuality::High,
                studio: None,
            };
            let path = take.join("recording.mp4");
            let studio = Studio::prepare(
                &path,
                StudioOptions::default(),
                target,
                CGRect::new(0., 0., 512., 512.),
                (512, 512),
                None,
                Vec::new(),
            )
            .unwrap();
            let writer = Writer::new(&path, 512, 512, options).unwrap();
            let (tx, _) = mpsc::channel();
            let mut capture = Capture::new(Output::inline(writer), 30, tx, CapturePrivacy::window(1, Some(1)));
            capture.first_frame.take();
            capture.studio = Some(studio);
            let notification = capture.interruption.clone();
            assert!(notification.get().is_none());
            if missing_volume {
                std::fs::rename(&take, dir.path().join("offline")).unwrap();
            }
            if watchdog_first {
                capture.fail_track(Interruption::Input, "watchdog".into());
            }
            let (tracks, _) = capture.begin_stop(Err(anyhow!("sampler")));
            assert!(tracks.is_none());
            assert_eq!(
                capture.error.as_ref().unwrap().0,
                if watchdog_first { "watchdog" } else { "sampler" }
            );
            capture.fail_track(Interruption::Screen, "later".into());
            assert_eq!(notification.get(), Some(&Interruption::Input));
            if missing_volume {
                assert!(!dir.path().join("offline/studio.interrupted").exists());
                continue;
            }
            let marker = std::fs::read(take.join("studio.interrupted")).unwrap();
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&marker).unwrap()["reason"],
                "input"
            );
            assert!(!take.join("studio.json").exists());
        }
    }

    #[test]
    #[ignore = "requires macOS video encoding hardware"]
    fn preserves_early_window_changes_across_jitter_and_stop() {
        use ramulus_computer_core::video::{VideoCodec, VideoQuality};

        let dir = tempfile::tempdir().unwrap();
        let options = VideoOptions {
            target: VideoTarget::Window { window_id: 1, pid: 1 },
            fps: 30,
            codec: VideoCodec::H264,
            quality: VideoQuality::High,
            studio: None,
        };
        let writer = Writer::new(&dir.path().join("jitter.mp4"), 512, 512, options).unwrap();
        let (tx, rx) = mpsc::channel();
        let mut capture = Capture::new(Output::inline(writer), 30, tx, CapturePrivacy::window(1, Some(1)));
        let pool = screencapturekit::CVPixelBufferPool::create(512, 512, u32::from_be_bytes(*b"420f"), 6).unwrap();
        // Changes arrive one 120 Hz refresh early. Keep only the latest
        // change for each slot, including the one just before stop.
        for (index, ms) in [0, 8, 25, 58, 92].into_iter().enumerate() {
            let buffer = super::super::tests::test_frame(&pool, index);
            let sample =
                CMSampleBuffer::create_for_image_buffer(&buffer, CMTime::new(ms, 1000), CMTime::new(8, 1000)).unwrap();
            capture.receive(sample);
        }
        rx.try_recv().unwrap().unwrap();
        assert!(capture.error.is_none(), "{:?}", capture.error);
        let start = capture.origin.unwrap().1;
        assert!(capture.deferred.is_some());
        capture.checkpoint_idle(start + Duration::from_millis(298)).unwrap();
        assert!(capture.deferred.is_some());
        capture.begin_stop(Ok(None));
        let late = super::super::tests::test_frame(&pool, 5);
        capture.receive(
            CMSampleBuffer::create_for_image_buffer(&late, CMTime::new(500, 1000), CMTime::new(8, 1000)).unwrap(),
        );
        let elapsed = Duration::from_millis(125);
        capture.flush_deferred(elapsed.as_secs_f64()).unwrap();
        let (stats, _) = capture
            .output
            .drain(&mut capture.studio)
            .unwrap()
            .0
            .finish(elapsed, capture.source_frames)
            .unwrap();
        assert_eq!(stats.source_frames, 5);
        assert_eq!(stats.frames, 4);
        assert_eq!(stats.dropped_frames, 0);
    }

    #[test]
    #[ignore = "requires macOS video encoding hardware"]
    fn queued_studio_start_requires_the_first_frame_clock_checkpoint() -> Result<()> {
        use ramulus_computer_core::video::{StudioOptions, VideoCodec, VideoQuality};
        let pool = screencapturekit::CVPixelBufferPool::create(512, 512, u32::from_be_bytes(*b"420f"), 2).unwrap();
        for blocked in [true, false] {
            let dir = tempfile::tempdir()?;
            let path = dir.path().join("recording.mp4");
            let target = VideoTarget::Display { display_id: 42 };
            let mut studio = Some(Studio::prepare(
                &path,
                StudioOptions::default(),
                target,
                CGRect::new(0., 0., 512., 512.),
                (512, 512),
                None,
                Vec::new(),
            )?);
            let writer = Writer::new(
                &path,
                512,
                512,
                VideoOptions {
                    target,
                    fps: 30,
                    codec: VideoCodec::H264,
                    quality: VideoQuality::High,
                    studio: Some(Default::default()),
                },
            )?;
            let (tx, rx) = mpsc::channel();
            let mut output = Output::queued(writer, &mut studio, tx)?;
            let clock = dir.path().join("studio.clock.json");
            output.stage_clock(studio.as_mut().unwrap().first_screen(Instant::now())?)?;
            assert!(!clock.exists());
            if blocked {
                std::fs::write(dir.path().join("studio.clock.json.partial"), [])?;
            }
            output.video(super::super::tests::test_frame(&pool, 0), 0.0, blackout_generation())?;
            let ready = rx.recv_timeout(Duration::from_secs(5))?;
            assert_eq!(ready.is_err(), blocked);
            assert_eq!(clock.exists(), !blocked);
            let (writer, failure) = output.drain(&mut studio)?;
            let studio = studio.unwrap();
            assert_eq!(failure.is_some(), blocked);
            if blocked {
                assert_eq!(studio.track_failure().unwrap().0, Interruption::Screen);
                assert!(!dir.path().join("studio.json").exists());
            } else {
                let (_, duration) = writer.finish(Duration::from_millis(100), 1)?;
                studio.finish(duration, Default::default())?;
                let checkpoint: serde_json::Value = serde_json::from_slice(&std::fs::read(clock)?)?;
                let manifest: serde_json::Value =
                    serde_json::from_slice(&std::fs::read(dir.path().join("studio.json"))?)?;
                assert_eq!(manifest["screenStartedAtMs"], checkpoint["screenStartedAtMs"]);
            }
        }
        Ok(())
    }

    #[test]
    #[ignore = "requires macOS video encoding hardware"]
    fn queued_capture_drains_then_appends_the_last_paced_change() {
        use ramulus_computer_core::video::{VideoCodec, VideoQuality};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("queued.mp4");
        let options = VideoOptions {
            target: VideoTarget::Display { display_id: 1 },
            fps: 30,
            codec: VideoCodec::H264,
            quality: VideoQuality::High,
            studio: None,
        };
        let writer = Writer::new(&path, 512, 512, options).unwrap();
        let (tx, rx) = mpsc::channel();
        let output = Output::queued(writer, &mut None, tx.clone()).unwrap();
        let mut capture = Capture::new(output, 30, tx, CapturePrivacy::display(1, (0., 0., 512., 512.)));
        let pool = screencapturekit::CVPixelBufferPool::create(512, 512, u32::from_be_bytes(*b"420f"), 6).unwrap();
        for (n, ms) in [1_000, 1_034, 1_042].into_iter().enumerate() {
            let buffer = super::super::tests::test_frame(&pool, n);
            let sample =
                CMSampleBuffer::create_for_image_buffer(&buffer, CMTime::new(ms, 1000), CMTime::new(8, 1000)).unwrap();
            capture.receive(sample);
        }
        rx.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
        assert!(capture.deferred.is_some());
        let stop = capture.origin.unwrap().1 + Duration::from_millis(120);
        capture.output.close();
        let (stats, duration) = capture.finish(stop, None, None).unwrap();
        assert_eq!(stats.source_frames, 3);
        assert_eq!(stats.frames, 3);
        assert_eq!(stats.dropped_frames, 0);
        assert_eq!(duration, Duration::from_millis(120));
        assert!(path.metadata().unwrap().len() > 0);
    }

    #[test]
    #[ignore = "requires macOS video encoding hardware"]
    fn encodes_motion_at_high_cadence() {
        use ramulus_computer_core::video::{VideoCodec, VideoQuality};

        let dir = tempfile::tempdir().unwrap();
        for (codec, fps) in [
            (VideoCodec::H264, 30),
            (VideoCodec::H264, 60),
            (VideoCodec::H264, 120),
            (VideoCodec::Hevc, 120),
        ] {
            let path = dir.path().join(format!("motion-{codec:?}-{fps}.mp4"));
            let options = VideoOptions {
                target: VideoTarget::Display { display_id: 1 },
                fps,
                codec,
                quality: VideoQuality::High,
                studio: None,
            };
            let writer = Writer::new(&path, 1920, 1080, options).unwrap();
            let (tx, rx) = mpsc::channel();
            let mut capture = Capture::new(
                Output::inline(writer),
                fps,
                tx,
                CapturePrivacy::display(1, (0.0, 0.0, 1920.0, 1080.0)),
            );
            capture.clock = RecordingClock::Studio {
                fps: f64::from(fps),
                next: 0,
            };
            // Use the same bi-planar, full-range buffers as ScreenCaptureKit.
            let pool =
                screencapturekit::CVPixelBufferPool::create(1920, 1080, u32::from_be_bytes(*b"420f"), 6).unwrap();
            let start = Instant::now();
            // Feed 120 Hz into each profile, including a non-zero clock origin.
            for n in 0..240 {
                let seconds = f64::from(n) / 120.0;
                std::thread::sleep(Duration::from_secs_f64(seconds).saturating_sub(start.elapsed()));
                let buffer = super::super::tests::test_frame(&pool, n as usize);
                let sample = CMSampleBuffer::create_for_image_buffer(
                    &buffer,
                    CMTime::new(12_000 + i64::from(n), 120),
                    CMTime::new(1, 120),
                )
                .unwrap();
                capture.receive(sample);
            }
            rx.try_recv().unwrap().unwrap();
            assert!(capture.error.is_none(), "{:?}", capture.error);
            capture.flush_deferred(2.0).unwrap();
            let (stats, _) = capture
                .output
                .drain(&mut capture.studio)
                .unwrap()
                .0
                .finish(Duration::from_secs(2), capture.source_frames)
                .unwrap();
            assert_eq!(stats.source_frames, 240);
            assert!(stats.frames <= u64::from(fps) * 2);
            eprintln!("{stats:?}");
            assert!(path.metadata().unwrap().len() > 1024);
            assert!(stats.average_fps >= f64::from(fps) * 0.95);
        }
    }
}
