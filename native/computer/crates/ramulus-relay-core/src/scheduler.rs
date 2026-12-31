// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! 4-tier pre-encryption priority scheduler for Host-side `RelayMux`.
//!
//! Because Noise ciphertext records cannot be reordered once encrypted, priority
//! scheduling MUST happen **before** encryption:
//! - `P0Control`: flow-control `credit`, `reset`, `emergency-stop`, stream HEAD for control
//! - `P1Interactive`: interactive control/input/control-batch, terminal, SSE events, small API JSON
//! - `P2Media`: pre-shaped `ramulus-media-core` live Computer/Browser frames
//! - `P3Bulk`: file downloads & large bodies, sliced into 16–32 KiB bursts (default 24 KiB)
//!   with per-stream fair round-robin so a 4 MiB download never stalls clicks or video.

use std::collections::{HashMap, VecDeque};

use bytes::Bytes;
use tokio::sync::OwnedSemaphorePermit;

use crate::mux::{encode_mux_frame, MuxFrameType, MAX_MUX_PAYLOAD_BYTES};

/// Default bulk data burst slice (24 KiB, right inside the spec's 16–32 KiB envelope).
pub const DEFAULT_BULK_CHUNK_BYTES: usize = 24 * 1024;
/// Maximum consecutive higher-priority frames before granting a fairness slot to lower tiers.
pub const DEFAULT_FAIRNESS_BURST_LIMIT: usize = 8;
/// CoDel-style sojourn AQM ceiling for non-keyframe `P2Media` frames before Noise encryption.
pub const DEFAULT_MAX_MEDIA_SOJOURN_MS: u64 = 150;

// A session can contain many independent streams and control frames.
// Bound both payload and metadata even when its shared WS writer stalls.
const MAX_SESSION_QUEUE_BYTES: usize = 8 * 1024 * 1024;
const MAX_SESSION_QUEUE_FRAMES: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum PriorityTier {
    P0Control = 0,
    P1Interactive = 1,
    P2Media = 2,
    P3Bulk = 3,
}

impl PriorityTier {
    /// Classify a Relay HTTP request path into its default response scheduling tier.
    pub fn classify_http_path(path: &str, content_type: Option<&str>, is_streaming: bool) -> Self {
        let path = path.split(['?', '#']).next().unwrap_or_default();
        // Download names and query parameters are opaque, even for image previews.
        if path.ends_with("/file-preview") || path.starts_with("/api/attachments/") {
            return Self::P3Bulk;
        }
        let mime = content_type
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if path.contains("emergency-stop") || path.contains("emergency_stop") {
            return Self::P0Control;
        }
        if path.contains("/control-batch")
            || path.contains("/control")
            || path.contains("/terminal")
            || path.contains("/events")
            || matches!(mime.as_str(), "text/event-stream" | "application/x-ndjson")
        {
            return Self::P1Interactive;
        }
        if path.contains("/computer/sessions/") && path.contains("/stream")
            || path.contains("/browser/") && path.contains("/stream")
            || mime == "application/x-ramulus-media"
            || path.contains("/stream-http")
            || path.contains("/screenshot")
            || mime.starts_with("video/")
            || mime.starts_with("audio/")
            || mime.starts_with("image/")
        {
            return Self::P2Media;
        }
        if is_streaming
            || mime == "application/octet-stream"
            || path.ends_with("/file")
            || path.contains("/files/")
            || path.contains("/download")
            || path.contains("/recordings/")
        {
            return Self::P3Bulk;
        }
        Self::P1Interactive
    }
}

#[derive(Debug, Clone)]
pub struct ScheduledFrame {
    pub stream_id: u32,
    pub tier: PriorityTier,
    pub wire: Bytes,
    pub enqueued_order: u64,
    /// Enqueue timestamp in ms (0 when AQM age tracking is not applied).
    pub enqueued_ms: u64,
    /// True for non-keyframe `P2Media` delta frames eligible for pre-encryption sojourn AQM drop.
    pub droppable: bool,
}

