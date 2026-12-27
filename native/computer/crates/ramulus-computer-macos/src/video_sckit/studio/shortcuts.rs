// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! No event tap, text conversion, clipboard or AX value reads. Only test
//! predicates for explicitly allowed combinations, inside an opted-in take.
use super::input_scope::{safe_role, shortcut, Chord};
use crate::ax::bindings::{
    ax_get_window_id, copy_element_attr, copy_string_attr, has_exact_focused_window, kAXErrorAttributeUnsupported,
    kAXErrorNoValue, kAXErrorSuccess, AXUIElementCopyAttributeValue, AXUIElementCreateApplication, AXUIElementRef,
    AXUIElementSetMessagingTimeout,
};
use core_foundation::{
    base::{CFRelease, CFTypeRef, TCFType},
    string::CFString,
};
use std::time::Duration;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightListenEventAccess() -> bool;
    fn CGEventSourceFlagsState(source: i32) -> u64;
    fn CGEventSourceKeyState(source: i32, key: u16) -> bool;
}
#[link(name = "Carbon", kind = "framework")]
extern "C" {
    fn IsSecureEventInputEnabled() -> u8;
}

pub(in crate::video_sckit) fn shortcut_access() -> bool {
    // SAFETY: preflight is a non-interactive, argument-free TCC status check.
    unsafe { CGPreflightListenEventAccess() }
}

// Only a known role with no special subrole is eligible. Accept the
// documented absence of AXSubrole, never an AX timeout or malformed result.
fn plain_control(element: AXUIElementRef) -> bool {
    let key = CFString::new("AXSubrole");
    let mut value: CFTypeRef = std::ptr::null();
    // SAFETY: the caller keeps the element alive for this attribute query.
    unsafe {
        let result = AXUIElementCopyAttributeValue(element, key.as_concrete_TypeRef(), &mut value);
        if !value.is_null() {
            CFRelease(value);
            return false;
        }
        result == kAXErrorAttributeUnsupported || result == kAXErrorNoValue
    }
}

fn focused(pid: i32, id: u32) -> bool {
    if crate::apps::frontmost_pid() != Some(pid) || !has_exact_focused_window(pid, id, Duration::from_millis(10)) {
        return false;
    }
    // SAFETY: Each create/copy result is checked and released once. Never
    // query the focused element's value, title, selection or descendants.
    unsafe {
        let app = AXUIElementCreateApplication(pid);
        if app.is_null() {
            return false;
        }
        let element = (AXUIElementSetMessagingTimeout(app, 0.01) == kAXErrorSuccess)
            .then(|| copy_element_attr(app, "AXFocusedUIElement"))
            .flatten();
        CFRelease(app as CFTypeRef);
        let Some(element) = element else { return false };
        let safe = AXUIElementSetMessagingTimeout(element, 0.01) == kAXErrorSuccess
            && safe_role(copy_string_attr(element, "AXRole").as_deref())
            && plain_control(element)
            && copy_element_attr(element, "AXWindow").is_some_and(|window| {
                let valid = ax_get_window_id(window) == Some(id);
                CFRelease(window as CFTypeRef);
                valid
            });
        CFRelease(element as CFTypeRef);
        safe
    }
}

pub(super) fn sample(pid: i32, id: u32) -> Chord {
    // SAFETY: scalar predicates only. Device-specific bits are not modifiers.
    let modifiers = || unsafe { CGEventSourceFlagsState(1) } & 0xffff_0000;
    let permitted = || shortcut_access() && unsafe { IsSecureEventInputEnabled() } == 0;
    checked_sample(
        permitted,
        || focused(pid, id),
        modifiers,
        || {
            // SAFETY: fixed kVK_ANSI_S and kVK_ANSI_Z, only while Command is
            // held in the verified non-editable control. No arbitrary key scan.
            unsafe { (CGEventSourceKeyState(1, 0x01), CGEventSourceKeyState(1, 0x06)) }
        },
    )
}

