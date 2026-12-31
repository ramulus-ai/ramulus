// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! One plaintext scheduler per live registration. No lock spans encryption or I/O.
//! A session's generation is local to this connection. Only the authenticated
//! peer key groups sessions into a common byte budget.

use crate::pacing::Pacer;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore};

use crate::scheduler::{PriorityTier, RelayPriorityScheduler, ScheduledFrame, DEFAULT_FAIRNESS_BURST_LIMIT};

const QUANTUM: usize = 32 * 1024;
const MAX_DEFICIT: usize = 4 * QUANTUM;
const BULK_BYTES: usize = 512 * 1024;
const READERS: usize = 8;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistrationStats {
    pub devices: usize,
    pub sessions: usize,
    pub active_streams: usize,
    pub queued_frames: usize,
    pub queued_bytes: usize,
    pub peak_queued_bytes: usize,
    pub bulk_in_flight: u64,
    pub delivered_bulk_bytes: u64,
    pub bulk_bytes_per_ms: u64,
    pub reserved_bulk_bytes: usize,
    pub active_readers: usize,
    pub dequeued_by_tier: [u64; 4],
    pub mux_bytes_by_tier: [u64; 4],
    pub fairness_grants: u64,
    pub cancelled_frames: u64,
    pub overflowed_sessions: u64,
    pub media_drops: u64,
}

struct Session<T> {
    generation: u64,
    target: Arc<T>,
    streams: HashSet<u32>,
    queue: RelayPriorityScheduler,
    failed: Arc<Notify>,
}

struct Device<T> {
    key: String,
    sessions: Vec<Session<T>>,
    cursor: [usize; 4],
    deficit: usize,
    in_visit: bool,
}

impl<T> Device<T> {
    fn discard_idle_credit(&mut self) {
        if !self
            .sessions
            .iter()
            .any(|s| s.queue.front_cost(PriorityTier::P3Bulk).is_some())
        {
            self.deficit = 0;
            self.in_visit = false;
        }
    }

    fn pop(
        &mut self,
        tier: PriorityTier,
        now: u64,
        stats: &mut RegistrationStats,
    ) -> Option<(u64, Arc<T>, ScheduledFrame)> {
        let bulk = tier == PriorityTier::P3Bulk;
        let cursor = &mut self.cursor[tier as usize];
        for _ in 0..self.sessions.len() {
            let index = *cursor % self.sessions.len();
            let s = &mut self.sessions[index];
            *cursor = index + 1;
            let Some(cost) = s.queue.front_cost(tier) else {
                continue;
            };
            if bulk {
                if !self.in_visit {
                    self.deficit = (self.deficit + QUANTUM).min(MAX_DEFICIT);
                    self.in_visit = true;
                }
                if cost > self.deficit {
                    // Resume this session on the next visit. Short records from
                    // siblings must not consume its accumulated deficit.
                    self.in_visit = false;
                    *cursor = index;
                    return None;
                }
                self.deficit -= cost;
                self.in_visit = self.deficit != 0;
            }
            let before = s.queue.pending_bytes();
            let drops = s.queue.stats().media_aqm_drops;
            let selected = s.queue.pop_tier(tier, now);
            stats.queued_bytes -= before - s.queue.pending_bytes();
            stats.media_drops += s.queue.stats().media_aqm_drops - drops;
            if let Some(frame) = selected {
                let owner = s.generation;
                let target = Arc::clone(&s.target);
                if bulk {
                    self.discard_idle_credit();
                }
                return Some((owner, target, frame));
            }
        }
        None
    }
}

struct State<T> {
    devices: Vec<Device<T>>,
    cursor: [usize; 4],
    burst: usize,
    pacing: Pacer,
    stats: RegistrationStats,
}

impl<T> State<T> {
    fn pop(&mut self, tier: PriorityTier, now: u64) -> Option<(Arc<T>, ScheduledFrame)> {
        let idx = tier as usize;
        let bulk = tier == PriorityTier::P3Bulk;
        // One partially used visit plus enough rounds for the largest legal record.
        let rounds = if bulk { 1 + MAX_DEFICIT / QUANTUM } else { 1 };
        for _ in 0..rounds {
            let mut underfunded = false;
            for _ in 0..self.devices.len() {
                let pos = self.cursor[idx] % self.devices.len();
                let d = &mut self.devices[pos];
                if let Some((owner, target, frame)) = d.pop(tier, now, &mut self.stats) {
                    self.pacing.admit(owner, &frame, Instant::now());
                    self.cursor[idx] = if bulk && d.in_visit { pos } else { pos + 1 };
                    self.stats.dequeued_by_tier[idx] += 1;
                    self.stats.mux_bytes_by_tier[idx] += frame.wire.len() as u64;
                    return Some((target, frame));
                }
                underfunded |= bulk && d.deficit > 0;
                self.cursor[idx] = pos + 1;
            }
            if !underfunded {
                break;
            }
        }
        None
    }