#[derive(Debug, Clone, Default)]
pub struct SchedulerStats {
    pub enqueued_by_tier: [u64; 4],
    pub dequeued_by_tier: [u64; 4],
    pub bulk_slices_emitted: u64,
    pub fairness_grants: u64,
    /// Expired non-keyframe `P2Media` chunks dropped by pre-encryption sojourn AQM.
    pub media_aqm_drops: u64,
    pub peak_pending_frames: usize,
    pub peak_pending_bytes: usize,
    /// Terminal for this session. The owner must retire its transport.
    pub overflowed: bool,
}

// Keep the read reservation with the plaintext until dequeue or cancellation.
pub(crate) type BulkPermits = (OwnedSemaphorePermit, OwnedSemaphorePermit);
struct QueuedFrame {
    frame: ScheduledFrame,
    _reservation: Option<BulkPermits>,
}

#[derive(Default)]
struct TierQueue {
    /// Per-stream FIFO queues so frames within a single stream stay strictly ordered.
    by_stream: HashMap<u32, VecDeque<QueuedFrame>>,
    /// Round-robin ring of stream IDs that currently have at least one pending frame.
    ring: VecDeque<u32>,
    frames: usize,
    bytes: usize,
}

impl TierQueue {
    fn push(&mut self, frame: ScheduledFrame, reservation: Option<BulkPermits>) {
        self.frames += 1;
        self.bytes += frame.wire.len();
        let sid = frame.stream_id;
        let q = self.by_stream.entry(sid).or_default();
        let was_empty = q.is_empty();
        q.push_back(QueuedFrame {
            frame,
            _reservation: reservation,
        });
        if was_empty {
            self.ring.push_back(sid);
        }
    }

    fn pop_round_robin_filtered<F>(&mut self, mut keep: F) -> (Option<ScheduledFrame>, u64)
    where
        F: FnMut(&ScheduledFrame) -> bool,
    {
        let mut dropped = 0u64;
        while let Some(sid) = self.ring.pop_front() {
            if let Some(q) = self.by_stream.get_mut(&sid) {
                while let Some(QueuedFrame { frame, .. }) = q.pop_front() {
                    self.frames -= 1;
                    self.bytes -= frame.wire.len();
                    if keep(&frame) {
                        if !q.is_empty() {
                            self.ring.push_back(sid);
                        } else {
                            self.by_stream.remove(&sid);
                        }
                        return (Some(frame), dropped);
                    }
                    dropped += 1;
                }
            }
            self.by_stream.remove(&sid);
        }
        (None, dropped)
    }

    fn pop_round_robin(&mut self) -> Option<ScheduledFrame> {
        self.pop_round_robin_filtered(|_| true).0
    }

    fn is_empty(&self) -> bool {
        self.ring.is_empty()
    }

    fn len_frames(&self) -> usize {
        self.frames
    }

    fn remove_stream(&mut self, stream_id: u32) -> usize {
        let Some(queue) = self.by_stream.remove(&stream_id) else {
            return 0;
        };
        let removed = queue.len();
        self.frames -= removed;
        self.bytes -= queue.iter().map(|f| f.frame.wire.len()).sum::<usize>();
        self.ring.retain(|&id| id != stream_id);
        removed
    }
}

/// 4-tier pre-encryption RelayMux frame scheduler with bounded bulk burst slicing
/// and anti-starvation fairness.
pub struct RelayPriorityScheduler {
    tiers: [TierQueue; 4],
    bulk_chunk_bytes: usize,
    fairness_burst_limit: usize,
    max_media_sojourn_ms: u64,
    high_tier_streak: usize,
    seq: u64,
    stats: SchedulerStats,
}

impl Default for RelayPriorityScheduler {
    fn default() -> Self {
        Self::new(DEFAULT_BULK_CHUNK_BYTES, DEFAULT_FAIRNESS_BURST_LIMIT)
    }
}

impl RelayPriorityScheduler {
    pub fn new(bulk_chunk_bytes: usize, fairness_burst_limit: usize) -> Self {
        Self {
            tiers: [
                TierQueue::default(),
                TierQueue::default(),
                TierQueue::default(),
                TierQueue::default(),
            ],
            bulk_chunk_bytes: bulk_chunk_bytes.clamp(16 * 1024, 32 * 1024),
            fairness_burst_limit: fairness_burst_limit.max(1),
            max_media_sojourn_ms: DEFAULT_MAX_MEDIA_SOJOURN_MS,
            high_tier_streak: 0,
            seq: 0,
            stats: SchedulerStats::default(),
        }
    }

