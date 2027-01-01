// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! A registration's sole bulk deadline. Only consumed, ordinary Mux credits
//! train it. Marks carry local time and byte positions, never request data.

use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

use crate::mux::{MuxFrameType, CREDIT_THRESHOLD_BYTES, MUX_HEADER_BYTES};
use crate::scheduler::{PriorityTier, ScheduledFrame};

const MAX_RATE: f64 = 65_536.0; // bytes per millisecond
const SAMPLE_TTL: Duration = Duration::from_millis(1200);
const MARK: u64 = CREDIT_THRESHOLD_BYTES as u64;
type Stream = (u64, u32);

struct Sent {
    position: u64,
    aggregate: u64,
    at: Instant,
    bytes: usize,
}

#[derive(Default)]
struct Flight {
    sent: u64,
    returned: u64,
    marks: VecDeque<Sent>,
}

#[derive(Default)]
pub(super) struct Pacer {
    flows: HashMap<Stream, Flight>,
    opened: Option<Instant>,
    last: Option<Instant>,
    due: Option<Instant>,
    rtt_ms: Option<u64>,
    opening_bytes: usize,
    sent: u64,
    interval: Option<Instant>,
    consumed: usize,
    best_lag: Option<f64>,
    rate: f64,
    pub(super) delivered: u64,
}

fn elapsed(now: Instant, start: Instant) -> f64 {
    now.saturating_duration_since(start).as_secs_f64() * 1000.0
}

impl Pacer {
    pub fn reference(&mut self, rtt_ms: u64) {
        self.rtt_ms = Some(self.rtt_ms.map_or(rtt_ms, |prior| prior.min(rtt_ms)));
    }

    pub fn in_flight(&self) -> u64 {
        self.flows.values().map(|flow| flow.sent - flow.returned).sum()
    }

    pub fn rate(&self) -> u64 {
        self.rate.round() as u64
    }

    pub fn deadline(&mut self, now: Instant) -> Option<Instant> {
        if self
            .last
            .is_some_and(|at| now.saturating_duration_since(at) >= SAMPLE_TTL)
        {
            self.reset_sample();
        }
        self.due
            .filter(|&due| due > now)
            .map(|due| self.last.map_or(due, |last| due.min(last + SAMPLE_TTL)))
    }

    fn reset_sample(&mut self) {
        self.opened = None;
        self.opening_bytes = 0;
        self.last = None;
        self.due = None;
        self.rate = 0.0;
        self.interval = None;
        self.consumed = 0;
        self.best_lag = None;
    }

    pub fn retire(&mut self, generation: u64, stream: Option<u32>) {
        if let Some(id) = stream {
            self.flows.remove(&(generation, id));
        } else {
            self.flows.retain(|&(owner, _), _| owner != generation);
        }
        if self.flows.is_empty() {
            self.reset_sample();
        }
    }

    pub fn admit(&mut self, generation: u64, frame: &ScheduledFrame, now: Instant) {
        let kind = frame
            .wire
            .get(4)
            .copied()
            .and_then(|kind| MuxFrameType::from_u8(kind).ok());
        if matches!(kind, Some(MuxFrameType::Reset | MuxFrameType::End)) {
            self.retire(generation, Some(frame.stream_id));
            return;
        }
        if frame.tier != PriorityTier::P3Bulk || kind != Some(MuxFrameType::Data) {
            return;
        }
        let bytes = frame.wire.len().saturating_sub(MUX_HEADER_BYTES);
        let flow = self.flows.entry((generation, frame.stream_id)).or_default();
        if self.opened.is_none() {
            self.opened = Some(now);
            self.sent = 0;
        }
        flow.sent += bytes as u64;
        self.sent += bytes as u64;
        if flow.sent - flow.marks.back().map_or(flow.returned, |mark| mark.position) >= MARK {
            flow.marks.push_back(Sent {
                position: flow.sent,
                aggregate: self.sent,
                at: now,
                bytes,
            });
        }
        if self.rate > 0.0 {
            let burst = 25.0_f64.min(131072.0 / self.rate);
            let base = self
                .due
                .unwrap_or(now)
                .max(now - Duration::from_secs_f64(burst / 1000.0));
            self.due = Some(base + Duration::from_secs_f64(bytes as f64 / self.rate / 1000.0));
        } else {
            self.opening_bytes += bytes;
            if self.opening_bytes < CREDIT_THRESHOLD_BYTES + crate::scheduler::DEFAULT_BULK_CHUNK_BYTES {
                return;
            }
            // The first grant may be spread over several streams. Renew a
            // bounded flight even when the original consumer stops reading.
            self.due = Some(now + Duration::from_millis((self.rtt_ms.unwrap_or(80) + 40).clamp(110, 260)));
            self.opening_bytes = 0;
        }
    }

