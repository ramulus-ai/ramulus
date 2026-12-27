// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! Permission-independent decisions, shared by the native sampler and F5 fixtures.

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Bounds {
    pub fn valid(self) -> bool {
        [self.x, self.y, self.width, self.height].iter().all(|v| v.is_finite()) && self.width > 0.0 && self.height > 0.0
    }

    pub fn contains(self, (x, y): (f64, f64)) -> bool {
        (self.x..self.x + self.width).contains(&x) && (self.y..self.y + self.height).contains(&y)
    }

    /// The crop is in display-local points, never global pixels. Reject
    /// before scaling, even if rounding to an even encoder size adds a pixel.
    pub fn source(self, crop: Option<Self>) -> Option<Self> {
        if !self.valid() {
            return None;
        }
        let Some(r) = crop else { return Some(self) };
        (r.valid() && r.x >= 0. && r.y >= 0. && r.x + r.width <= self.width && r.y + r.height <= self.height).then_some(
            Self {
                x: self.x + r.x,
                y: self.y + r.y,
                ..r
            },
        )
    }

    pub fn normalized(self, point: (f64, f64), pixels: (u32, u32)) -> Option<(f64, f64)> {
        if !self.contains(point) || pixels.0 == 0 || pixels.1 == 0 {
            return None;
        }
        let (w, h) = (f64::from(pixels.0), f64::from(pixels.1));
        let px = (point.0 - self.x) * (w / self.width);
        let py = (point.1 - self.y) * (h / self.height);
        ((0.0..w).contains(&px) && (0.0..h).contains(&py)).then_some((px / w, py / h))
    }

    /// Break a path even if the cursor crossed the entire exclusion between
    /// samples. A conservative bounding box avoids interpolation through it.
    pub fn crosses(self, a: (f64, f64), b: (f64, f64)) -> bool {
        a.0.min(b.0) < self.x + self.width
            && a.0.max(b.0) >= self.x
            && a.1.min(b.1) < self.y + self.height
            && a.1.max(b.1) >= self.y
    }
}

/// Resolve front-to-back WindowServer ownership. An excluded rectangle
/// underneath an ordinary window is still a hole in the input track.
#[derive(Default)]
pub(super) struct Hit {
    pub owner: Option<(u32, i32)>,
    pub split: bool,
}

impl Hit {
    pub fn inspect(
        &mut self,
        bounds: Bounds,
        point: (f64, f64),
        previous: Option<(f64, f64)>,
        classify: impl FnOnce() -> Surface,
    ) -> bool {
        if !bounds.valid() {
            return false;
        }
        let inside = bounds.contains(point);
        if !inside && !previous.is_some_and(|prev| bounds.crosses(prev, point)) {
            return true;
        }
        match classify() {
            Surface::Excluded => {
                self.split = true;
                !inside
            }
            Surface::Visible(id, pid) if inside => {
                self.owner.get_or_insert((id, pid));
                true
            }
            _ => true,
        }
    }
}

pub(super) enum Surface {
    Excluded,
    Transparent,
    Visible(u32, i32),
}

/// Use host-time seconds, just like the ScreenCaptureKit PTS. A different
/// timebase must not silently become an offset applied to every sample.
pub(super) fn clock_offset(now: f64, pts: f64) -> Option<std::time::Duration> {
    let offset = now - pts;
    (0.0..=1.0)
        .contains(&offset)
        .then(|| std::time::Duration::from_secs_f64(offset))
}

// These are the only semantic actions Studio can represent. No characters,
// arbitrary key codes or modifier strings cross the sampling boundary.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Action {
    Save,
    Undo,
    Redo,
}

impl Action {
    pub fn label(self) -> &'static str {
        match self {
            Self::Save => "save",
            Self::Undo => "undo",
            Self::Redo => "redo",
        }
    }
}

pub(super) const COMMAND: u64 = 1 << 20;
pub(super) const SHIFT: u64 = 1 << 17;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Chord {
    Unverified,
    Released,
    Clear,
    Blocked,
    Pressed(Action),
}

/// Do not even query the two candidate predicates for unknown focus,
/// secure input, plain typing, or any other modifier combination.
pub(super) fn shortcut(modifiers: u64, trusted: bool, state: impl FnOnce() -> (bool, bool)) -> Chord {
    if !trusted {
        return Chord::Unverified;
    }
    if modifiers & COMMAND == 0 {
        return Chord::Released;
    }
    if modifiers != COMMAND && modifiers != (COMMAND | SHIFT) {
        return Chord::Blocked;
    }
    match (state(), modifiers == COMMAND) {
        ((false, false), _) => Chord::Clear,
        ((true, false), true) => Chord::Pressed(Action::Save),
        ((false, true), true) => Chord::Pressed(Action::Undo),
        ((false, true), false) => Chord::Pressed(Action::Redo),
        _ => Chord::Blocked,
    }
}

