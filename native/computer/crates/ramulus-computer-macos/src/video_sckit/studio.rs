// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! Optional Studio sidecars for the targeted screen recorder. The video remains
//! a normal silent MP4. The manifest is committed only after all tracks close.

mod audio;
mod input_scope;
mod pointer;
mod shortcuts;
#[cfg(test)]
pub(super) use audio::{Track, WavFile};
pub(super) use pointer::Tracks as InputTracks;
pub(super) use shortcuts::shortcut_access;

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, ensure, Result};
use ramulus_computer_core::blackout::BlackoutConfig;
use ramulus_computer_core::video::{StudioOptions, VideoTarget};
use screencapturekit::cg::CGRect;
use screencapturekit::cm::{CMClock, CMTime};
use screencapturekit::prelude::{CMSampleBuffer, SCStreamOutputType};
use serde_json::json;

use crate::stream_source::{blackout_generation, global_blackout_masker};

// A window can switch documents without changing its owner or geometry.
// Match titles like the Host and never include them in errors or sidecars.
fn protected_window(cfg: &BlackoutConfig, window: &crate::windows::WindowDescription) -> bool {
    if !cfg.is_active() || cfg.blocked_apps.is_empty() {
        return false;
    }
    if cfg.matches_app(&window.app_name) {
        return true;
    }
    let title = window.title.to_lowercase();
    let owner = window.app_name.to_lowercase();
    cfg.blocked_apps.iter().any(|entry| {
        let pattern = entry.trim().to_lowercase();
        !pattern.is_empty() && (title.contains(&pattern) || owner.contains(&pattern))
    })
}

fn validate_window_masks(target: VideoTarget, cfg: &BlackoutConfig) -> Result<()> {
    if matches!(target, VideoTarget::Window { .. }) && cfg.is_active() {
        ensure!(
            !cfg.custom_rects.iter().any(|rect| rect.display_id.is_some()),
            "cannot project a display mask onto a moving window"
        );
    }
    Ok(())
}

// A desktop-independent window filter scopes frames to one window but sound to
// its entire owning application. No screen geometry can redact that audio.
pub(super) struct ApplicationAudio {
    window_id: u32,
    pid: i32,
    application: String,
    bundle: String,
}

impl ApplicationAudio {
    pub(super) fn new(window_id: u32, pid: i32, application: String, bundle: String) -> Self {
        Self {
            window_id,
            pid,
            application,
            bundle,
        }
    }

    fn validate(&self, desc: &crate::windows::WindowDescription, cfg: &BlackoutConfig) -> Result<()> {
        ensure!(
            self.window_id > 0
                && self.pid > 0
                && desc.window_id == self.window_id
                && desc.pid == self.pid
                && desc.is_on_screen
                && desc.layer == 0
                && desc.alpha > 0.0
                && !desc.app_name.trim().is_empty()
                && !self.application.trim().is_empty(),
            "application audio requires a verified visible window owner"
        );
        ensure!(
            (!cfg.is_active()
                || (cfg.custom_rects.is_empty() && (cfg.blocked_apps.is_empty() || !self.bundle.trim().is_empty())))
                && !protected_window(cfg, desc)
                && !cfg.matches_app(&self.application)
                && !cfg.matches_app(&self.bundle),
            "application audio is unavailable on a protected window"
        );
        Ok(())
    }

    fn verify(&self) -> Result<()> {
        let desc =
            crate::windows::describe_window(self.window_id).ok_or_else(|| anyhow!("recording window disappeared"))?;
        self.validate(&desc, &global_blackout_masker().config())
    }
}

#[derive(Default)]
pub(super) struct Tracks {
    mic: Option<audio::Track>,
    system: Option<audio::Track>,
    failure: Arc<OnceLock<(Interruption, Instant)>>,
}

impl Tracks {
    pub(super) fn ready(&self) -> bool {
        self.mic.as_ref().is_none_or(audio::Track::started) && self.system.as_ref().is_none_or(audio::Track::started)
    }