    pub fn credit(&mut self, generation: u64, stream: u32, bytes: usize, now: Instant) {
        let Some(flow) = self.flows.get_mut(&(generation, stream)) else {
            return;
        };
        if bytes == 0 || bytes as u64 > flow.sent - flow.returned {
            return;
        }
        self.delivered += bytes as u64;
        flow.returned += bytes as u64;
        let mut mark = None;
        while flow.marks.front().is_some_and(|m| m.position <= flow.returned) {
            mark = flow.marks.pop_front();
        }
        let Some(mark) = mark else { return };
        let Some(opened) = self.opened else { return };
        if mark.at < opened {
            return;
        }
        // Match the exact frame that completed the ordinary credit. Using
        // a previous record includes other streams’ turns in the measured RTT.
        if mark.position != flow.returned {
            return;
        }
        self.last = Some(now);
        let baseline = self.rtt_ms.unwrap_or(80).clamp(1, 260) as f64;
        let Some(since) = self.interval else {
            let serialization = (elapsed(now, opened) - baseline * 0.92).max(4.0);
            self.rate = (mark.aggregate as f64 / serialization).clamp(1.0, MAX_RATE);
            self.interval = Some(now);
            self.due = Some(now);
            return;
        };
        let lag = elapsed(now, mark.at) - baseline - mark.bytes as f64 / self.rate;
        self.best_lag = Some(self.best_lag.map_or(lag, |prev| prev.min(lag)));
        self.consumed += bytes;
        let span = elapsed(now, since);
        if span < (2.0 * baseline).max(200.0) {
            return;
        }
        let observed = self.consumed as f64 / span;
        let queue = self.best_lag.take().unwrap_or_default();
        self.consumed = 0;
        self.interval = Some(now);
        // A single stalled consumer cannot lower the whole registration's
        // rate while another eligible stream still sees a clean round trip.
        let next = if queue > 40.0 {
            (self.rate * 0.95).min((observed * 0.96).max(self.rate * 0.85))
        } else if queue < 12.0 {
            self.rate * 1.04
        } else {
            self.rate
        };
        self.rate = next.clamp(1.0, MAX_RATE);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mux::encode_mux_frame;

    fn data(len: usize) -> ScheduledFrame {
        ScheduledFrame {
            stream_id: 1,
            tier: PriorityTier::P3Bulk,
            wire: encode_mux_frame(1, MuxFrameType::Data, &vec![0; len]).unwrap(),
            enqueued_order: 0,
            enqueued_ms: 0,
            droppable: false,
        }
    }

    #[test]
    fn fresh_grants_mark_the_record_that_completed_the_batch() {
        let mut p = Pacer::default();
        p.reference(80);
        let start = Instant::now();
        let small = data(24 * 1024);
        // Six unequal records cross 128 KiB on the last one. The
        // preceding 32 KiB boundary cannot stand in for the actual mark.
        let first = data(16 * 1024);
        p.admit(7, &first, start);
        for _ in 0..5 {
            p.admit(7, &small, start);
        }
        let batch = 136 * 1024;
        let feedback = start + Duration::from_millis(210);
        p.credit(8, 1, batch, feedback);
        p.credit(7, 1, batch + 1, feedback);
        assert_eq!(p.delivered, 0);
        p.credit(7, 1, batch, feedback);
        assert_eq!(p.delivered, batch as u64);
        assert!((1000..=1030).contains(&p.rate()));
        p.admit(7, &small, feedback);
        assert!(p.deadline(feedback).is_some());
        assert_eq!(p.in_flight(), 24 * 1024);
        assert!(p.deadline(feedback + SAMPLE_TTL).is_none());
        assert_eq!(p.rate(), 0);
        assert_eq!(p.in_flight(), 24 * 1024);
        p.retire(7, None);
        assert_eq!(p.in_flight(), 0);
    }

    #[test]
    fn a_cold_flight_renews_when_no_consumer_can_return_a_grant() {
        let mut p = Pacer::default();
        let start = Instant::now();
        let frame = data(32 * 1024);
        for g in 1..=5 {
            p.admit(g, &frame, start);
        }
        let next = p.deadline(start).unwrap();
        assert!(next > start && next - start <= Duration::from_millis(260));
        assert!(p.deadline(next).is_none());
        p.retire(1, Some(1));
        assert_eq!(p.in_flight(), 4 * 32 * 1024);
        for g in 2..=5 {
            p.retire(g, None);
        }
        assert_eq!(p.in_flight(), 0);
        assert!(p.deadline(start).is_none());
    }
}