fn checked_sample(
    mut permitted: impl FnMut() -> bool,
    mut focused: impl FnMut() -> bool,
    mut modifiers: impl FnMut() -> u64,
    candidates: impl FnOnce() -> (bool, bool),
) -> Chord {
    if !permitted() || !focused() || !permitted() {
        return Chord::Unverified;
    }
    let flags = modifiers();
    let chord = shortcut(flags, true, candidates);
    if flags == modifiers() && permitted() && focused() && permitted() && flags == modifiers() {
        chord
    } else {
        Chord::Unverified
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::video_sckit::studio::{
        input_scope::{Action, COMMAND, SHIFT},
        pointer::Tracks,
        CGRect, Studio, StudioOptions, VideoTarget,
    };
    use serde_json::json;

    #[test]
    fn f5_refuses_permission_focus_or_modifier_changes_on_either_side_of_a_sample() {
        let forbidden = || panic!("queried candidate keys before verifying access");
        assert_eq!(
            checked_sample(|| false, || panic!("queried focus"), || COMMAND, forbidden),
            Chord::Unverified
        );
        assert_eq!(
            checked_sample(|| true, || false, || COMMAND, forbidden),
            Chord::Unverified
        );
        for change in 0..4 {
            let mut check = 0;
            let mut reads = 0;
            let chord = checked_sample(
                || {
                    check += 1;
                    check != change + 1
                },
                || true,
                || COMMAND,
                || {
                    reads += 1;
                    (true, false)
                },
            );
            assert_eq!(chord, Chord::Unverified);
            assert_eq!(reads, usize::from(change >= 2));
        }
        let mut focus = [true, false].into_iter();
        assert_eq!(
            checked_sample(|| true, || focus.next().unwrap(), || COMMAND, || (true, false)),
            Chord::Unverified
        );
        for sequence in [[COMMAND, 0, 0], [COMMAND, COMMAND, COMMAND | SHIFT]] {
            let mut flags = sequence.into_iter();
            assert_eq!(
                checked_sample(|| true, || true, || flags.next().unwrap(), || (false, true)),
                Chord::Unverified
            );
        }
    }

    #[test]
    fn f5_only_verified_actions_reach_the_published_manifest() {
        let mut tracks = Tracks::default();
        for (i, action) in [Action::Save, Action::Undo, Action::Redo].into_iter().enumerate() {
            let t = i as u64 * 600;
            let flags = if action == Action::Redo {
                COMMAND | SHIFT
            } else {
                COMMAND
            };
            let press = || (action == Action::Save, action != Action::Save);
            let hints = &mut tracks.hints;
            hints.sample(t, checked_sample(|| true, || true, || 0, || unreachable!()));
            hints.sample(t + 50, checked_sample(|| true, || true, || flags, || (false, false)));
            for at in [100, 175, 250, 325] {
                hints.sample(t + at, checked_sample(|| true, || true, || flags, press));
            }
            let forbidden = || panic!("unexpected candidate read");
            let lost = match i {
                0 => checked_sample(|| false, || true, || flags, forbidden),
                1 => checked_sample(|| true, || safe_role(Some("AXTextField")), || flags, forbidden),
                _ => checked_sample(|| true, || false, || flags, forbidden),
            };
            hints.sample(t + 350, lost);
            hints.sample(t + 400, checked_sample(|| true, || true, || flags, press));
            hints.sample(t + 450, checked_sample(|| true, || true, || flags, || (false, false)));
            hints.sample(t + 500, checked_sample(|| true, || true, || flags, press));
        }

        // Only the preverified track is synthetic. Publish with the real sidecar writer.
        let root = tempfile::tempdir().unwrap();
        let mut studio = Studio::prepare(
            &root.path().join("recording.mp4"),
            StudioOptions::default(),
            VideoTarget::Window { window_id: 42, pid: 23 },
            CGRect::new(0., 0., 120., 120.),
            (240, 240),
            None,
            Vec::new(),
        )
        .unwrap();
        studio.options.shortcut_hints = true;
        studio.finish(Duration::from_secs(2), tracks).unwrap();
        let manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(root.path().join("studio.json")).unwrap()).unwrap();
        let actions = &manifest["shortcuts"];
        assert_eq!(
            *actions,
            json!([
                {"ms":100, "endMs":325, "action":"save"},
                {"ms":700, "endMs":925, "action":"undo"},
                {"ms":1300, "endMs":1525, "action":"redo"}
            ])
        );
        println!("F5 shortcuts {actions}");
    }
}