    pub(super) fn record_failure(&self, reason: Interruption) {
        let _ = self.failure.set((reason, Instant::now()));
    }

    pub(super) fn push(&mut self, sample: &CMSampleBuffer, ty: SCStreamOutputType, origin: f64) -> Result<()> {
        let (track, reason) = match ty {
            SCStreamOutputType::Microphone => (self.mic.as_mut(), Interruption::Microphone),
            SCStreamOutputType::Audio => (self.system.as_mut(), Interruption::Audio),
            _ => return Err(anyhow!("unexpected audio output")),
        };
        track
            .ok_or_else(|| anyhow!("unexpected audio output"))?
            .push(sample, origin)
            .inspect_err(|_| self.record_failure(reason))
    }

    pub(super) fn checkpoint(&mut self) {
        for track in [&mut self.mic, &mut self.system].into_iter().flatten() {
            if track.started() {
                if let Err(err) = track.write_header() {
                    tracing::warn!(target: "recording", %err, "could not checkpoint interrupted audio");
                }
            }
        }
    }
}

// Compute the clock and start input sampling at capture time. Only the
// immutable checkpoint crosses to the writer, never the input sampler.
#[must_use = "publish the first screen clock before reporting readiness"]
pub(super) struct ScreenClock {
    root: PathBuf,
    ms: u64,
}

impl ScreenClock {
    pub(super) fn publish(self) -> Result<()> {
        publish(
            &self.root,
            "studio.clock.json",
            &json!({"version": 1, "screenStartedAtMs": self.ms}),
        )
    }
}

pub(super) struct Studio {
    root: PathBuf,
    pub(super) tracks: Tracks,
    // The FIFO owns the WAVs until drain. Keep the original track and time
    // even when a different callback observes the worker error first.
    failure: Arc<OnceLock<(Interruption, Instant)>>,
    application: Option<ApplicationAudio>,
    cursor: Option<pointer::Sampler>,
    pending_cursor: Option<(Option<File>, pointer::Scope)>,
    options: StudioOptions,
    generation: u64,
    first_screen_ms: Option<u64>,
    geometry: Option<pointer::Display>,
    protected_target: Option<(u32, i32)>,
}

pub(super) use ramulus_computer_core::video::StudioInterruption as Interruption;

fn create(path: &Path) -> Result<File> {
    Ok(OpenOptions::new().create_new(true).write(true).mode(0o600).open(path)?)
}

fn publish(root: &Path, name: &str, data: &serde_json::Value) -> Result<()> {
    let tmp = root.join(format!("{name}.partial"));
    let mut file = create(&tmp)?;
    writeln!(file, "{data}")?;
    file.sync_all()?;
    std::fs::rename(tmp, root.join(name))?;
    File::open(root)?.sync_all()?;
    Ok(())
}

