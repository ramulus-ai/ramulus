// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! Record only verified samples. Never fall back to desktop trajectories.
//! Both optional tracks start at the first protected frame's clock origin.

use std::fs::File;
use std::io::{BufWriter, Write};
use std::sync::mpsc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::input_scope::{Bounds, Chord, Hints, Hit, Surface};
use super::{protected_window, shortcuts};
use crate::stream_source::{blackout_generation, global_blackout_masker};
use crate::windows::{WindowBounds, WindowDescription};
use anyhow::{anyhow, ensure, Result};
use core_graphics::display::CGDisplay;
use ramulus_computer_core::blackout::BlackoutConfig;
use ramulus_computer_core::cursor_shape::SystemCursorShape;
use ramulus_computer_core::video::{StudioOptions, VideoTarget};
use screencapturekit::cg::CGRect;
use serde_json::json;

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn CGEventSourceButtonState(state: i32, button: u32) -> bool;
}

impl From<&WindowBounds> for Bounds {
    fn from(b: &WindowBounds) -> Self {
        Self {
            x: b.x,
            y: b.y,
            width: b.width,
            height: b.height,
        }
    }
}

#[derive(PartialEq)]
pub(super) struct Display {
    id: u32,
    frame: Bounds,
    mode: (u64, u64, f64),
}

impl Display {
    pub(super) fn verify(&self) -> Result<()> {
        ensure!(Self::read(self.id)? == *self, "display geometry changed");
        Ok(())
    }

    pub(super) fn for_frame(id: u32, frame: CGRect) -> Result<Self> {
        let display = Self::read(id)?;
        let bounds = display.frame;
        ensure!(
            (bounds.x, bounds.y, bounds.width, bounds.height)
                == (frame.origin.x, frame.origin.y, frame.size.width, frame.size.height),
            "studio_region_changed"
        );
        Ok(display)
    }

    pub(super) fn read(id: u32) -> Result<Self> {
        let display = CGDisplay::new(id);
        ensure!(display.is_active() && !display.is_in_mirror_set(), "ambiguous display");
        let mode = display
            .display_mode()
            .ok_or_else(|| anyhow!("display mode unavailable"))?;
        let b = display.bounds();
        let frame = Bounds {
            x: b.origin.x,
            y: b.origin.y,
            width: b.size.width,
            height: b.size.height,
        };
        ensure!(
            frame.valid() && mode.pixel_width() > 0 && mode.pixel_height() > 0,
            "invalid display geometry"
        );
        Ok(Self {
            id,
            frame,
            mode: (mode.pixel_width(), mode.pixel_height(), display.rotation()),
        })
    }
}

pub(super) struct Scope {
    target: VideoTarget,
    generation: u64,
    display: Display,
    source: Bounds,
    pixels: (u32, u32),
    excluded: Vec<u32>,
    hints: bool,
    cfg: BlackoutConfig,
    // Owners whose registered application name or bundle is excluded by
    // ScreenCaptureKit may have a different WindowServer name.
    blocked: Vec<i32>,
}

fn window_matches(w: &WindowDescription, pid: i32, size: Bounds) -> bool {
    w.pid == pid
        && w.layer == 0
        && w.is_on_screen
        && w.alpha > 0.
        && !w.app_name.trim().is_empty()
        && (w.bounds.width - size.width).abs() <= 0.5
        && (w.bounds.height - size.height).abs() <= 0.5
}

fn owner_allowed(cfg: &BlackoutConfig, pid: i32) -> bool {
    !cfg.is_active()
        || cfg.blocked_apps.is_empty()
        || crate::apps::bundle_id_for_pid(pid).is_some_and(|id| !id.trim().is_empty() && !cfg.matches_app(&id))
}

