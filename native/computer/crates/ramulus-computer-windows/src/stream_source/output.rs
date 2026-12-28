// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! Per-rendition state on the WGC worker. Only the existing bounded channels
//! retain frames. A slot borrows the sender for at most one capture.

use std::sync::atomic::{AtomicBool, Ordering};

use super::OutputPressure;
use ramulus_computer_core::stream_engine::{EncodedCodec, EncodedUnit};
use tokio::sync::mpsc;

pub(super) const PRIMARY_CAPACITY: usize = 32;
pub(super) const OBSERVER_CAPACITY: usize = 12;

// Match the stream engine's 250 ms request interval. An MFT may
// acknowledge a force request asynchronously or ignore one altogether.
const KEYFRAME_RETRY_US: u64 = 250_000;

pub(super) struct Output {
    reserve_first: bool,
    pub(super) pressure: Option<OutputPressure>,
    force: bool,
    config_change: bool,
    // None while the reference chain is healthy, otherwise the earliest
    // capture timestamp for another force request. Zero means next input.
    retry_keyframe_at_us: Option<u64>,
}

pub(super) struct Slot<'a> {
    output: &'a mut Output,
    tx: &'a mpsc::Sender<EncodedUnit>,
    permit: Option<mpsc::Permit<'a, EncodedUnit>>,
}

impl Output {
    pub(super) fn new(reserve_first: bool, debug: bool) -> Self {
        Self {
            reserve_first,
            pressure: debug.then(OutputPressure::default),
            force: false,
            config_change: false,
            retry_keyframe_at_us: None,
        }
    }

    // Copy the shared request into each rendition before either can be
    // throttled. In the original mode the request lasts only this capture.
    pub(super) fn request(&mut self, force: bool, config_change: bool) {
        self.force = force || config_change || (self.reserve_first && self.force);
        self.config_change = config_change || (self.reserve_first && self.config_change);
    }

    pub(super) fn force_pending(&self) -> bool {
        self.force
    }

    pub(super) fn admit<'a>(&'a mut self, tx: &'a mpsc::Sender<EncodedUnit>) -> Option<Slot<'a>> {
        let permit = if self.reserve_first {
            match tx.try_reserve() {
                Ok(permit) => Some(permit),
                Err(mpsc::error::TrySendError::Full(_)) => {
                    // The encoder hasn't seen this input. Its last delivered
                    // reference is still valid, so don't manufacture an IDR.
                    if let Some(stats) = &mut self.pressure {
                        stats.skipped_full += 1;
                    }
                    return None;
                }
                Err(mpsc::error::TrySendError::Closed(_)) => return None,
            }
        } else {
            None
        };
        Some(Slot {
            output: self,
            tx,
            permit,
        })
    }
}