    fn next(&mut self, now: u64, allow_bulk: bool) -> Option<(Arc<T>, ScheduledFrame)> {
        use PriorityTier::*;
        if self.stats.queued_bytes == 0 {
            return None;
        }
        if let Some(item) = self.pop(P0Control, now) {
            return Some(item);
        }
        if allow_bulk && self.burst >= DEFAULT_FAIRNESS_BURST_LIMIT {
            if let Some(item) = self.pop(P3Bulk, now) {
                self.stats.fairness_grants += 1;
                self.burst = 0;
                return Some(item);
            }
        }
        for tier in [P1Interactive, P2Media] {
            if let Some(item) = self.pop(tier, now) {
                self.burst = (self.burst + 1).min(DEFAULT_FAIRNESS_BURST_LIMIT);
                return Some(item);
            }
        }
        if !allow_bulk {
            return None;
        }
        let item = self.pop(P3Bulk, now)?;
        self.burst = 0;
        Some(item)
    }
}

pub(crate) struct Registration<T> {
    state: Mutex<State<T>>,
    ready: Notify,
    readers: Arc<Semaphore>,
    bytes: Arc<Semaphore>,
}

impl<T> Registration<T> {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(State {
                devices: Vec::new(),
                cursor: [0; 4],
                burst: 0,
                pacing: Pacer::default(),
                stats: RegistrationStats::default(),
            }),
            ready: Notify::new(),
            readers: Arc::new(Semaphore::new(READERS)),
            bytes: Arc::new(Semaphore::new(BULK_BYTES)),
        })
    }

    pub fn attach(self: &Arc<Self>, key: String, generation: u64, target: Arc<T>) -> Attachment<T> {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let index = state.devices.iter().position(|d| d.key == key).unwrap_or_else(|| {
            state.devices.push(Device {
                key,
                sessions: Vec::new(),
                cursor: [0; 4],
                deficit: 0,
                in_visit: false,
            });
            state.devices.len() - 1
        });
        let failed = Arc::new(Notify::new());
        state.devices[index].sessions.push(Session {
            generation,
            target,
            streams: HashSet::new(),
            queue: RelayPriorityScheduler::default(),
            failed: Arc::clone(&failed),
        });
        Attachment {
            output: Arc::new(Output {
                registration: Arc::clone(self),
                generation,
                failed,
            }),
        }
    }

    pub fn reference(&self, ms: u64) {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .pacing
            .reference(ms);
    }

    pub async fn next(&self) -> (Arc<T>, ScheduledFrame) {
        loop {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            let wait = {
                let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
                let due = state.pacing.deadline(Instant::now());
                if let Some(item) = state.next(now, due.is_none()) {
                    return item;
                }
                due.filter(|_| state.stats.queued_bytes > 0)
            };
            // A single deadline gates bulk only. A concurrent enqueue, credit
            // or reset can always interrupt it without waking idle connections.
            if let Some(due) = wait {
                tokio::select! {
                    _=self.ready.notified()=>{},
                    _=tokio::time::sleep_until(due.into())=>{},
                }
            } else {
                self.ready.notified().await;
            }
        }
    }

    pub fn snapshot(&self) -> RegistrationStats {
        let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let mut result = state.stats.clone();
        result.devices = state.devices.len();
        result.bulk_in_flight = state.pacing.in_flight();
        result.delivered_bulk_bytes = state.pacing.delivered;
        result.bulk_bytes_per_ms = state.pacing.rate();
        for s in state.devices.iter().flat_map(|d| &d.sessions) {
            result.sessions += 1;
            result.active_streams += s.streams.len();
            result.queued_frames += s.queue.pending_frames();
        }
        result.reserved_bulk_bytes = BULK_BYTES - self.bytes.available_permits();
        result.active_readers = READERS - self.readers.available_permits();
        result
    }
}

// Only the Noise task keeps this guard. In-flight handlers may hold Output,
// but they cannot keep a detached generation alive or write to its replacement.
pub(crate) struct Attachment<T> {
    pub output: Arc<Output<T>>,
}

