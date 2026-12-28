// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Per-connection picture credit for flow-v1 and flow-v2. Charge framing
//! and payload once, from hub admission through the cumulative ACK.
//! Audio uses an independent sequence. Control and legacy traffic do not
//! participate in the picture acknowledgment protocol.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const WINDOW_BYTES: usize = 4 * 1024 * 1024;
const WINDOW_FRAMES: usize = 48;
const DETAIL_THRESHOLD: usize = 1024 * 1024;
const RECOVERY_BYTES: usize = 512 * 1024;
const OPUS_HISTORY: usize = 512;
const ACK_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Picture {
    Delta,
    Key,
    Still,
    Detail,
}

#[derive(Default)]
pub(super) struct Acknowledged {
    pub(super) last_picture: Option<u32>,
    pub(super) request_refresh: bool,
}

/// Shared only with this connection's hub slot. No encode, allocation or
/// socket I/O runs under this lock. The last owner drops any unused credit.
#[derive(Default)]
pub(super) struct Budget {
    bytes: usize,
    frames: usize,
    needs_key: bool,
    request_refresh: bool,
}

impl Budget {
    pub(super) fn reserve(&mut self, kind: Picture, bytes: usize, ready: bool) -> bool {
        if self.needs_key && matches!(kind, Picture::Delta | Picture::Detail) {
            return false;
        }
        if kind == Picture::Detail && self.bytes > DETAIL_THRESHOLD {
            return false;
        }
        // Allow one protocol-valid picture larger than the soft limit only
        // when both the hub queue and the socket window are empty.
        let ordinary = self.frames == 0 || (self.frames < WINDOW_FRAMES && self.bytes + bytes <= WINDOW_BYTES);
        let recovery = self.needs_key
            && kind == Picture::Key
            && self.frames <= WINDOW_FRAMES
            && self.bytes <= WINDOW_BYTES
            && bytes <= RECOVERY_BYTES;
        if !ready || !(ordinary || recovery) {
            if kind != Picture::Detail {
                self.request_refresh = true;
                self.needs_key |= kind != Picture::Still;
            }
            return false;
        }
        self.bytes += bytes;
        self.frames += 1;
        if kind == Picture::Key {
            self.needs_key = false;
        }
        if !self.needs_key && matches!(kind, Picture::Key | Picture::Still) {
            self.request_refresh = false;
        }
        true
    }

    fn release(&mut self, frames: usize, bytes: usize) -> bool {
        self.frames -= frames;
        self.bytes -= bytes;
        self.frames < WINDOW_FRAMES && self.bytes < WINDOW_BYTES && std::mem::take(&mut self.request_refresh)
    }
}

#[derive(Default)]
pub(super) struct Window {
    pub(super) budget: Arc<Mutex<Budget>>,
    // Use local wire order, since both tracks start at zero and can wrap.
    // Acknowledging a prefix never renumbers the remaining packets.
    next: u64,
    sent_bytes: usize,
    sent: VecDeque<(u32, usize, Instant, u64)>,
    pictures: HashMap<u32, u64>,
    opus: VecDeque<(u32, u64)>,
    audio: HashMap<u32, u64>,
    // A conservative guard for evicted Opus IDs. Gaps and wraparound may
    // withhold credit, but an evicted ID can never grant picture credit.
    older_opus: Option<std::ops::RangeInclusive<u32>>,
}

impl Window {
    /// The pending side includes a partial write until its flush completes.
    pub(super) fn picture_bytes(&self) -> (usize, usize) {
        let total = self.budget.lock().unwrap_or_else(|p| p.into_inner()).bytes;
        (self.sent_bytes, total - self.sent_bytes)
    }

    pub(super) fn deadline(&self) -> Option<Instant> {
        self.sent.front().map(|entry| entry.2 + ACK_TIMEOUT)
    }

    // Queued pictures have already consumed credit. Only the writer assigns
    // an ACK position and starts the deadline, in actual socket order.
    pub(super) fn sent(&mut self, seq: u32, bytes: usize, now: Instant) {
        self.sent_bytes += bytes;
        self.pictures.entry(seq).or_insert(self.next);
        self.sent.push_back((seq, bytes, now, self.next));
        self.next += 1;
    }

    pub(super) fn opus_sent(&mut self, seq: u32) {
        if self.opus.len() == OPUS_HISTORY {
            let (old, _) = self.opus.pop_front().unwrap();
            self.audio.remove(&old);
            let range = self.older_opus.get_or_insert(old..=old);
            *range = old.min(*range.start())..=old.max(*range.end());
        }
        self.audio.entry(seq).or_insert(self.next);
        self.opus.push_back((seq, self.next));
        self.next += 1;
    }