impl Slot<'_> {
    fn submission(&mut self, png: bool, force: bool) {
        if let Some(stats) = &mut self.output.pressure {
            // A successful reservation may have taken the last free slot.
            let capacity = if self.permit.is_some() { 1 } else { self.tx.capacity() };
            stats.submission(capacity, png, force);
        }
    }

    pub(super) fn begin_video(&mut self, reconfigured: bool, pts_us: u64) -> bool {
        let retry = self.output.retry_keyframe_at_us.is_some_and(|at| pts_us >= at);
        let force = std::mem::take(&mut self.output.force) || reconfigured || retry;
        self.output.config_change |= reconfigured;
        // A delayed MFT may first return NEED_MORE_INPUT or an older
        // delta. Issue the request once and wait for a clean point.
        if self.output.reserve_first && force {
            self.output.retry_keyframe_at_us = Some(pts_us.saturating_add(KEYFRAME_RETRY_US));
        }
        self.submission(false, force);
        force
    }

    pub(super) fn video_failed(&mut self) {
        // ProcessOutput may have lost an encoded reference. A fallback
        // PNG can stand alone but cannot repair an H.264/HEVC chain.
        if self.output.reserve_first {
            self.output.retry_keyframe_at_us.get_or_insert(0);
        }
    }

    pub(super) fn begin_png(&mut self) {
        self.submission(true, false);
    }

    pub(super) fn send_primary_video(self, unit: EncodedUnit, force_idr: &AtomicBool) {
        // Only the original late send can lose an encoded reference to
        // congestion. Recovery for the reserved path stays rendition-local.
        let late_send = self.permit.is_none();
        if !self.send(unit) && late_send {
            force_idr.store(true, Ordering::Release);
        }
    }

    pub(super) fn send(self, mut unit: EncodedUnit) -> bool {
        if unit.codec == EncodedCodec::PngLossless {
            self.output.force = false;
        } else if self.output.retry_keyframe_at_us.is_some() {
            if !unit.is_keyframe {
                if let Some(stats) = &mut self.output.pressure {
                    stats.suppressed_deltas += 1;
                }
                return false;
            }
            self.output.retry_keyframe_at_us = None;
        }
        unit.is_config_change |= std::mem::take(&mut self.output.config_change);
        let delivered = match self.permit {
            Some(permit) => {
                permit.send(unit);
                true
            }
            None => self.tx.try_send(unit).is_ok(),
        };
        if let Some(stats) = &mut self.output.pressure {
            stats.sent(delivered);
        }
        delivered
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn video(pts: u64, keyframe: bool) -> EncodedUnit {
        EncodedUnit {
            codec: EncodedCodec::H264AnnexB,
            is_keyframe: keyframe,
            is_config_change: false,
            is_roi: false,
            width: 1920,
            height: 1080,
            capture_ts_us: pts,
            encode_us: 1,
            geometry_epoch: 1,
            data: pts.to_le_bytes().to_vec(),
        }
    }

    #[test]
    fn full_queue_skips_gpu_and_png_but_late_send_still_measures_wasted_work() {
        for reserve in [false, true] {
            let (tx, mut rx) = mpsc::channel(1);
            tx.try_send(video(0, true)).unwrap();
            let mut output = Output::new(reserve, true);
            let idr = AtomicBool::new(false);
            for pts in 1..=100 {
                output.request(true, false);
                if let Some(mut slot) = output.admit(&tx) {
                    let mut unit = video(pts, true);
                    if pts % 2 == 0 {
                        assert!(slot.begin_video(false, pts));
                        slot.send_primary_video(unit, &idr);
                    } else {
                        slot.begin_png();
                        unit.codec = EncodedCodec::PngLossless;
                        assert!(!slot.send(unit));
                    }
                }
            }
            let stats = output.pressure.as_ref().unwrap();
            let work = if reserve { 0 } else { 100 };
            assert_eq!((stats.gpu, stats.png, stats.forced), (work / 2, work / 2, work / 2));
            assert_eq!(
                (stats.no_capacity, stats.dropped, stats.skipped_full),
                (work, work, 100 - work)
            );
            assert_eq!(rx.try_recv().unwrap().capture_ts_us, 0);
            assert_eq!(idr.load(Ordering::Acquire), !reserve);
            output.request(idr.swap(false, Ordering::AcqRel), false);
            assert!(output.force_pending());
            let mut slot = output.admit(&tx).unwrap();
            assert!(slot.begin_video(false, 101));
            slot.send_primary_video(video(101, true), &idr);
            assert!(rx.try_recv().unwrap().is_keyframe);
            assert!(!idr.load(Ordering::Acquire));
        }
    }

    #[test]
    fn either_rendition_can_stall_without_changing_the_other_or_breaking_references() {
        for capacity in [PRIMARY_CAPACITY, OBSERVER_CAPACITY] {
            let (slow_tx, mut slow_rx) = mpsc::channel(capacity);
            let (fast_tx, mut fast_rx) = mpsc::channel(1);
            let mut slow = Output::new(true, true);
            let mut fast = Output::new(true, true);
            for pts in 0..capacity as u64 + 100 {
                for (output, tx) in [(&mut slow, &slow_tx), (&mut fast, &fast_tx)] {
                    output.request(pts == 0, false);
                    if let Some(mut slot) = output.admit(tx) {
                        let keyframe = slot.begin_video(false, pts);
                        assert!(slot.send(video(pts, keyframe)));
                    }
                }
                let frame = fast_rx.try_recv().unwrap();
                assert_eq!(frame.data, pts.to_le_bytes());
                assert_eq!((frame.width, frame.height, frame.is_keyframe), (1920, 1080, pts == 0));
            }
            let stats = slow.pressure.as_ref().unwrap();
            assert_eq!((stats.gpu, stats.skipped_full, stats.forced), (capacity as u64, 100, 1));
            let stats = fast.pressure.unwrap();
            assert_eq!(
                (stats.gpu, stats.skipped_full, stats.forced),
                (capacity as u64 + 100, 0, 1)
            );
            for pts in 0..capacity as u64 {
                assert_eq!(slow_rx.try_recv().unwrap().capture_ts_us, pts);
            }
            // No submitted reference was lost. The next encoded delta is safe.
            let mut slot = slow.admit(&slow_tx).unwrap();
            assert!(!slot.begin_video(false, 200));
            assert!(slot.send(video(200, false)));
            assert!(!slow_rx.try_recv().unwrap().is_keyframe);
        }
    }

    #[test]
    fn coalesces_requests_across_full_queue_warmup_and_delayed_clean_point() {
        let (tx, mut rx) = mpsc::channel(1);
        tx.try_send(video(0, true)).unwrap();
        let mut output = Output::new(true, true);
        for i in 0..100 {
            output.request(i % 2 == 0, i == 1);
            assert!(output.admit(&tx).is_none());
        }
        rx.try_recv().unwrap();
        {
            let mut slot = output.admit(&tx).unwrap();
            assert!(slot.begin_video(false, 0));
            assert!(tx.try_send(video(0, false)).is_err(), "the last slot is reserved");
            // NEED_MORE_INPUT produces no packet and must return the slot.
        }
        assert_eq!(tx.capacity(), 1);
        for pts in [1, KEYFRAME_RETRY_US - 1, KEYFRAME_RETRY_US] {
            output.request(false, false);
            let mut slot = output.admit(&tx).unwrap();
            assert_eq!(slot.begin_video(false, pts), pts == KEYFRAME_RETRY_US);
            assert!(!slot.send(video(pts, false)));
            assert!(rx.try_recv().is_err());
        }
        let mut slot = output.admit(&tx).unwrap();
        assert!(!slot.begin_video(false, KEYFRAME_RETRY_US + 1));
        assert!(slot.send(video(5, true)));
        assert!(rx.try_recv().unwrap().is_config_change);
        let mut slot = output.admit(&tx).unwrap();
        assert!(!slot.begin_video(false, 2 * KEYFRAME_RETRY_US));
        assert!(slot.send(video(6, false)));
        assert!(!rx.try_recv().unwrap().is_config_change);
        let stats = output.pressure.unwrap();
        assert_eq!(
            (stats.gpu, stats.png, stats.forced, stats.suppressed_deltas),
            (6, 0, 2, 3)
        );
        assert_eq!((stats.skipped_full, stats.no_capacity, stats.dropped), (100, 0, 0));
    }

    #[test]
    fn png_only_failure_releases_capacity_and_preserves_the_pending_change_without_diagnostics() {
        let (tx, mut rx) = mpsc::channel(1);
        let mut output = Output::new(true, false);
        output.request(true, true);
        {
            let mut slot = output.admit(&tx).unwrap();
            slot.begin_png();
            // Readback failed before a unit could be sent.
        }
        assert_eq!(tx.capacity(), 1);
        output.request(false, false);
        assert!(output.force_pending());
        let mut slot = output.admit(&tx).unwrap();
        slot.begin_png();
        let mut unit = video(1, true);
        unit.codec = EncodedCodec::PngLossless;
        assert!(slot.send(unit));
        assert!(rx.try_recv().unwrap().is_config_change);
        assert!(!output.force_pending());
        assert!(output.pressure.is_none());
        rx.close();
        assert!(output.admit(&tx).is_none());
        assert!(matches!(rx.try_recv(), Err(mpsc::error::TryRecvError::Disconnected)));
    }

    #[test]
    fn fallback_uses_one_permit_and_does_not_repair_a_lost_video_reference() {
        let (tx, mut rx) = mpsc::channel(1);
        let mut output = Output::new(true, true);
        let mut slot = output.admit(&tx).unwrap();
        assert!(!slot.begin_video(false, 0));
        slot.video_failed();
        slot.begin_png();
        assert_eq!(tx.capacity(), 0);
        let mut png = video(1, true);
        png.codec = EncodedCodec::PngLossless;
        assert!(slot.send(png));
        assert_eq!(rx.try_recv().unwrap().codec, EncodedCodec::PngLossless);
        let mut slot = output.admit(&tx).unwrap();
        assert!(slot.begin_video(false, 2));
        assert!(!slot.send(video(2, false)));
        let mut slot = output.admit(&tx).unwrap();
        assert!(!slot.begin_video(false, 3));
        assert!(slot.send(video(3, true)));
        assert!(rx.try_recv().unwrap().is_keyframe);
        drop(rx);
        assert!(output.admit(&tx).is_none());
        let stats = output.pressure.unwrap();
        assert_eq!((stats.gpu, stats.png, stats.forced), (3, 1, 1));
        assert_eq!((stats.no_capacity, stats.dropped, stats.skipped_full), (0, 0, 0));
    }
}