fn remove_position(cursors: &mut [usize; 4], index: usize) {
    for cursor in cursors {
        if *cursor > index {
            *cursor -= 1;
        }
    }
}

impl<T> Drop for Attachment<T> {
    fn drop(&mut self) {
        let mut state = self.output.registration.state.lock().unwrap_or_else(|p| p.into_inner());
        state.pacing.retire(self.output.generation, None);
        self.output.registration.ready.notify_one();
        let State {
            devices, stats, cursor, ..
        } = &mut *state;
        for i in 0..devices.len() {
            let device = &mut devices[i];
            if let Some(index) = device
                .sessions
                .iter()
                .position(|s| s.generation == self.output.generation)
            {
                let s = device.sessions.remove(index);
                stats.queued_bytes -= s.queue.pending_bytes();
                stats.cancelled_frames += s.queue.pending_frames() as u64;
                if device.sessions.is_empty() {
                    devices.remove(i);
                    remove_position(cursor, i);
                } else {
                    remove_position(&mut device.cursor, index);
                    device.discard_idle_credit();
                }
                break;
            }
        }
    }
}

pub(crate) struct Output<T> {
    registration: Arc<Registration<T>>,
    generation: u64,
    pub failed: Arc<Notify>,
}

impl<T> Output<T> {
    fn edit<R>(&self, operation: impl FnOnce(&mut Session<T>, &mut Pacer) -> R) -> Option<R> {
        let mut state = self.registration.state.lock().unwrap_or_else(|p| p.into_inner());
        let State {
            devices, stats, pacing, ..
        } = &mut *state;
        for device in devices {
            let Some(s) = device.sessions.iter_mut().find(|s| s.generation == self.generation) else {
                continue;
            };
            if s.queue.stats().overflowed {
                return None;
            }
            let before = s.queue.pending_bytes();
            let enqueued = s.queue.stats().enqueued_by_tier.iter().sum::<u64>();
            let frames = s.queue.pending_frames() as u64;
            let result = operation(s, pacing);
            let after = s.queue.pending_bytes();
            stats.queued_bytes = stats.queued_bytes - before + after;
            stats.peak_queued_bytes = stats.peak_queued_bytes.max(stats.queued_bytes);
            let added = s.queue.stats().enqueued_by_tier.iter().sum::<u64>() - enqueued;
            let removed = frames + added - s.queue.pending_frames() as u64;
            stats.cancelled_frames += removed;
            if s.queue.stats().overflowed {
                stats.overflowed_sessions += 1;
                s.failed.notify_one();
                device.discard_idle_credit();
                return None;
            }
            if removed > 0 {
                device.discard_idle_credit();
            }
            if added > 0 {
                self.registration.ready.notify_one();
            }
            return Some(result);
        }
        None
    }

    pub fn open_stream(&self, stream: u32, limit: usize) -> bool {
        self.edit(|s, _| s.streams.len() < limit && !s.queue.has_stream(stream) && s.streams.insert(stream))
            .unwrap_or(false)
    }

    pub fn finish_stream(&self, stream: u32) {
        self.edit(|s, _| s.streams.remove(&stream));
    }

    pub fn credit(&self, stream: u32, bytes: usize) {
        self.registration
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .pacing
            .credit(self.generation, stream, bytes, Instant::now());
        self.registration.ready.notify_one();
    }

    pub fn reset(&self, stream: u32, wire: Option<bytes::Bytes>) {
        self.edit(|s, pacing| {
            pacing.retire(self.generation, Some(stream));
            self.registration.ready.notify_one();
            s.streams.remove(&stream);
            s.queue.cancel_stream(stream);
            if let Some(wire) = wire {
                s.queue.enqueue_wire(stream, PriorityTier::P0Control, wire);
            }
        });
    }

    pub fn enqueue(&self, operation: impl FnOnce(&mut RelayPriorityScheduler)) -> bool {
        self.edit(|s, _| operation(&mut s.queue)).is_some()
    }