impl Scope {
    pub fn prepare(
        target: VideoTarget,
        frame: CGRect,
        pixels: (u32, u32),
        options: &StudioOptions,
        generation: u64,
        blocked: Vec<i32>,
    ) -> Result<Self> {
        let cfg = global_blackout_masker().config();
        ensure!(
            !cfg.is_active() || cfg.custom_rects.is_empty(),
            "input tracks unavailable with protected areas"
        );
        let frame = Bounds {
            x: frame.origin.x,
            y: frame.origin.y,
            width: frame.size.width,
            height: frame.size.height,
        };
        let crop = options.region.map(|r| Bounds {
            x: r.x.into(),
            y: r.y.into(),
            width: r.width.into(),
            height: r.height.into(),
        });
        let source = frame.source(crop).ok_or_else(|| anyhow!("invalid input geometry"))?;
        let display = match target {
            VideoTarget::Display { display_id } => {
                let d = Display::read(display_id)?;
                ensure!(d.frame == frame, "display geometry changed");
                d
            }
            VideoTarget::Window { window_id, pid } => {
                let w = crate::windows::describe_window(window_id)
                    .ok_or_else(|| anyhow!("recording window unavailable"))?;
                ensure!(
                    window_matches(&w, pid, source)
                        && !blocked.contains(&pid)
                        && !protected_window(&cfg, &w)
                        && owner_allowed(&cfg, pid),
                    "window input unavailable"
                );
                let display_id = crate::display::display_id_for_bounds(&w.bounds)
                    .ok_or_else(|| anyhow!("ambiguous window display"))?;
                Display::read(display_id)?
            }
        };
        let scope = Self {
            target,
            generation,
            display,
            source,
            pixels,
            excluded: options.excluded_window_ids.clone(),
            hints: options.shortcut_hints,
            cfg,
            blocked,
        };
        scope.verify()?;
        Ok(scope)
    }

    fn verify(&self) -> Result<()> {
        self.verify_state(
            blackout_generation(),
            || crate::permissions::current_status().all_granted(),
            shortcuts::shortcut_access,
            Display::read,
        )
    }

    fn verify_state(
        &self,
        generation: u64,
        granted: impl FnOnce() -> bool,
        input_access: impl FnOnce() -> bool,
        display: impl FnOnce(u32) -> Result<Display>,
    ) -> Result<()> {
        ensure!(
            self.generation == generation
                && granted()
                && (!self.hints || input_access())
                && display(self.display.id)? == self.display,
            "Studio input isolation changed"
        );
        Ok(())
    }

    fn window(&self) -> Result<Option<WindowDescription>> {
        let VideoTarget::Window { window_id, pid } = self.target else {
            return Ok(None);
        };
        let w = crate::windows::describe_window(window_id).ok_or_else(|| anyhow!("recording window unavailable"))?;
        ensure!(
            window_matches(&w, pid, self.source)
                && !protected_window(&self.cfg, &w)
                && owner_allowed(&self.cfg, pid)
                && crate::display::display_id_for_bounds(&w.bounds) == Some(self.display.id),
            "recording window changed"
        );
        Ok(Some(w))
    }

    fn position(&self, win: Option<&WindowDescription>, previous: Option<Position>) -> Result<Option<Position>> {
        let rect = win.map_or(self.source, |w| Bounds::from(&w.bounds));
        self.sample_position(
            rect,
            previous,
            crate::input::mouse::current_desktop_pointer_position,
            Self::surfaces,
            || {
                // SAFETY: CGEventSourceButtonState takes scalar state/button enums only.
                let down = unsafe { CGEventSourceButtonState(1, 0) };
                (down, glyph(crate::cursor::shape::standard_shape()))
            },
        )
    }