    pub(super) fn opus_pending(&self, seq: u32) -> bool {
        self.audio.contains_key(&seq) || self.evicted_opus(seq)
    }

    fn evicted_opus(&self, seq: u32) -> bool {
        self.older_opus.as_ref().is_some_and(|range| range.contains(&seq))
    }

    // Both ACK formats omit the track. Credit only the earliest matching
    // prefix. A stale ACK costs one lookup per track, each receipt retires once.
    pub(super) fn acknowledge(&mut self, seq: u32) -> Acknowledged {
        if self.evicted_opus(seq) {
            return Acknowledged::default();
        }
        let Some(&through) = self.pictures.get(&seq).into_iter().chain(self.audio.get(&seq)).min() else {
            return Acknowledged::default();
        };
        while self.opus.front().is_some_and(|entry| entry.1 <= through) {
            let (seq, _) = self.opus.pop_front().unwrap();
            self.audio.remove(&seq);
            self.older_opus = None;
        }
        let mut ack = Acknowledged::default();
        let previous_bytes = self.sent_bytes;
        let before = self.sent.len();
        while self.sent.front().is_some_and(|entry| entry.3 <= through) {
            let (seq, size, _, _) = self.sent.pop_front().unwrap();
            self.pictures.remove(&seq);
            ack.last_picture = Some(seq);
            self.sent_bytes -= size;
        }
        if ack.last_picture.is_some() {
            ack.request_refresh = self
                .budget
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .release(before - self.sent.len(), previous_bytes - self.sent_bytes);
        }
        ack
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    impl Window {
        fn bytes(&self) -> usize {
            self.budget.lock().unwrap().bytes
        }

        fn try_send(&mut self, kind: Picture, seq: u32, bytes: usize, now: Instant) -> bool {
            if !self.budget.lock().unwrap().reserve(kind, bytes, true) {
                return false;
            }
            self.sent(seq, bytes, now);
            true
        }
    }

    #[test]
    fn no_ack_picture_bytes_and_entry_count_stay_bounded() {
        let start = Instant::now();
        for kind in [Picture::Delta, Picture::Key, Picture::Still, Picture::Detail] {
            for size in [69, 128 * 1024, 1024 * 1024 + 69, 8 * 1024 * 1024 + 69] {
                let mut window = Window::default();
                for seq in 0..500 {
                    window.try_send(kind, seq, size, start + Duration::from_millis(seq.into()));
                    assert!(window.bytes() <= (WINDOW_BYTES + RECOVERY_BYTES).max(size));
                    assert!(window.sent.len() <= WINDOW_FRAMES + 1);
                }
                assert_eq!(window.deadline(), Some(start + ACK_TIMEOUT));
                assert!(!window.acknowledge(1000).request_refresh);
                assert_eq!(window.deadline(), Some(start + ACK_TIMEOUT));
            }
        }
    }

    #[test]
    fn one_recovery_slot_cannot_be_reused_by_continuous_keyframes() {
        let mut window = Window::default();
        let now = Instant::now();
        assert!(window.try_send(Picture::Key, u32::MAX, WINDOW_BYTES, now));
        assert!(!window.try_send(Picture::Delta, 99, 100, now));
        assert!(!window.try_send(Picture::Key, 99, RECOVERY_BYTES + 1, now));
        assert!(window.try_send(Picture::Key, 1, RECOVERY_BYTES, now));
        assert!(!window.try_send(Picture::Key, 99, 100, now));
        assert_eq!(window.bytes(), WINDOW_BYTES + RECOVERY_BYTES);
        assert!(window.acknowledge(1).request_refresh);
        assert_eq!(window.deadline(), None);
        assert_eq!(window.bytes(), 0);
        assert!(!window.acknowledge(1).request_refresh);
        assert!(!window.try_send(Picture::Delta, 99, 100, now));
        assert!(!window.try_send(Picture::Detail, 99, 100, now));
        assert!(window.try_send(Picture::Key, 4, 100, now));
        assert!(window.try_send(Picture::Delta, 99, 100, now));
    }

    #[test]
    fn coalesced_audio_ack_cannot_retire_later_pictures_or_extend_a_stall() {
        let now = Instant::now();
        let mut window = Window::default();
        assert!(window.try_send(Picture::Key, 77, 1000, now));
        window.opus_sent(78);
        assert!(window.try_send(Picture::Delta, 78, 200, now));
        window.opus_sent(79);
        assert!(!window.acknowledge(78).request_refresh);
        assert_eq!(window.bytes(), 200);
        assert!(!window.acknowledge(79).request_refresh);
        assert_eq!(window.bytes(), 0);
        assert!(window.opus.is_empty());
        assert!(window.try_send(Picture::Still, 81, 100, now));
        for seq in 100..10_000 {
            window.opus_sent(seq);
        }
        assert_eq!(window.opus.len(), 512);
        assert_eq!(window.audio.len(), OPUS_HISTORY);
        assert!(!window.acknowledge(79).request_refresh);
        assert_eq!(window.deadline(), Some(now + ACK_TIMEOUT));
        assert!(!window.acknowledge(9_999).request_refresh);
        assert_eq!(window.deadline(), None);
    }

    #[test]
    fn late_opus_ack_cannot_release_a_picture_with_the_same_sequence() {
        let now = Instant::now();
        let mut window = Window::default();
        window.opus_sent(7);
        assert!(window.try_send(Picture::Still, 7, WINDOW_BYTES, now));
        assert!(!window.try_send(Picture::Still, 99, 1, now));
        let audio = window.acknowledge(7);
        assert_eq!(audio.last_picture, None);
        assert!(!audio.request_refresh);
        assert_eq!(window.bytes(), WINDOW_BYTES);
        assert_eq!(window.deadline(), Some(now + ACK_TIMEOUT));
        let picture = window.acknowledge(7);
        assert_eq!(picture.last_picture, Some(7));
        assert!(picture.request_refresh);
        assert_eq!(window.deadline(), None);
    }

    #[test]
    fn cumulative_ack_keeps_audio_after_the_acknowledged_packet() {
        let now = Instant::now();
        let mut window = Window::default();
        assert!(window.try_send(Picture::Key, 5, 100, now));
        window.opus_sent(6);
        window.opus_sent(7);
        assert_eq!(window.acknowledge(5).last_picture, Some(5));
        assert!(window.try_send(Picture::Delta, 6, 10, now));
        assert!(window.try_send(Picture::Detail, 7, 20, now));
        assert_eq!(window.acknowledge(6).last_picture, None);
        assert_eq!(window.acknowledge(7).last_picture, None);
        assert_eq!(window.bytes(), 30);
        window.opus_sent(8);
        assert_eq!(window.acknowledge(8).last_picture, Some(7));
        assert_eq!(window.bytes(), 0);
    }

    #[test]
    fn evicted_audio_ids_cannot_grant_picture_credit() {
        let mut window = Window::default();
        for seq in 0..=OPUS_HISTORY as u32 {
            window.opus_sent(seq);
        }
        assert_eq!(window.opus.len(), OPUS_HISTORY);
        assert!(window.opus_pending(0));
        assert!(!window.opus_pending(10_000));
        assert!(window.try_send(Picture::Still, 0, 42, Instant::now()));
        assert_eq!(window.acknowledge(0).last_picture, None);
        assert_eq!(window.bytes(), 42);
        assert_eq!(window.acknowledge(1).last_picture, None);
        assert!(!window.opus_pending(0));
        assert_eq!(window.acknowledge(0).last_picture, Some(0));
        assert_eq!(window.bytes(), 0);
    }

    #[test]
    fn slow_ack_releases_only_delivered_bytes_and_preserves_the_oldest_deadline() {
        let now = Instant::now();
        let mut window = Window::default();
        assert!(window.try_send(Picture::Still, 42, 101, now));
        assert!(window.try_send(Picture::Detail, 43, 72, now + Duration::from_secs(1)));
        assert!(!window.acknowledge(42).request_refresh);
        assert_eq!(window.bytes(), 72);
        assert_eq!(window.deadline(), Some(now + ACK_TIMEOUT + Duration::from_secs(1)));
        for seq in 44..544 {
            window.try_send(Picture::Still, seq, 100_000, now);
            if seq % 10 == 0 {
                if let Some(&(oldest, _, _, _)) = window.sent.front() {
                    window.acknowledge(oldest);
                }
            }
            assert_eq!(window.pictures.len(), window.sent.len());
            assert!(window.bytes() <= WINDOW_BYTES);
            assert_eq!(window.bytes(), window.sent.iter().map(|entry| entry.1).sum::<usize>());
        }
    }
}