    pub async fn reserve_bulk(
        &self,
        slot: &Arc<Semaphore>,
        size: usize,
    ) -> (OwnedSemaphorePermit, crate::scheduler::BulkPermits) {
        // One pending slice per stream keeps the whole read budget from
        // being filled by a single producer before another device can run.
        let space = Arc::clone(slot).acquire_owned().await.expect("live stream");
        let bytes = Arc::clone(&self.registration.bytes)
            .acquire_many_owned(size as u32)
            .await
            .expect("live budget");
        let reader = Arc::clone(&self.registration.readers)
            .acquire_owned()
            .await
            .expect("live readers");
        (reader, (space, bytes))
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::mux::{encode_mux_frame, MuxFrameType};
    use bytes::Bytes;
    use PriorityTier::*;

    fn enqueue(out: &Output<usize>, stream: u32, tier: PriorityTier, size: usize) {
        assert!(out.enqueue(|q| q.enqueue_wire(stream, tier, Bytes::from(vec![0; size]))));
    }

    #[test]
    fn byte_fairness_counts_one_key_once_and_rotates_its_sessions() {
        for count in [1, 3, 8, 32] {
            let writer = Registration::new();
            let keys = if count == 1 { 1 } else { count - 1 };
            let sessions: Vec<_> = (0..count)
                .map(|id| writer.attach(format!("device-{}", id % keys), id as u64, Arc::new(id)))
                .collect();
            let sizes = [4 * 1024, 24 * 1024, 58 * 1024, 16 * 1024];
            for (id, attached) in sessions.iter().enumerate() {
                for _ in 0..3 {
                    enqueue(&attached.output, 1, P3Bulk, sizes[id % sizes.len()]);
                }
            }
            let mut served = vec![0usize; keys];
            let mut visits = vec![0usize; count];
            for _ in 0..(count * 512) {
                let (target, frame) = writer.state.lock().unwrap().next(1, true).unwrap();
                let id = *target;
                visits[id] += 1;
                served[id % keys] += frame.wire.len();
                // Replenish with the same record to keep each flow eligible.
                assert!(sessions[id].output.enqueue(|q| q.enqueue_wire(1, P3Bulk, frame.wire)));
            }
            assert!(visits.iter().all(|&v| v > 0));
            if count > 1 {
                assert!(visits[0].abs_diff(visits[keys]) <= 1);
            }
            let sum: usize = served.iter().sum();
            let jain = (sum as f64).powi(2) / (keys as f64 * served.iter().map(|&n| (n as f64).powi(2)).sum::<f64>());
            assert!(jain >= 0.99, "Jain {jain}, served {served:?}");
            assert_eq!(writer.snapshot().devices, keys);
            drop(sessions);
            let stats = writer.snapshot();
            assert_eq!(
                (stats.sessions, stats.devices, stats.queued_frames, stats.queued_bytes),
                (0, 0, 0, 0)
            );
        }
    }

    #[test]
    fn exact_quantum_starts_a_new_visit_without_another_producer_wake() {
        let writer = Registration::new();
        let a = writer.attach("a".into(), 1, Arc::new(1));
        for size in [QUANTUM, QUANTUM, QUANTUM + 100, QUANTUM - 100] {
            enqueue(&a.output, 1, P3Bulk, size);
        }
        let mut state = writer.state.lock().unwrap();
        for _ in 0..4 {
            assert!(state.next(0, true).is_some());
        }
        assert!(state.next(0, true).is_none());
    }

    #[test]
    fn other_sessions_control_preempts_bulk_but_interactive_bursts_end() {
        let writer = Registration::new();
        let a = writer.attach("a".into(), 1, Arc::new(1));
        let b = writer.attach("b".into(), 2, Arc::new(2));
        let take = || writer.state.lock().unwrap().next(1, true).unwrap().1;
        for _ in 0..20 {
            enqueue(&b.output, 2, P1Interactive, 32);
        }
        for kind in [MuxFrameType::Head, MuxFrameType::Data, MuxFrameType::End] {
            let wire = encode_mux_frame(1, kind, &[]).unwrap();
            assert!(a.output.enqueue(|q| q.enqueue_wire(1, P3Bulk, wire)));
        }
        for _ in 0..8 {
            assert_eq!(take().tier, P1Interactive);
        }
        enqueue(&b.output, 0, P0Control, 24);
        assert_eq!(take().tier, P0Control);
        assert_eq!(take().wire[4], MuxFrameType::Head as u8);
        for _ in 0..8 {
            assert_eq!(take().tier, P1Interactive);
        }
        assert_eq!(take().wire[4], MuxFrameType::Data as u8);
        assert_eq!(writer.snapshot().fairness_grants, 2);
        for _ in 0..4 {
            assert_eq!(take().tier, P1Interactive);
        }
        assert_eq!(take().wire[4], MuxFrameType::End as u8);
        let state = writer.state.lock().unwrap();
        assert_eq!(state.devices[0].deficit, 0);
        assert!(!state.devices[0].in_visit);
    }

    #[tokio::test]
    async fn cancelled_bulk_releases_readers_and_cannot_reappear_on_a_new_lease() {
        let writer = Registration::new();
        let first = writer.attach("peer".into(), 1, Arc::new(1));
        let old = Arc::clone(&first.output);
        let mut readers = Vec::new();
        for stream in 0..READERS as u32 {
            assert!(old.open_stream(stream, READERS));
            let (reader, permit) = old
                .reserve_bulk(&Arc::new(Semaphore::new(1)), BULK_BYTES / READERS)
                .await;
            readers.push(reader);
            assert!(old.enqueue(|q| q.enqueue_bulk(stream, Bytes::from_static(&[0; 20]), permit)));
        }
        assert!(!old.open_stream(99, READERS));
        assert_eq!(writer.snapshot().reserved_bulk_bytes, BULK_BYTES);
        assert_eq!(writer.snapshot().active_readers, READERS);
        assert!(tokio::time::timeout(
            Duration::from_millis(5),
            old.reserve_bulk(&Arc::new(Semaphore::new(1)), 1)
        )
        .await
        .is_err());
        old.reset(0, None);
        drop(readers.pop());
        let additional = tokio::time::timeout(
            Duration::from_secs(1),
            old.reserve_bulk(&Arc::new(Semaphore::new(1)), 1),
        )
        .await
        .unwrap();
        drop(additional);
        drop(readers);
        assert_eq!(writer.snapshot().active_streams, READERS - 1);
        drop(first);
        let next = writer.attach("peer".into(), 2, Arc::new(2));
        assert!(!old.enqueue(|_| panic!("detached producer")));
        assert!(next.output.open_stream(0, READERS));
        enqueue(&next.output, 0, P1Interactive, 16);
        next.output.finish_stream(0);
        assert!(!next.output.open_stream(0, READERS), "pending frame");
        assert_eq!(*writer.next().await.0, 2);
        let stats = writer.snapshot();
        assert_eq!(
            (
                stats.queued_frames,
                stats.queued_bytes,
                stats.active_readers,
                stats.reserved_bulk_bytes,
                stats.active_streams
            ),
            (0, 0, 0, 0, 0)
        );
        assert_eq!(stats.cancelled_frames, READERS as u64);
        assert!(tokio::time::timeout(Duration::from_millis(5), writer.next())
            .await
            .is_err());
    }

    #[tokio::test]
    async fn replacing_a_queue_with_a_smaller_reset_releases_every_frame() {
        let writer = Registration::new();
        let a = writer.attach("peer".into(), 1, Arc::new(1));
        assert!(a.output.open_stream(1, 1));
        for _ in 0..3 {
            enqueue(&a.output, 1, P3Bulk, 100);
        }
        a.output.reset(1, Some(Bytes::from_static(&[0; 10])));
        let stats = writer.snapshot();
        assert_eq!(
            (stats.queued_bytes, stats.cancelled_frames, stats.active_streams),
            (10, 3, 0)
        );
        assert_eq!(writer.next().await.1.tier, P0Control);
        assert!(a.output.open_stream(1, 1));
    }

    #[tokio::test]
    async fn overflow_and_stale_media_are_local_to_one_generation() {
        let writer = Registration::new();
        let first = writer.attach("same".into(), 1, Arc::new(1));
        let second = writer.attach("same".into(), 2, Arc::new(2));
        assert!(!first.output.enqueue(|q| {
            for _ in 0..4097 {
                q.enqueue_wire(1, P0Control, Bytes::from_static(&[0; 10]));
            }
        }));
        tokio::time::timeout(Duration::from_secs(1), first.output.failed.notified())
            .await
            .unwrap();
        assert!(second
            .output
            .enqueue(|q| q.enqueue_media_data(2, &[1; 100], 1, false).map(|_| ()).unwrap()));
        enqueue(&second.output, 2, P3Bulk, 100);
        assert_eq!(*writer.next().await.0, 2);
        drop(first);
        let stats = writer.snapshot();
        assert_eq!(
            (
                stats.overflowed_sessions,
                stats.media_drops,
                stats.queued_bytes,
                stats.devices,
                stats.sessions
            ),
            (1, 1, 0, 1, 1)
        );
        assert!(!serde_json::to_string(&stats).unwrap().contains("same"));
    }
}