pub(super) fn safe_role(role: Option<&str>) -> bool {
    matches!(
        role,
        Some("AXButton" | "AXCheckBox" | "AXRadioButton" | "AXSlider" | "AXList" | "AXTable" | "AXOutline" | "AXRow")
    )
}

#[derive(Default)]
pub(super) struct Hints {
    saw_release: bool,
    armed: bool,
    active: bool,
    last_safe: Option<u64>,
    pub items: Vec<(u64, u64, Action)>,
}

impl Hints {
    /// Changing focus must end the last hint at the last *verified* sample.
    /// A held chord may not follow focus back into the recorded window.
    pub fn sample(&mut self, ms: u64, chord: Chord) {
        let safe = chord != Chord::Unverified;
        if !safe || self.last_safe.is_none_or(|last| ms.saturating_sub(last) > 100) {
            self.saw_release = false;
            self.armed = false;
            self.active = false;
        }
        self.last_safe = safe.then_some(ms);
        if !safe {
            return;
        }
        if let Some((start, end, _)) = self.items.last_mut() {
            if self.active && ms.saturating_sub(*end) <= 100 && *end < *start + 900 {
                *end = ms.min(*start + 900);
            } else {
                self.active = false;
            }
        }
        // Wait for an observed Command release in the verified window,
        // then an allowed chord with neither candidate held. A key held
        // across focus or a modifier change must never become a fresh press.
        if chord == Chord::Released {
            self.saw_release = true;
        }
        if let Chord::Pressed(action) = chord {
            if self.armed && self.items.len() < 4096 {
                self.active = true;
                self.items.push((ms, ms, action));
            }
        }
        self.armed = self.saw_release && chord == Chord::Clear;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn f5_corners_crop_negative_origins_and_mixed_scales() {
        for (x, y, w, h, scale) in [
            (-1920., -80., 1920., 1080., 1.),
            (0., 0., 1440., 900., 2.),
            (1440., -300., 1280., 720., 1.5),
        ] {
            let display = Bounds {
                x,
                y,
                width: w,
                height: h,
            };
            for crop in [
                None,
                Some(Bounds {
                    x: 67.,
                    y: 53.,
                    width: 301.,
                    height: 201.,
                }),
            ] {
                let r = display.source(crop).unwrap();
                let pixels = (
                    ((r.width * scale) as u32 + 1) & !1,
                    ((r.height * scale) as u32 + 1) & !1,
                );
                for dx in [0., 0.5, r.width - 1.] {
                    for dy in [0., r.height / 2., r.height - 1.] {
                        let p = r.normalized((r.x + dx, r.y + dy), pixels).unwrap();
                        assert!((p.0 * f64::from(pixels.0) - dx * scale).abs() <= 1.1);
                        assert!((p.1 * f64::from(pixels.1) - dy * scale).abs() <= 1.1);
                    }
                }
                for point in [
                    (r.x - 0.1, r.y),
                    (r.x, r.y - 0.1),
                    (r.x + r.width, r.y),
                    (r.x, r.y + r.height),
                    (f64::NAN, r.y),
                ] {
                    assert_eq!(r.normalized(point, pixels), None);
                }
            }
            assert_eq!(
                display.source(Some(Bounds {
                    x: 1.,
                    y: 0.,
                    ..display
                })),
                None
            );
        }
    }

    #[test]
    fn never_bridge_an_exclusion_between_legal_samples() {
        let blocked = Bounds {
            x: -20.,
            y: 5.,
            width: 10.,
            height: 10.,
        };
        assert!(blocked.crosses((-28., 8.), (-6., 8.)));
        assert!(!blocked.crosses((-28., 4.), (-6., 4.)));
        assert!(!blocked.crosses((-10., 7.), (-6., 8.)));
    }

    #[test]
    fn exclusions_win_even_under_an_allowed_owner_and_across_a_jump() {
        let full = Bounds {
            x: -120.,
            y: 0.,
            width: 120.,
            height: 90.,
        };
        let overlay = Bounds {
            x: -80.,
            y: 0.,
            width: 10.,
            height: 90.,
        };
        let point = (-75., 40.);
        let mut hit = Hit::default();
        assert!(hit.inspect(full, point, None, || Surface::Transparent));
        assert!(hit.owner.is_none());
        assert!(hit.inspect(full, point, None, || Surface::Visible(2, 3)));
        assert!(hit.inspect(full, point, None, || Surface::Visible(4, 5)));
        assert_eq!(hit.owner, Some((2, 3)));
        assert!(!hit.inspect(overlay, point, None, || Surface::Excluded));
        let mut hit = Hit::default();
        assert!(hit.inspect(overlay, (-50., 40.), Some((-90., 40.)), || Surface::Excluded));
        assert!(hit.split);
        assert!(!hit.inspect(
            Bounds {
                width: f64::NAN,
                ..full
            },
            point,
            None,
            || panic!()
        ));
        assert!(hit.inspect(overlay, (-30., 40.), None, || panic!()));
    }

    #[test]
    fn first_frame_offset_excludes_callback_and_encoder_lag() {
        assert_eq!(clock_offset(4321.125, 4321.).unwrap().as_millis(), 125);
        assert_eq!(clock_offset(1., 2.), None);
        assert_eq!(clock_offset(100., 1.), None);
        assert_eq!(clock_offset(f64::NAN, 1.), None);
    }

    #[test]
    fn untrusted_input_never_queries_candidate_states() {
        for role in [
            None,
            Some("AXSecureTextField"),
            Some("AXTextField"),
            Some("AXWebArea"),
            Some("AXUnknown"),
        ] {
            assert_eq!(shortcut(COMMAND, safe_role(role), || panic!()), Chord::Unverified);
        }
        for flags in [0, SHIFT] {
            assert_eq!(shortcut(flags, true, || panic!()), Chord::Released);
        }
        for flags in [COMMAND | (1 << 18), COMMAND | (1 << 19)] {
            assert_eq!(shortcut(flags, true, || panic!()), Chord::Blocked);
        }
        assert_eq!(shortcut(COMMAND, true, || (true, true)), Chord::Blocked);
        assert_eq!(shortcut(COMMAND | SHIFT, true, || (true, false)), Chord::Blocked);
        assert_eq!(
            shortcut(COMMAND | SHIFT, true, || (false, true)),
            Chord::Pressed(Action::Redo)
        );
        assert_eq!(shortcut(COMMAND, true, || (false, true)), Chord::Pressed(Action::Undo));
        assert_eq!(shortcut(COMMAND, true, || (true, false)), Chord::Pressed(Action::Save));
        assert_eq!(shortcut(COMMAND, true, || (false, false)), Chord::Clear);
    }

    #[test]
    fn focus_loss_ends_the_hint_and_requires_a_fresh_chord() {
        let mut hints = Hints::default();
        hints.sample(0, Chord::Pressed(Action::Undo));
        hints.sample(5, Chord::Released);
        hints.sample(8, Chord::Clear);
        hints.sample(10, Chord::Pressed(Action::Save));
        hints.sample(30, Chord::Pressed(Action::Save));
        hints.sample(45, Chord::Unverified);
        hints.sample(55, Chord::Pressed(Action::Save));
        hints.sample(60, Chord::Released);
        hints.sample(70, Chord::Clear);
        hints.sample(190, Chord::Pressed(Action::Save));
        assert_eq!(hints.items, vec![(10, 30, Action::Save)]);
    }

    #[test]
    fn held_key_and_modifier_release_do_not_create_new_hints() {
        let mut hints = Hints::default();
        hints.sample(0, Chord::Unverified);
        hints.sample(10, shortcut(0, true, || panic!()));
        // S was held in another app. Pressing Command alone cannot be saved.
        hints.sample(20, shortcut(COMMAND, true, || (true, false)));
        hints.sample(30, shortcut(COMMAND, true, || (false, false)));
        hints.sample(40, shortcut(COMMAND | SHIFT, true, || (true, false)));
        hints.sample(50, shortcut(COMMAND, true, || (true, false)));
        assert!(hints.items.is_empty());
        hints.sample(60, Chord::Clear);
        hints.sample(70, Chord::Pressed(Action::Redo));
        hints.sample(80, Chord::Pressed(Action::Undo));
        hints.sample(90, Chord::Clear);
        hints.sample(100, Chord::Pressed(Action::Undo));
        hints.sample(110, Chord::Released);
        assert_eq!(hints.items, vec![(70, 100, Action::Redo), (100, 110, Action::Undo)]);
    }
}