    pub fn with_max_media_sojourn_ms(mut self, max_ms: u64) -> Self {
        self.max_media_sojourn_ms = max_ms.max(20);
        self
    }

    pub fn bulk_chunk_bytes(&self) -> usize {
        self.bulk_chunk_bytes
    }

    /// Enqueue a pre-encoded 9-byte `RelayMux` wire frame into its priority tier.
    pub fn enqueue_wire(&mut self, stream_id: u32, tier: PriorityTier, wire: Bytes) {
        self.enqueue_wire_with_aqm(stream_id, tier, wire, 0, false, None);
    }

    pub(crate) fn enqueue_bulk(&mut self, stream_id: u32, wire: Bytes, permit: BulkPermits) {
        self.enqueue_wire_with_aqm(stream_id, PriorityTier::P3Bulk, wire, 0, false, Some(permit));
    }

    fn enqueue_wire_with_aqm(
        &mut self,
        stream_id: u32,
        tier: PriorityTier,
        wire: Bytes,
        enqueued_ms: u64,
        droppable: bool,
        reservation: Option<BulkPermits>,
    ) {
        let frames = self.pending_frames() + 1;
        let bytes = self.pending_bytes().saturating_add(wire.len());
        if self.stats.overflowed || frames > MAX_SESSION_QUEUE_FRAMES || bytes > MAX_SESSION_QUEUE_BYTES {
            self.stats.overflowed = true;
            return;
        }
        self.stats.peak_pending_frames = self.stats.peak_pending_frames.max(frames);
        self.stats.peak_pending_bytes = self.stats.peak_pending_bytes.max(bytes);
        self.seq = self.seq.wrapping_add(1);
        let idx = tier as usize;
        self.stats.enqueued_by_tier[idx] += 1;
        self.tiers[idx].push(
            ScheduledFrame {
                stream_id,
                tier,
                wire,
                enqueued_order: self.seq,
                enqueued_ms,
                droppable,
            },
            reservation,
        );
    }

    /// Enqueue a `P2Media` frame with pre-encryption sojourn AQM metadata.
    /// Non-keyframe delta frames older than `max_media_sojourn_ms` are dropped before
    /// Noise encryption during Relay stalls, preserving keyframes and saving quota/CPU.
    pub fn enqueue_media_data(
        &mut self,
        stream_id: u32,
        payload: &[u8],
        now_ms: u64,
        is_keyframe: bool,
    ) -> anyhow::Result<usize> {
        let mut count = 0usize;
        for chunk in payload.chunks(MAX_MUX_PAYLOAD_BYTES) {
            let wire = encode_mux_frame(stream_id, MuxFrameType::Data, chunk)?;
            self.enqueue_wire_with_aqm(stream_id, PriorityTier::P2Media, wire, now_ms, !is_keyframe, None);
            anyhow::ensure!(!self.stats.overflowed, "Relay session output queue full");
            count += 1;
        }
        Ok(count)
    }

    /// Enqueue a `DATA` payload; for `P3Bulk`, automatically slices payloads larger
    /// than `bulk_chunk_bytes` (16–32 KiB) so interactive and media frames can
    /// interleave between bulk records prior to Noise encryption!
    pub fn enqueue_data(&mut self, stream_id: u32, tier: PriorityTier, payload: &[u8]) -> anyhow::Result<usize> {
        let max_slice = match tier {
            PriorityTier::P3Bulk => self.bulk_chunk_bytes,
            _ => MAX_MUX_PAYLOAD_BYTES,
        };
        let mut count = 0usize;
        for chunk in payload.chunks(max_slice) {
            let wire = encode_mux_frame(stream_id, MuxFrameType::Data, chunk)?;
            self.enqueue_wire(stream_id, tier, wire);
            anyhow::ensure!(!self.stats.overflowed, "Relay session output queue full");
            if tier == PriorityTier::P3Bulk {
                self.stats.bulk_slices_emitted += 1;
            }
            count += 1;
        }
        Ok(count)
    }