impl Studio {
    pub fn prepare(
        output: &Path,
        options: StudioOptions,
        target: VideoTarget,
        frame: CGRect,
        pixels: (u32, u32),
        application: Option<ApplicationAudio>,
        blocked: Vec<i32>,
    ) -> Result<Self> {
        options.validate(target).map_err(|msg| anyhow!(msg))?;
        ensure!(
            options.application_audio == application.is_some(),
            "application audio filter missing"
        );
        if let Some(owner) = &application {
            ensure!(
                matches!(target, VideoTarget::Window { window_id,pid } if window_id == owner.window_id && pid == owner.pid),
                "application audio owner mismatch"
            );
        }
        let root = output
            .parent()
            .ok_or_else(|| anyhow!("Studio needs an output directory"))?
            .to_owned();
        for name in [
            "studio.json",
            "studio.json.partial",
            "studio.clock.json",
            "studio.clock.json.partial",
            "studio.interrupted",
            "studio.interrupted.partial",
            "recording.mp4",
            "cursor.jsonl",
            "mic.wav",
            "system.wav",
        ] {
            ensure!(
                !root.join(name).try_exists()?,
                "Studio needs a fresh recording directory"
            );
        }
        let generation = blackout_generation();
        let cfg = global_blackout_masker().config();
        validate_window_masks(target, &cfg)?;
        let protected_target = match target {
            VideoTarget::Window { window_id, pid } if cfg.is_active() && !cfg.blocked_apps.is_empty() => {
                Some((window_id, pid))
            }
            _ => None,
        };
        if let Some(owner) = &application {
            owner.verify()?;
        }
        if options.system_audio {
            ensure!(
                !cfg.is_active() || (cfg.custom_rects.is_empty() && cfg.blocked_apps.is_empty()),
                "system audio cannot be isolated on a protected display"
            );
        }
        let pending_cursor = if options.cursor_events || options.shortcut_hints {
            let scope = pointer::Scope::prepare(target, frame, pixels, &options, generation, blocked)?;
            let file = options
                .cursor_events
                .then(|| create(&root.join("cursor.jsonl")))
                .transpose()?;
            Some((file, scope))
        } else {
            None
        };
        let geometry = match target {
            VideoTarget::Display { display_id } if options.region.is_some() || options.cursor_events => {
                Some(pointer::Display::for_frame(display_id, frame)?)
            }
            _ => None,
        };
        let mic = if options.microphone {
            Some(audio::Track::new(create(&root.join("mic.wav"))?, true)?)
        } else {
            None
        };
        let system = if options.system_audio || options.application_audio {
            Some(audio::Track::new(create(&root.join("system.wav"))?, false)?)
        } else {
            None
        };
        let failure = Arc::default();
        Ok(Self {
            root,
            tracks: Tracks {
                mic,
                system,
                failure: Arc::clone(&failure),
            },
            failure,
            application,
            cursor: None,
            pending_cursor,
            options,
            generation,
            first_screen_ms: None,
            geometry,
            protected_target,
        })
    }

    pub fn track_failure(&self) -> Option<(Interruption, Instant)> {
        self.failure.get().copied()
    }

    pub fn verify_scope(&mut self) -> Result<()> {
        self.check_scope().inspect_err(|_| {
            let _ = self.failure.set((self.scope_failure(), Instant::now()));
        })
    }

    fn check_scope(&mut self) -> Result<()> {
        if let Some(sampler) = &mut self.cursor {
            sampler.verify_running()?;
        }
        ensure!(
            self.generation == blackout_generation(),
            "recording protection policy changed"
        );
        if let Some(owner) = &self.application {
            owner.verify()?;
        } else if let Some((id, pid)) = self.protected_target {
            let window = crate::windows::describe_window(id).ok_or_else(|| anyhow!("recording window unavailable"))?;
            ensure!(
                window.pid == pid
                    && window.is_on_screen
                    && !protected_window(&global_blackout_masker().config(), &window),
                "recording window unavailable"
            );
        }
        if let Some(display) = &self.geometry {
            display.verify()?;
        }
        Ok(())
    }

    /// Translate the first protected video's presentation time to the
    /// monotonic sampling clock. Do not subtract an assumed encoder latency.
    pub fn origin(&self, pts: f64) -> Result<Instant> {
        #[link(name = "CoreMedia", kind = "framework")]
        extern "C" {
            fn CMClockGetTime(clock: *const std::ffi::c_void) -> CMTime;
        }
        let clock = CMClock::host_time_clock();
        // SAFETY: clock owns a retained host clock for the duration of the call.
        let host_time = unsafe { CMClockGetTime(clock.as_ptr()) };
        let now = Instant::now();
        host_time
            .as_seconds()
            .and_then(|time| input_scope::clock_offset(time, pts))
            .and_then(|lag| now.checked_sub(lag))
            .ok_or_else(|| anyhow!("cannot verify Studio sample clock"))
    }