    fn sample_position(
        &self,
        rect: Bounds,
        previous: Option<Position>,
        mut location: impl FnMut() -> Option<(f64, f64)>,
        mut surfaces: impl FnMut() -> Result<Vec<WindowDescription>>,
        button_and_shape: impl FnOnce() -> (bool, &'static str),
    ) -> Result<Option<Position>> {
        let Some(point) = location() else {
            return Err(anyhow!("cursor unavailable"));
        };
        if !rect.contains(point) {
            return Ok(None);
        }
        let Some(first) = self.permitted(&surfaces()?, point, previous, rect)? else {
            return Ok(None);
        };
        // No button or glyph reads until the point is inside the final
        // recording rectangle and all exclusion checks have passed.
        let Some((x, y)) = rect.normalized(point, self.pixels) else {
            return Ok(None);
        };
        let (down, shape) = button_and_shape();
        let after = location();
        if let Some(after) = after.filter(|p| rect.contains(*p)) {
            if let Some(split) = self.recheck(&surfaces()?, first, point, after, previous, rect)? {
                return Ok(Some(Position {
                    x,
                    y,
                    down,
                    shape,
                    point,
                    split,
                }));
            }
        }
        Ok(None)
    }

    fn surfaces() -> Result<Vec<WindowDescription>> {
        crate::windows::recording_surfaces()
            .filter(|list| !list.is_empty())
            .ok_or_else(|| anyhow!("cannot verify recording exclusions"))
    }

    // The event carries the original point. An exclusion can move over it
    // while the pointer moves elsewhere on the same underlying window.
    fn recheck(
        &self,
        windows: &[WindowDescription],
        first: Hit,
        point: (f64, f64),
        after: (f64, f64),
        previous: Option<Position>,
        rect: Bounds,
    ) -> Result<Option<bool>> {
        let Some(here) = self.permitted(windows, point, previous, rect)? else {
            return Ok(None);
        };
        if here.owner != first.owner {
            return Ok(None);
        }
        if point == after {
            return Ok(Some(first.split || here.split));
        }
        let Some(there) = self.permitted(windows, after, previous, rect)? else {
            return Ok(None);
        };
        Ok((there.owner == first.owner).then_some(first.split || here.split || there.split))
    }

    fn permitted(
        &self,
        windows: &[WindowDescription],
        point: (f64, f64),
        previous: Option<Position>,
        rect: Bounds,
    ) -> Result<Option<Hit>> {
        // Check the selected window before any hit can short-circuit the
        // scan. A protected title invalidates this entire sample, including
        // shortcuts, even if the pointer moved off the window.
        if let VideoTarget::Window { window_id, pid } = self.target {
            if let Some(selected) = windows.iter().find(|w| w.window_id == window_id) {
                ensure!(
                    selected.pid == pid && !protected_window(&self.cfg, selected),
                    "recording window changed"
                );
            }
        }
        let mut hit = Hit::default();
        for w in windows {
            // WindowServer reports transparent and zero-size helper windows.
            // A malformed exclusion, however, makes isolation unverifiable.
            let excluded =
                self.excluded.contains(&w.window_id) || self.blocked.contains(&w.pid) || protected_window(&self.cfg, w);
            let bounds = Bounds::from(&w.bounds);
            if excluded {
                ensure!(bounds.valid(), "recording exclusion geometry unavailable");
            } else if !w.is_on_screen || w.alpha <= 0. || w.bounds.width == 0. || w.bounds.height == 0. {
                continue;
            }
            let eligible = hit.inspect(bounds, point, previous.map(|p| p.point), || {
                if excluded || w.pid <= 0 || w.window_id == 0 || w.app_name.trim().is_empty() {
                    return Surface::Excluded;
                }
                if w.pid == std::process::id() as i32
                    || crate::windows::is_click_through_overlay_owner(&w.app_name, &w.title)
                {
                    return Surface::Transparent;
                }
                if self.cfg.is_active() && !self.cfg.blocked_apps.is_empty() {
                    // Check new process owners, including aliases missed by
                    // the shareable-content snapshot at stream creation.
                    let bundle = crate::apps::bundle_id_for_pid(w.pid);
                    if bundle.as_deref().is_some_and(|id| self.cfg.matches_app(id)) {
                        return Surface::Excluded;
                    }
                }
                Surface::Visible(w.window_id, w.pid)
            });
            if !eligible {
                return Ok(None);
            }
        }
        let Some((id, pid)) = hit.owner else { return Ok(None) };
        if !owner_allowed(&self.cfg, pid) {
            return Ok(None);
        }
        if let VideoTarget::Window {
            window_id,
            pid: target_pid,
        } = self.target
        {
            if id != window_id
                || pid != target_pid
                || !windows.iter().any(|w| {
                    w.window_id == id && window_matches(w, pid, self.source) && Bounds::from(&w.bounds) == rect
                })
            {
                return Ok(None);
            }
        }
        Ok(Some(hit))
    }
}

#[derive(Clone, Copy)]
struct Position {
    x: f64,
    y: f64,
    down: bool,
    shape: &'static str,
    point: (f64, f64),
    split: bool,
}

fn glyph(shape: Option<SystemCursorShape>) -> &'static str {
    match shape {
        Some(SystemCursorShape::Pointer | SystemCursorShape::Grab | SystemCursorShape::Grabbing) => "hand",
        Some(SystemCursorShape::Text | SystemCursorShape::VerticalText) => "text",
        _ => "arrow",
    }
}