    /// Drop any queued frames for a cancelled/reset stream across all tiers.
    pub fn cancel_stream(&mut self, stream_id: u32) -> usize {
        self.tiers.iter_mut().map(|q| q.remove_stream(stream_id)).sum()
    }

    pub fn pending_bytes(&self) -> usize {
        self.tiers.iter().map(|q| q.bytes).sum()
    }

    pub fn pending_frames(&self) -> usize {
        self.tiers.iter().map(TierQueue::len_frames).sum()
    }

    pub fn is_empty(&self) -> bool {
        self.tiers.iter().all(TierQueue::is_empty)
    }

    pub fn stats(&self) -> &SchedulerStats {
        &self.stats
    }

    pub(crate) fn front_cost(&self, tier: PriorityTier) -> Option<usize> {
        if self.stats.overflowed {
            return None;
        }
        let q = &self.tiers[tier as usize];
        Some(q.by_stream.get(q.ring.front()?)?.front()?.frame.wire.len())
    }

    pub(crate) fn has_stream(&self, stream: u32) -> bool {
        self.tiers.iter().any(|q| q.by_stream.contains_key(&stream))
    }

    pub(crate) fn pop_tier(&mut self, tier: PriorityTier, now_ms: u64) -> Option<ScheduledFrame> {
        if self.stats.overflowed {
            return None;
        }
        let idx = tier as usize;
        let q = &mut self.tiers[idx];
        let frame = if tier == PriorityTier::P2Media {
            let max_age = self.max_media_sojourn_ms;
            let (frame, dropped) = q.pop_round_robin_filtered(|f| {
                now_ms == 0 || !f.droppable || f.enqueued_ms == 0 || now_ms.saturating_sub(f.enqueued_ms) <= max_age
            });
            self.stats.media_aqm_drops += dropped;
            frame?
        } else {
            q.pop_round_robin()?
        };
        self.stats.dequeued_by_tier[idx] += 1;
        Some(frame)
    }

    pub fn next_frame(&mut self) -> Option<ScheduledFrame> {
        self.next_frame_at(0)
    }