    pub fn first_screen(&mut self, start: Instant) -> Result<ScreenClock> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?;
        let ms = now
            .checked_sub(start.elapsed())
            .ok_or_else(|| anyhow!("invalid screen clock"))?
            .as_millis() as u64;
        if let Some((file, scope)) = self.pending_cursor.take() {
            self.cursor = Some(pointer::Sampler::start(file, start, scope)?);
        }
        self.first_screen_ms = Some(ms);
        Ok(ScreenClock {
            root: self.root.clone(),
            ms,
        })
    }

    pub fn ready(&self) -> bool {
        self.first_screen_ms.is_some() && self.tracks.ready()
    }

    pub fn stop_cursor(&mut self) -> Result<pointer::Tracks> {
        self.cursor
            .take()
            .map(|mut task| task.end())
            .transpose()
            .map(Option::unwrap_or_default)
    }

    pub fn scope_failure(&self) -> Interruption {
        if self.options.cursor_events || self.options.shortcut_hints {
            Interruption::Input
        } else {
            Interruption::Target
        }
    }

    pub fn interrupt(&self, reason: Interruption) {
        if publish(
            &self.root,
            "studio.interrupted",
            &json!({"version": 1, "reason": reason}),
        )
        .is_err()
        {
            // Even an empty legacy marker lets the Host drain a failed writer.
            let _ = create(&self.root.join("studio.interrupted"));
        }
    }

    pub fn finish_interrupted(self, duration: Duration) {
        // Each WAV has its own playable prefix, even if another track failed.
        for track in [self.tracks.mic, self.tracks.system].into_iter().flatten() {
            let _ = track.finish(duration.as_secs_f64());
        }
    }

    pub fn finish(mut self, duration: Duration, tracks: pointer::Tracks) -> Result<()> {
        if let Err(err) = self.verify_scope() {
            self.interrupt(self.scope_failure());
            self.finish_interrupted(duration);
            return Err(err);
        }
        // An immediate pause can beat the watchdog. Flush both independent
        // prefixes and publish the failed track before returning the error.
        let seal = |track: audio::Track| track.finish(duration.as_secs_f64());
        let mic = self.tracks.mic.take().map(seal).transpose();
        let system = self.tracks.system.take().map(seal).transpose();
        let mic = mic.inspect_err(|_| self.interrupt(Interruption::Microphone))?;
        let system = system.inspect_err(|_| self.interrupt(Interruption::Audio))?;
        let mut manifest = json!({"version":1,"screenStartedAtMs":self.first_screen_ms,"durationMs":duration.as_millis() as u64,
            "mic":mic,"system":system,"applicationAudio":self.options.application_audio,"cursorEvents":tracks.count,"cursorEmbedded":!self.options.hide_cursor,"region":self.options.region});
        if self.options.shortcut_hints {
            let end = duration.as_millis() as u64;
            manifest["shortcuts"] = tracks
                .hints
                .items
                .into_iter()
                .filter_map(|(ms, until, action)| {
                    let until = until.min(end);
                    (ms < until).then(|| json!({"ms":ms,"endMs":until,"action":action.label()}))
                })
                .collect::<Vec<_>>()
                .into();
        }
        publish(&self.root, "studio.json", &manifest)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn studio_never_projects_display_masks_into_window_coordinates() {
        use ramulus_computer_core::blackout::{BlackoutMode, BlackoutRect};
        let mut cfg = BlackoutConfig {
            custom_rects: vec![BlackoutRect {
                x: 0.,
                y: 0.,
                width: 0.2,
                height: 0.2,
                display_id: Some(9),
                normalized: true,
                label: None,
            }],
            ..Default::default()
        };
        let window = VideoTarget::Window { window_id: 7, pid: 11 };
        assert!(validate_window_masks(window, &cfg).is_err());
        assert!(validate_window_masks(VideoTarget::Display { display_id: 9 }, &cfg).is_ok());
        cfg.mode = BlackoutMode::Off;
        assert!(validate_window_masks(window, &cfg).is_ok());
        cfg.mode = BlackoutMode::MaskOnly;
        cfg.custom_rects[0].display_id = None;
        assert!(validate_window_masks(window, &cfg).is_ok());
    }

    #[test]
    fn studio_application_audio_rejects_masks_owner_changes_and_inactive_windows() {
        use crate::windows::{WindowBounds, WindowDescription};
        use ramulus_computer_core::blackout::BlackoutRect;
        let source = ApplicationAudio::new(7, 11, "Sample App".into(), "com.example.sample".into());
        let window = WindowDescription {
            window_id: 7,
            pid: 11,
            app_name: "Example Window Owner".into(),
            title: String::new(),
            bounds: WindowBounds {
                x: 0.,
                y: 0.,
                width: 100.,
                height: 80.,
            },
            layer: 0,
            is_on_screen: true,
            alpha: 1.,
        };
        let mut cfg = BlackoutConfig::default();
        assert!(source.validate(&window, &cfg).is_ok());
        for changed in [
            WindowDescription {
                pid: 22,
                ..window.clone()
            },
            WindowDescription {
                window_id: 12,
                ..window.clone()
            },
            WindowDescription {
                layer: 1,
                ..window.clone()
            },
            WindowDescription {
                is_on_screen: false,
                ..window.clone()
            },
            WindowDescription {
                alpha: 0.,
                ..window.clone()
            },
            WindowDescription {
                app_name: String::new(),
                ..window.clone()
            },
        ] {
            assert!(source.validate(&changed, &cfg).is_err());
        }
        for blocked in ["com.example.sample", "Sample App", "Example Window Owner"] {
            cfg.blocked_apps = vec![blocked.into()];
            assert!(source.validate(&window, &cfg).is_err());
        }
        cfg.blocked_apps = vec!["Other app".into()];
        let mut document = window.clone();
        document.title = "Public document".into();
        assert!(source.validate(&document, &cfg).is_ok());
        document.title = "Account — OTHER APP".into();
        assert!(source.validate(&document, &cfg).is_err());
        let unknown = ApplicationAudio::new(7, 11, "Sample App".into(), String::new());
        assert!(unknown.validate(&window, &cfg).is_err());
        assert!(source.validate(&window, &cfg).is_ok());
        cfg.custom_rects = vec![BlackoutRect {
            x: 0.,
            y: 0.,
            width: 20.,
            height: 20.,
            display_id: Some(9),
            normalized: false,
            label: None,
        }];
        assert!(source.validate(&window, &cfg).is_err());
    }

    #[test]
    fn studio_application_audio_cannot_start_without_a_matching_sck_filter() {
        let dir = tempfile::tempdir().unwrap();
        let screen = dir.path().join("recording.mp4");
        for owner in [
            None,
            Some(ApplicationAudio::new(7, 11, "App".into(), "com.example.app".into())),
        ] {
            assert!(Studio::prepare(
                &screen,
                StudioOptions {
                    application_audio: true,
                    ..Default::default()
                },
                VideoTarget::Window { window_id: 7, pid: 22 },
                CGRect::new(0., 0., 120., 120.),
                (240, 240),
                owner,
                Vec::new()
            )
            .is_err());
        }
        assert!(!dir.path().join("system.wav").exists());
    }

    #[test]
    fn studio_checkpoints_the_first_frame_and_reports_loss_without_input_tracks() {
        for (microphone, reason, label) in [
            (false, Interruption::Screen, "screen"),
            (false, Interruption::Target, "target"),
            (true, Interruption::Microphone, "microphone"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let mut studio = Studio::prepare(
                &dir.path().join("recording.mp4"),
                StudioOptions {
                    microphone,
                    ..Default::default()
                },
                VideoTarget::Display { display_id: 42 },
                CGRect::new(0., 0., 120., 120.),
                (240, 240),
                None,
                Vec::new(),
            )
            .unwrap();
            let read = |name| {
                serde_json::from_slice::<serde_json::Value>(&std::fs::read(dir.path().join(name)).unwrap()).unwrap()
            };
            assert!(studio.origin(f64::NAN).is_err());
            let origin = Instant::now() - Duration::from_millis(250);
            let before = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
            let clock = studio.first_screen(origin).unwrap();
            assert!(!dir.path().join("studio.clock.json").exists());
            clock.publish().unwrap();
            let ms = studio.first_screen_ms.unwrap();
            assert!(ms > 0 && ms <= before - 249);
            assert_eq!(read("studio.clock.json"), json!({"version":1,"screenStartedAtMs":ms}));
            studio.interrupt(reason);
            assert_eq!(read("studio.interrupted"), json!({"version":1,"reason":label}));
            assert!(!dir.path().join("studio.json").exists());
        }
    }

    #[test]
    fn queued_audio_failure_survives_track_transfer_and_keeps_the_first_reason() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = Studio::prepare(
            &dir.path().join("recording.mp4"),
            StudioOptions {
                microphone: true,
                ..Default::default()
            },
            VideoTarget::Display { display_id: 42 },
            CGRect::new(0., 0., 120., 120.),
            (240, 240),
            None,
            Vec::new(),
        )
        .unwrap();
        let tracks = std::mem::take(&mut studio.tracks);
        assert!(!tracks.ready());
        let failed_at = Instant::now();
        tracks.failure.set((Interruption::Microphone, failed_at)).unwrap();
        tracks.record_failure(Interruption::Screen);
        assert_eq!(studio.track_failure(), Some((Interruption::Microphone, failed_at)));
        studio.tracks = tracks;
        assert!(studio.failure.set((Interruption::Input, Instant::now())).is_err());
        assert_eq!(studio.track_failure(), Some((Interruption::Microphone, failed_at)));
    }

    #[test]
    fn studio_reports_a_failed_microphone_seal_when_pause_beats_the_watchdog() {
        let dir = tempfile::tempdir().unwrap();
        let mut studio = Studio::prepare(
            &dir.path().join("recording.mp4"),
            StudioOptions {
                microphone: true,
                ..Default::default()
            },
            VideoTarget::Display { display_id: 42 },
            CGRect::new(0., 0., 120., 120.),
            (240, 240),
            None,
            Vec::new(),
        )
        .unwrap();
        studio.first_screen(Instant::now()).unwrap().publish().unwrap();
        assert!(studio.finish(Duration::from_millis(725), Default::default()).is_err());
        let interrupted = std::fs::read(dir.path().join("studio.interrupted")).unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&interrupted).unwrap(),
            json!({"version":1,"reason":"microphone"})
        );
        assert!(!dir.path().join("studio.json").exists());
    }

    #[test]
    fn studio_publishes_only_complete_sidecars_and_refuses_existing_projects() {
        let dir = tempfile::tempdir().unwrap();
        let screen = dir.path().join("recording.mp4");
        let open = || {
            Studio::prepare(
                &screen,
                StudioOptions::default(),
                VideoTarget::Window { window_id: 42, pid: 23 },
                CGRect::new(0., 0., 120., 120.),
                (240, 240),
                None,
                Vec::new(),
            )
        };
        let mut studio = open().unwrap();
        assert!(!studio.ready());
        studio.first_screen(Instant::now()).unwrap().publish().unwrap();
        assert!(studio.ready());
        assert!(!dir.path().join("studio.json").exists());
        studio.finish(Duration::from_millis(725), Default::default()).unwrap();
        let data: serde_json::Value =
            serde_json::from_slice(&std::fs::read(dir.path().join("studio.json")).unwrap()).unwrap();
        assert_eq!(data["durationMs"], 725);
        assert!(data["screenStartedAtMs"].is_u64());
        let checkpoint: serde_json::Value =
            serde_json::from_slice(&std::fs::read(dir.path().join("studio.clock.json")).unwrap()).unwrap();
        assert_eq!(data["screenStartedAtMs"], checkpoint["screenStartedAtMs"]);
        assert_eq!(data["cursorEmbedded"], true);
        assert!(data["mic"].is_null() && data["system"].is_null());
        assert!(!dir.path().join("cursor.jsonl").exists());
        assert!(open().is_err());
    }
}