fn edge(previous: Option<Position>, current: Position) -> Option<&'static str> {
    match previous {
        Some(prev) if prev.down != current.down => Some(if current.down { "down" } else { "up" }),
        Some(prev) if (prev.x, prev.y, prev.shape) == (current.x, current.y, current.shape) => None,
        _ => Some("move"),
    }
}

// Scope and button transitions use the original coordinates. Bound only the
// serialized form so 120 Hz of motion for an hour fits the 32 MiB reader.
// Rounding the last subpixel must not produce the excluded right/bottom edge.
fn write_position(out: &mut impl Write, ms: u64, kind: &str, p: Position) -> std::io::Result<()> {
    if !(0.0..1.0).contains(&p.x) || !(0.0..1.0).contains(&p.y) {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let digits = |v: f64| ((v * 10_000_000.).round() as u32).min(9_999_999);
    writeln!(
        out,
        r#"{{"ms":{ms},"kind":{},"x":0.{:07},"y":0.{:07},"shape":{}}}"#,
        json!(kind),
        digits(p.x),
        digits(p.y),
        json!(p.shape)
    )
}

#[derive(Default)]
pub(in crate::video_sckit) struct Tracks {
    pub(super) count: u64,
    pub(super) hints: Hints,
}

impl Tracks {
    fn write_sample(
        &mut self,
        out: &mut impl Write,
        ms: u64,
        previous: &mut Option<Position>,
        position: Option<Position>,
    ) -> std::io::Result<()> {
        if previous.is_some() && position.is_none_or(|p| p.split) {
            writeln!(out, "{}", json!({"ms":ms,"kind":"leave"}))?;
            *previous = None;
        }
        if let Some(p) = position {
            if let Some(kind) = edge(*previous, p) {
                write_position(out, ms, kind, p)?;
                self.count += 1;
            }
        }
        *previous = position;
        Ok(())
    }
}

pub(super) struct Sampler {
    stop: mpsc::Sender<()>,
    worker: Option<JoinHandle<Result<Tracks>>>,
}

// A delayed sample cannot establish continuity or a button edge. Cut the
// previous run at the last verified timestamp, then require fresh samples.
// A sustained outage still terminates the take, as does any scope error.
#[derive(Default)]
struct Cadence {
    last: Option<u64>,
    stalled: Option<Instant>,
}

impl Cadence {
    fn observe(&mut self, ms: u64, started: Instant, now: Instant) -> Result<bool> {
        let elapsed = now.saturating_duration_since(started);
        let gap = self.last.is_some_and(|prev| ms.saturating_sub(prev) > 100);
        if elapsed > Duration::from_millis(100) || gap {
            let since = *self.stalled.get_or_insert(started);
            ensure!(
                elapsed < Duration::from_secs(1)
                    && now.saturating_duration_since(since) < Duration::from_secs(1)
                    && self.last.is_none_or(|prev| ms.saturating_sub(prev) < 1000),
                "Studio input sampler stalled"
            );
            self.last = None;
            return Ok(false);
        }
        self.stalled = None;
        self.last = Some(ms);
        Ok(true)
    }
}

impl Sampler {
    pub fn start(file: Option<File>, start: Instant, scope: Scope) -> Result<Self> {
        let (stop, rx) = mpsc::channel();
        let (ready, started) = mpsc::sync_channel(1);
        let worker = thread::Builder::new().name("studio-pointer".into()).spawn(move || {
            let mut out = file.map(BufWriter::new);
            let mut previous = None;
            let mut tracks = Tracks::default();
            let mut ready = Some(ready);
            let mut cadence = Cadence::default();
            loop {
                let when = Instant::now();
                let (ms, position, hint) = objc2::rc::autoreleasepool(|_| -> Result<_> {
                    scope.verify()?;
                    let win = scope.window()?;
                    let ms = start.elapsed().as_millis() as u64;
                    let position = if out.is_some() {
                        scope.position(win.as_ref(), previous)?
                    } else {
                        None
                    };
                    let hint = win.as_ref().filter(|_| scope.hints).map(|w| {
                        let time = start.elapsed().as_millis() as u64;
                        (time, shortcuts::sample(w.pid, w.window_id))
                    });
                    scope.verify()?;
                    // Recheck after sampling, including shortcut-only sessions.
                    // Do not publish either track if the document changed policy.
                    if win.is_some() && scope.cfg.is_active() && !scope.cfg.blocked_apps.is_empty() {
                        scope.window()?;
                    }
                    Ok((ms, position, hint))
                })?;
                if rx.try_recv().is_ok() {
                    break;
                }
                let last = cadence.last;
                if !cadence.observe(ms, when, Instant::now())? {
                    if previous.take().is_some() {
                        if let (Some(out), Some(last)) = (&mut out, last) {
                            writeln!(out, "{}", json!({"ms":last,"kind":"leave"}))?;
                        }
                    }
                    tracks.hints.sample(ms, Chord::Unverified);
                    continue;
                }
                if let Some((time, chord)) = hint {
                    tracks.hints.sample(time, chord);
                }
                if let Some(out) = &mut out {
                    tracks.write_sample(out, ms, &mut previous, position)?;
                }
                if last.is_some() {
                    if let Some(tx) = ready.take() {
                        let _ = tx.send(());
                    }
                }
                let wait = Duration::from_micros(8_333).saturating_sub(when.elapsed());
                if !matches!(rx.recv_timeout(wait), Err(mpsc::RecvTimeoutError::Timeout)) {
                    break;
                }
            }
            if let Some(mut out) = out {
                out.flush()?;
                out.get_ref().sync_all()?;
            }
            Ok(tracks)
        })?;
        let mut sampler = Self {
            stop,
            worker: Some(worker),
        };
        if started.recv_timeout(Duration::from_secs(1)).is_err() {
            // A closed ready channel also reports a failed isolation check.
            // Join the worker before returning so the caller gets the reason.
            sampler.end()?;
            anyhow::bail!("input sampler unavailable");
        }
        Ok(sampler)
    }

    pub fn verify_running(&mut self) -> Result<()> {
        if self.worker.as_ref().is_some_and(|w| !w.is_finished()) {
            return Ok(());
        }
        self.end()?;
        anyhow::bail!("Studio input sampler interrupted")
    }

    pub fn end(&mut self) -> Result<Tracks> {
        let _ = self.stop.send(());
        let Some(thread) = self.worker.take() else {
            return Ok(Tracks::default());
        };
        thread
            .join()
            .map_err(|_| anyhow!("Studio input recorder ended unexpectedly"))?
    }
}

impl Drop for Sampler {
    fn drop(&mut self) {
        let _ = self.end();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stopped_sampler_preserves_the_failure_and_never_resumes() {
        let (stop, _) = mpsc::channel();
        let worker = thread::spawn(|| Err(anyhow!("Studio input isolation changed")));
        while !worker.is_finished() {
            thread::yield_now();
        }
        let mut sampler = Sampler {
            stop,
            worker: Some(worker),
        };
        assert_eq!(
            sampler.verify_running().unwrap_err().to_string(),
            "Studio input isolation changed"
        );
        assert!(sampler.verify_running().is_err());
    }

    fn window_fixture() -> (WindowDescription, Scope, Bounds) {
        let window = WindowDescription {
            window_id: 2,
            pid: 3,
            layer: 0,
            bounds: WindowBounds {
                x: -300.,
                y: 20.,
                width: 200.,
                height: 100.,
            },
            app_name: "Sample".into(),
            title: "".into(),
            alpha: 1.,
            is_on_screen: true,
        };
        let bounds = Bounds::from(&window.bounds);
        let scope = Scope {
            target: VideoTarget::Window { window_id: 2, pid: 3 },
            generation: 0,
            display: Display {
                id: 1,
                frame: bounds,
                mode: (400, 200, 2.),
            },
            source: bounds,
            pixels: (400, 200),
            excluded: vec![4],
            hints: false,
            cfg: BlackoutConfig::default(),
            blocked: vec![],
        };
        (window, scope, bounds)
    }

    #[test]
    fn serialized_positions_fit_a_dense_hour_and_preserve_source_pixels() {
        let (_, _, bounds) = window_fixture();
        let mut longest = 0;
        for point in [
            (-300., 20.),
            (-100.0000001, 20.),
            (-300., 119.9999999),
            (-100.0000001, 119.9999999),
            (-271.3, 78.91),
        ] {
            let (x, y) = bounds.normalized(point, (16384, 8192)).unwrap();
            for (kind, shape) in [("move", "arrow"), ("down", "hand"), ("up", "text")] {
                let mut row = Vec::new();
                let p = Position {
                    x,
                    y,
                    point,
                    down: kind == "down",
                    shape,
                    split: false,
                };
                write_position(&mut row, 3_600_000, kind, p).unwrap();
                longest = longest.max(row.len());
                assert_eq!(row.last(), Some(&b'\n'));
                let value: serde_json::Value = serde_json::from_slice(&row).unwrap();
                assert_eq!(value.as_object().unwrap().len(), 5);
                assert_eq!(value["ms"], 3_600_000);
                assert_eq!(value["kind"], kind);
                assert_eq!(value["shape"], shape);
                for (axis, source, pixels) in [("x", x, 16384.), ("y", y, 8192.)] {
                    let saved = value[axis].as_f64().unwrap();
                    assert!((0.0..1.0).contains(&saved));
                    assert!((saved - source).abs() * pixels < 0.002);
                }
            }
        }
        // Include one additional path break every second.
        let leave = format!("{}\n", json!({"ms":3_600_000,"kind":"leave"}));
        assert!((longest * 121 + leave.len()) * 3600 <= 32 * 1024 * 1024);
    }

    #[test]
    fn serialization_never_rounds_an_outside_point_into_scope() {
        for x in [-0.00000001, 1., f64::NAN, f64::INFINITY] {
            let p = Position {
                x,
                y: 0.,
                point: (0., 0.),
                down: false,
                shape: "arrow",
                split: false,
            };
            let mut row = Vec::new();
            assert!(write_position(&mut row, 0, "move", p).is_err());
            assert!(row.is_empty());
            assert!(write_position(&mut row, 0, "move", Position { x: 0., y: x, ..p }).is_err());
            assert!(row.is_empty());
        }
    }

    #[test]
    fn a_protected_title_aborts_the_sample_even_between_pointer_snapshots() {
        let (mut window, mut scope, bounds) = window_fixture();
        let point = (-250., 70.);
        let (_, public_scope, _) = window_fixture();
        let first = || {
            let (surface, _, _) = window_fixture();
            public_scope
                .permitted(&[surface], point, None, bounds)
                .unwrap()
                .unwrap()
        };
        scope.cfg.blocked_apps = vec!["Vault".into(), "mémo".into()];
        scope.hints = true;
        window.title = "Ordinary document".into();
        assert!(!protected_window(&scope.cfg, &window));
        for title in ["Personal VAULT", "MÉMO – private"] {
            window.title = title.into();
            assert!(protected_window(&scope.cfg, &window));
            let surfaces = std::slice::from_ref(&window);
            assert!(scope.permitted(surfaces, point, None, bounds).is_err());
            assert!(scope.recheck(surfaces, first(), point, point, None, bounds).is_err());
        }
        scope.target = VideoTarget::Display { display_id: 1 };
        assert!(scope.permitted(&[window], point, None, bounds).unwrap().is_none());
    }

    #[test]
    fn moving_exclusion_cannot_cover_the_saved_point_between_snapshots() {
        let (window, scope, bounds) = window_fixture();
        let (a, b) = ((-250., 70.), (-150., 70.));
        let first = || {
            scope
                .permitted(std::slice::from_ref(&window), a, None, bounds)
                .unwrap()
                .unwrap()
        };
        let blocked = WindowDescription {
            window_id: 4,
            bounds: WindowBounds {
                x: -260.,
                y: 60.,
                width: 20.,
                height: 20.,
            },
            ..window.clone()
        };
        let second = [blocked, window.clone()];
        assert!(scope.permitted(&second, b, None, bounds).unwrap().is_some());
        assert_eq!(scope.recheck(&second, first(), a, b, None, bounds).unwrap(), None);
        assert_eq!(scope.recheck(&second, first(), b, a, None, bounds).unwrap(), None);
        assert_eq!(
            scope.recheck(&second[1..], first(), a, b, None, bounds).unwrap(),
            Some(false)
        );
    }

    #[test]
    fn rejects_other_owners_overlays_resizes_and_outside_positions() {
        let mut w = WindowDescription {
            window_id: 2,
            pid: 3,
            layer: 0,
            bounds: WindowBounds {
                x: -300.,
                y: 20.,
                width: 200.,
                height: 100.,
            },
            app_name: "Sample".into(),
            title: "".into(),
            alpha: 1.,
            is_on_screen: true,
        };
        let bounds = Bounds::from(&w.bounds);
        assert!(window_matches(&w, 3, bounds));
        assert_eq!(bounds.normalized((-250., 70.), (400, 200)), Some((0.25, 0.5)));
        assert!(bounds.normalized((-100., 40.), (400, 200)).is_none());
        w.layer = 2;
        assert!(!window_matches(&w, 3, bounds));
        w.layer = 0;
        assert!(!window_matches(&w, 4, bounds));
        w.bounds.width = 180.;
        assert!(!window_matches(&w, 3, bounds));
    }

    #[test]
    fn isolated_delay_breaks_the_pointer_run_but_sustained_stalls_end_recording() {
        let mut cadence = Cadence::default();
        let now = Instant::now();
        assert!(cadence.observe(0, now, now).unwrap());
        assert!(!cadence.observe(112, now, now).unwrap());
        assert!(cadence.last.is_none());
        assert!(cadence.observe(128, now, now).unwrap());
        assert!(!cadence.observe(140, now, now + Duration::from_millis(118)).unwrap());
        assert!(cadence.last.is_none());
        assert!(cadence.observe(270, now, now + Duration::from_secs(1)).is_err());
        assert!(cadence.observe(320, now, now).unwrap());
        assert!(cadence.observe(1320, now, now).is_err());
    }

    #[test]
    fn an_off_window_drag_is_not_a_click() {
        let up = Position {
            x: 0.2,
            y: 0.4,
            down: false,
            shape: "arrow",
            point: (2., 4.),
            split: false,
        };
        let down = Position { down: true, ..up };
        assert_eq!(edge(None, down), Some("move"));
        assert_eq!(edge(Some(up), down), Some("down"));
        assert_eq!(edge(Some(down), up), Some("up"));
        assert_eq!(edge(Some(up), up), None);
        let hand = Position {
            shape: glyph(Some(SystemCursorShape::Pointer)),
            ..up
        };
        assert_eq!(hand.shape, "hand");
        assert_eq!(edge(Some(up), hand), Some("move"));
        assert_eq!(glyph(Some(SystemCursorShape::Text)), "text");
        assert_eq!(glyph(None), "arrow");
        assert_eq!(glyph(Some(SystemCursorShape::Unknown)), "arrow");
    }

    #[test]
    fn f5_revocation_and_display_changes_end_the_original_scope() {
        let (_, mut scope, _) = window_fixture();
        scope.hints = true;
        let display = || window_fixture().1.display;
        let allowed = || true;
        let same = |id| {
            assert_eq!(id, 1);
            Ok(display())
        };
        scope.verify_state(0, allowed, allowed, same).unwrap();
        assert!(scope.verify_state(1, allowed, allowed, same).is_err());
        assert!(scope.verify_state(0, || false, allowed, same).is_err());
        assert!(scope.verify_state(0, allowed, || false, same).is_err());
        assert!(scope
            .verify_state(0, allowed, allowed, |_| Err(anyhow!("unplugged")))
            .is_err());
        for changed in [
            Display { id: 2, ..display() },
            Display {
                mode: (800, 400, 2.),
                ..display()
            },
            Display {
                mode: (400, 200, 90.),
                ..display()
            },
            Display {
                frame: Bounds {
                    x: 0.,
                    ..scope.display.frame
                },
                ..display()
            },
        ] {
            assert!(scope.verify_state(0, allowed, allowed, |_| Ok(changed)).is_err());
        }
        scope.hints = false;
        scope
            .verify_state(0, allowed, || panic!("unused keyboard permission"), same)
            .unwrap();
    }

    #[test]
    fn f5_replays_filtered_window_display_and_region_clicks_across_two_takes() {
        // Negative origin on a second display. The region starts in local
        // points. Its capture scale differs from the display and the window.
        let display = Bounds {
            x: -1920.,
            y: -180.,
            width: 1920.,
            height: 1080.,
        };
        let crop = Bounds {
            x: 240.,
            y: 180.,
            width: 1440.,
            height: 810.,
        };
        let window = Bounds {
            x: -1050.,
            y: 0.,
            width: 960.,
            height: 540.,
        };
        let corners = [(96., 96.), (1824., 96.), (96., 984.), (1824., 984.)];
        for (kind, rect) in [
            ("window", window),
            ("display", display),
            ("region", display.source(Some(crop)).unwrap()),
        ] {
            let (mut owner, mut scope, _) = window_fixture();
            scope.display.frame = display;
            scope.display.mode = (3840, 2160, 0.);
            scope.source = rect;
            scope.pixels = (1920, 1080);
            if kind != "window" {
                scope.target = VideoTarget::Display { display_id: 1 };
            }
            let bounds = if kind == "window" { window } else { display };
            owner.bounds = WindowBounds {
                x: bounds.x,
                y: bounds.y,
                width: bounds.width,
                height: bounds.height,
            };
            let hidden = WindowDescription {
                window_id: 4,
                bounds: WindowBounds {
                    x: rect.x + rect.width / 2. - 25.,
                    y: rect.y + rect.height / 2. - 25.,
                    width: 50.,
                    height: 50.,
                },
                ..owner.clone()
            };
            let center = (rect.x + rect.width / 2., rect.y + rect.height / 2.);
            let windows = || Ok(vec![owner.clone(), hidden.clone()]);
            for take in 0..2 {
                let mut previous = None;
                let mut tracks = Tracks::default();
                let mut lines = Vec::new();
                let mut reads = 0;
                for i in 0..2 {
                    let ms = i * 1000;
                    let (x, y) = corners[(take * 2 + i) as usize];
                    let point = (rect.x + x * rect.width / 1920., rect.y + y * rect.height / 1080.);
                    // Re-enter after a drag, release, press, release and scroll.
                    // Off-screen and excluded clicks must never read button state.
                    for (delta, position, down, expected) in [
                        (0, (240., 150.), true, false),
                        (100, (rect.x - 0.5, point.1), true, false),
                        (200, point, false, true),
                        (300, point, true, true),
                        (366, point, false, true),
                        (450, point, false, true),
                        (600, center, true, false),
                        (700, (rect.x + rect.width, point.1), false, false),
                        (800, (point.0, rect.y + rect.height), false, false),
                    ] {
                        let value = scope
                            .sample_position(
                                rect,
                                previous,
                                || Some(position),
                                windows,
                                || {
                                    assert!(expected, "queried input outside {kind}");
                                    reads += 1;
                                    (down, "arrow")
                                },
                            )
                            .unwrap();
                        assert_eq!(value.is_some(), expected);
                        tracks
                            .write_sample(&mut lines, ms + delta, &mut previous, value)
                            .unwrap();
                    }
                }
                assert!(previous.is_none());
                assert_eq!((reads, tracks.count), (8, 6));
                let events = std::str::from_utf8(&lines)
                    .unwrap()
                    .lines()
                    .map(|s| serde_json::from_str::<serde_json::Value>(s).unwrap())
                    .collect::<Vec<_>>();
                assert_eq!(events.len(), 8);
                for (i, group) in events.as_chunks::<4>().0.iter().enumerate() {
                    let ms = i * 1000;
                    let (x, y) = corners[take as usize * 2 + i];
                    for (j, (event, delta)) in [("move", 200), ("down", 300), ("up", 366)].into_iter().enumerate() {
                        let item = &group[j];
                        assert_eq!(item["kind"], event);
                        assert_eq!(item["ms"], ms + delta);
                        assert!((item["x"].as_f64().unwrap() * 1920. - x).abs() <= 2.);
                        assert!((item["y"].as_f64().unwrap() * 1080. - y).abs() <= 2.);
                    }
                    assert_eq!(group[3], json!({"kind":"leave","ms":ms+600}));
                }
                println!("F5 {kind} {take} {}", json!(events));
            }
        }
    }

    #[test]
    fn f5_drops_a_click_when_an_exclusion_or_boundary_moves_during_sampling() {
        let (w, scope, rect) = window_fixture();
        let point = (-220., 80.);
        let mut reads = 0;
        let changed = scope
            .sample_position(
                rect,
                None,
                || Some(point),
                || {
                    reads += 1;
                    let mut list = vec![w.clone()];
                    if reads == 2 {
                        list.push(WindowDescription {
                            window_id: 4,
                            ..w.clone()
                        });
                    }
                    Ok(list)
                },
                || (true, "arrow"),
            )
            .unwrap();
        assert!(changed.is_none());
        let mut points = [point, (1., 80.)].into_iter();
        let crossed = scope
            .sample_position(rect, None, || points.next(), || Ok(vec![w.clone()]), || (true, "arrow"))
            .unwrap();
        assert!(crossed.is_none());
    }
}