    /// The standalone scheduler and shared writer both use the same per-tier FIFO.
    pub fn next_frame_at(&mut self, now_ms: u64) -> Option<ScheduledFrame> {
        use PriorityTier::*;
        if let Some(f) = self.pop_tier(P0Control, now_ms) {
            return Some(f);
        }
        let high = self.front_cost(P1Interactive).is_some() || self.front_cost(P2Media).is_some();
        if high && self.high_tier_streak >= self.fairness_burst_limit {
            if let Some(f) = self.pop_tier(P3Bulk, now_ms) {
                self.high_tier_streak = 0;
                self.stats.fairness_grants += 1;
                return Some(f);
            }
        }
        for tier in [P1Interactive, P2Media] {
            if let Some(f) = self.pop_tier(tier, now_ms) {
                self.high_tier_streak = self.high_tier_streak.saturating_add(1);
                return Some(f);
            }
        }
        let frame = self.pop_tier(P3Bulk, now_ms)?;
        self.high_tier_streak = 0;
        Some(frame)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_paths_cannot_inherit_priorities_from_user_content() {
        use PriorityTier::*;
        for (path, mime, expected) in [
            (
                "/api/workspaces/w/file-preview?path=/terminal/emergency-stop",
                "image/jpeg",
                P3Bulk,
            ),
            ("/api/attachments/emergency_stop", "text/event-stream", P3Bulk),
            ("/api/events?cursor=/file-preview", "", P1Interactive),
            ("/api/blob", "APPLICATION/octet-stream; name=file", P3Bulk),
            ("/api/computer/sessions/c/stream", "video/mp4", P2Media),
        ] {
            assert_eq!(PriorityTier::classify_http_path(path, Some(mime), false), expected);
        }
    }

    #[test]
    fn session_budget_reclaims_drops_and_cancellation_before_failing_closed() {
        let mut s = RelayPriorityScheduler::default();
        s.enqueue_media_data(4, &[0; 128], 1, false).unwrap();
        s.enqueue_data(7, PriorityTier::P3Bulk, &[1; 48000]).unwrap();
        assert_eq!(s.pending_bytes(), 128 + 9 + 48000 + 18);
        assert_eq!(s.cancel_stream(7), 2);
        assert_eq!(s.pending_bytes(), 137);
        assert!(s.next_frame_at(1000).is_none());
        assert_eq!((s.pending_bytes(), s.pending_frames()), (0, 0));

        let block = Bytes::from(vec![0; 32768]);
        for i in 0..MAX_SESSION_QUEUE_BYTES / block.len() {
            s.enqueue_wire(i as u32, PriorityTier::P3Bulk, block.clone());
        }
        assert_eq!(s.pending_bytes(), MAX_SESSION_QUEUE_BYTES);
        assert!(!s.stats().overflowed);
        assert!(s.enqueue_data(8, PriorityTier::P1Interactive, &[0]).is_err());
        assert!(s.stats().overflowed);
        assert_eq!(s.stats().peak_pending_bytes, MAX_SESSION_QUEUE_BYTES);
        assert!(s.next_frame().is_none());
        assert_eq!(s.cancel_stream(0), 1);
        assert!(s.next_frame().is_none());
    }

    #[test]
    fn many_small_control_frames_cannot_grow_the_metadata_queue() {
        let mut s = RelayPriorityScheduler::default();
        for i in 0..=MAX_SESSION_QUEUE_FRAMES {
            s.enqueue_wire(i as u32, PriorityTier::P0Control, Bytes::from_static(&[0; 9]));
        }
        assert!(s.stats().overflowed);
        assert_eq!(s.pending_frames(), MAX_SESSION_QUEUE_FRAMES);
        assert_eq!(s.stats().peak_pending_frames, MAX_SESSION_QUEUE_FRAMES);
        assert_eq!(s.pending_bytes(), MAX_SESSION_QUEUE_FRAMES * 9);
    }

    /// Deterministic wire-time simulation under an 8 Mbps link with 4 MiB bulk download,
    /// 60 FPS media, and interactive click/control bursts, verifying T17 SLA
    /// (interactive P95 improvement >= 25%, bulk throughput regression <= 10%).
    #[test]
    fn mixed_8mbps_media_plus_4mib_bulk_improves_interactive_p95_and_preserves_bulk() {
        let link_bytes_per_ms = 1_000.0_f64; // 8 Mbps = 1,000,000 B/s = 1,000 B/ms
        let bulk_total = 4 * 1024 * 1024; // 4 MiB download
        let bulk_payload = vec![0xABu8; bulk_total];

        // Baseline: single FIFO with 58 KiB bulk chunks
        let mut fifo_q: VecDeque<(bool, usize, f64)> = VecDeque::new();
        for chunk in bulk_payload.chunks(58 * 1024) {
            fifo_q.push_back((false, chunk.len() + 27, 0.0));
        }
        // Inject 40 interactive control replies arriving every 25 ms while bulk is queued
        let mut fifo_interactive_latencies = Vec::new();
        let mut t_fifo = 0.0_f64;
        let mut next_click_at = 25.0_f64;
        let mut clicks_sent = 0usize;
        while let Some((is_click, sz, enq_t)) = fifo_q.pop_front() {
            let tx_ms = sz as f64 / link_bytes_per_ms;
            t_fifo = t_fifo.max(enq_t) + tx_ms;
            if is_click {
                fifo_interactive_latencies.push(t_fifo - enq_t);
            }
            while clicks_sent < 40 && t_fifo >= next_click_at {
                fifo_q.push_back((true, 256, next_click_at));
                clicks_sent += 1;
                next_click_at += 25.0;
            }
        }
        fifo_interactive_latencies.sort_by(|a, b| a.total_cmp(b));
        let fifo_p95 = fifo_interactive_latencies[(fifo_interactive_latencies.len() * 95) / 100];
        let fifo_bulk_done_ms = t_fifo;

        // Rust 4-tier priority scheduler: 24 KiB bulk slices, P1 interactive, P2 media
        let mut sched = RelayPriorityScheduler::new(24 * 1024, 8);
        sched.enqueue_data(101, PriorityTier::P3Bulk, &bulk_payload).unwrap();
        let mut enq_times: HashMap<u64, f64> = HashMap::new();
        let mut prio_interactive_latencies = Vec::new();
        let mut t_prio = 0.0_f64;
        let mut next_click = 25.0_f64;
        let mut prio_clicks = 0usize;
        let mut prio_bulk_done_ms = 0.0_f64;

        while let Some(frame) = sched.next_frame() {
            let tx_ms = (frame.wire.len() + 18) as f64 / link_bytes_per_ms;
            let enq_t = enq_times.remove(&frame.enqueued_order).unwrap_or(0.0);
            t_prio = t_prio.max(enq_t) + tx_ms;
            if frame.tier == PriorityTier::P1Interactive {
                prio_interactive_latencies.push(t_prio - enq_t);
            } else if frame.tier == PriorityTier::P3Bulk {
                prio_bulk_done_ms = t_prio;
            }
            while prio_clicks < 40 && t_prio >= next_click {
                let wire = encode_mux_frame(201 + prio_clicks as u32, MuxFrameType::Inline, &[0u8; 220]).unwrap();
                sched.enqueue_wire(201 + prio_clicks as u32, PriorityTier::P1Interactive, wire);
                enq_times.insert(sched.seq, next_click);
                prio_clicks += 1;
                next_click += 25.0;
            }
        }
        prio_interactive_latencies.sort_by(|a, b| a.total_cmp(b));
        let prio_p95 = prio_interactive_latencies[(prio_interactive_latencies.len() * 95) / 100];

        let p95_improvement_pct = (fifo_p95 - prio_p95) / fifo_p95 * 100.0;
        let bulk_regression_pct = (prio_bulk_done_ms - fifo_bulk_done_ms) / fifo_bulk_done_ms * 100.0;

        assert!(
            p95_improvement_pct >= 25.0,
            "expected interactive P95 improvement >= 25%, got {p95_improvement_pct:.1}% (fifo={fifo_p95:.1}ms, prio={prio_p95:.1}ms)"
        );
        assert!(
            bulk_regression_pct <= 10.0,
            "expected bulk regression <= 10%, got {bulk_regression_pct:.2}% (fifo={fifo_bulk_done_ms:.1}ms, prio={prio_bulk_done_ms:.1}ms)"
        );
    }

    #[test]
    fn p0_control_preempts_bulk_and_preserves_per_stream_order() {
        let mut sched = RelayPriorityScheduler::new(16 * 1024, 4);
        let bulk = vec![1u8; 40 * 1024]; // splits into 3 slices (16+16+8 KiB)
        let n = sched.enqueue_data(10, PriorityTier::P3Bulk, &bulk).unwrap();
        assert_eq!(n, 3);

        let p0 = encode_mux_frame(10, MuxFrameType::Credit, &131072u32.to_be_bytes()).unwrap();
        sched.enqueue_wire(10, PriorityTier::P0Control, p0);

        let first = sched.next_frame().unwrap();
        assert_eq!(first.tier, PriorityTier::P0Control);
        let second = sched.next_frame().unwrap();
        assert_eq!(second.tier, PriorityTier::P3Bulk);
        assert_eq!(second.wire.len(), 9 + 16 * 1024);
    }

    #[test]
    fn p2_media_sojourn_aqm_drops_stale_deltas_and_preserves_keyframes() {
        let mut sched = RelayPriorityScheduler::default().with_max_media_sojourn_ms(120);
        // Enqueue stale delta at t=1000, stale keyframe at t=1010, fresh delta at t=1200
        sched.enqueue_media_data(7, &[0x11; 512], 1_000, false).unwrap();
        sched.enqueue_media_data(7, &[0x22; 512], 1_010, true).unwrap();
        sched.enqueue_media_data(7, &[0x33; 512], 1_200, false).unwrap();

        // Drain at t=1250: first frame (delta, age=250ms > 120ms) dropped; keyframe (age=240ms) preserved!
        let f1 = sched.next_frame_at(1_250).unwrap();
        assert_eq!(sched.stats().media_aqm_drops, 1);
        assert!(!f1.droppable);
        assert_eq!(f1.wire[9], 0x22);

        // Fresh delta (age=50ms <= 120ms) delivered cleanly
        let f2 = sched.next_frame_at(1_250).unwrap();
        assert_eq!(sched.stats().media_aqm_drops, 1);
        assert_eq!(f2.wire[9], 0x33);
    }
}
