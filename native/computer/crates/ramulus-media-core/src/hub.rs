// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Zero-copy per-subscriber fan-out hub (`SubscriberHub`).
//!
//! Features:
//! - Independent bounded video, audio, and detail queues per subscriber.
//! - Independent keyframe recovery: a congested viewer drops deltas and resumes at the next IDR
//!   without interrupting fast viewers.
//! - Relay Lite 0.5 FPS independent-frame gating (2000ms min interval, skips deltas/ROI/audio).
//! - Instant revocation by subscriber ID, device grant ID, or entire session.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::{mpsc, Notify};

use crate::capabilities::SubscriberCapabilities;
use crate::frame::{MediaFrame, RenditionId};

pub type SubscriberId = u64;

type PictureAdmission = Arc<dyn Fn(&MediaFrame, bool) -> bool + Send + Sync>;

tokio::task_local! {
    // The same subscription factory serves direct, browser and relay clients.
    // Install the direct writer's limit before making its slot visible to capture.
    static PICTURE_ADMISSION: PictureAdmission;
}

const DEFAULT_VIDEO_QUEUE: usize = 16;
const HIGH_REFRESH_VIDEO_QUEUE: usize = 24;
const AUDIO_QUEUE: usize = 16;
const DETAIL_QUEUE: usize = 4;
const RELAY_LITE_INTERVAL_US: u64 = 2_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RecoveryState {
    Continuous,
    WaitingForCapacity,
    KeyframeRequested,
}

struct Slot {
    id: SubscriberId,
    device_grant_id: Option<String>,
    caps: SubscriberCapabilities,
    rendition: RenditionId,
    video_tx: mpsc::Sender<MediaFrame>,
    audio_tx: mpsc::Sender<MediaFrame>,
    detail_tx: mpsc::Sender<MediaFrame>,
    admission: Option<PictureAdmission>,
    recovery: RecoveryState,
    last_lite_ts_us: Option<u64>,
    dropped_frames: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct HubDispatchReport {
    pub delivered: usize,
    pub dropped: usize,
    pub request_keyframe_primary: bool,
    pub request_keyframe_observer: bool,
}

pub struct MediaSubscription {
    pub id: SubscriberId,
    hub: Arc<SubscriberHub>,
    pub video_rx: mpsc::Receiver<MediaFrame>,
    pub audio_rx: mpsc::Receiver<MediaFrame>,
    pub detail_rx: mpsc::Receiver<MediaFrame>,
}

impl MediaSubscription {
    /// Bind a synchronous, constant-time check to this subscription only.
    /// It runs under the hub lock, after reserving a channel slot. A missing
    /// slot is reported so a flow-controlled writer can recover a lost IDR.
    pub async fn with_picture_admission(
        admit: impl Fn(&MediaFrame, bool) -> bool + Send + Sync + 'static,
        subscribe: impl std::future::Future<Output = anyhow::Result<Self>>,
    ) -> anyhow::Result<Self> {
        let policy: PictureAdmission = Arc::new(admit);
        let sub = PICTURE_ADMISSION.scope(Arc::clone(&policy), subscribe).await?;
        // Never publish an existing or detached, unmetered subscription.
        let bound = sub
            .hub
            .slots
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&sub.id)
            .and_then(|slot| slot.admission.as_ref())
            .is_some_and(|entry| Arc::ptr_eq(entry, &policy));
        anyhow::ensure!(bound, "picture admission not bound to subscription");
        Ok(sub)
    }

    pub async fn recv(&mut self) -> Option<MediaFrame> {
        tokio::select! {
            biased;
            v = self.video_rx.recv() => v,
            a = self.audio_rx.recv() => match a {
                Some(f) => Some(f),
                None => self.video_rx.recv().await,
            },
            d = self.detail_rx.recv() => match d {
                Some(f) => Some(f),
                None => self.video_rx.recv().await,
            },
        }
    }
}

impl Drop for MediaSubscription {
    fn drop(&mut self) {
        self.video_rx.close();
        self.audio_rx.close();
        self.detail_rx.close();
        self.hub.remove_subscriber(self.id);
    }
}

pub struct SubscriberHub {
    next_id: AtomicU64,
    slots: Mutex<HashMap<SubscriberId, Slot>>,
    idle_wake: Option<Arc<Notify>>,
}

impl Default for SubscriberHub {
    fn default() -> Self {
        Self::new()
    }
}

impl SubscriberHub {
    pub fn new() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            slots: Mutex::new(HashMap::new()),
            idle_wake: None,
        }
    }

    /// The stream may be parked inside an interruptible native start.
    pub fn with_idle_wake(wake: Arc<Notify>) -> Self {
        Self {
            idle_wake: Some(wake),
            ..Self::new()
        }
    }

    pub fn subscribe(
        self: &Arc<Self>,
        caps: SubscriberCapabilities,
        device_grant_id: Option<String>,
        rendition: RenditionId,
    ) -> MediaSubscription {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let video_cap = if caps.effective_fps_cap() > 60 {
            HIGH_REFRESH_VIDEO_QUEUE
        } else {
            DEFAULT_VIDEO_QUEUE
        };
        let (video_tx, video_rx) = mpsc::channel(video_cap);
        let (audio_tx, audio_rx) = mpsc::channel(AUDIO_QUEUE);
        let (detail_tx, detail_rx) = mpsc::channel(DETAIL_QUEUE);

        let mut guard = self.slots.lock().unwrap_or_else(|p| p.into_inner());
        guard.insert(
            id,
            Slot {
                id,
                device_grant_id,
                caps,
                rendition,
                video_tx,
                audio_tx,
                detail_tx,
                admission: PICTURE_ADMISSION.try_with(Arc::clone).ok(),
                recovery: RecoveryState::KeyframeRequested,
                last_lite_ts_us: None,
                dropped_frames: 0,
            },
        );
        drop(guard);

        MediaSubscription {
            id,
            hub: Arc::clone(self),
            video_rx,
            audio_rx,
            detail_rx,
        }
    }

    pub fn set_rendition(&self, id: SubscriberId, rendition: RenditionId) {
        let mut guard = self.slots.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(slot) = guard.get_mut(&id) {
            if slot.rendition != rendition {
                slot.rendition = rendition;
                slot.recovery = RecoveryState::KeyframeRequested;
            }
        }
    }

    pub fn subscriber_count(&self) -> usize {
        self.slots.lock().unwrap_or_else(|p| p.into_inner()).len()
    }

    pub fn capabilities_map(&self) -> HashMap<String, SubscriberCapabilities> {
        let slots = self.slots.lock().unwrap_or_else(|p| p.into_inner());
        slots
            .iter()
            .map(|(id, slot)| (id.to_string(), slot.caps.clone()))
            .collect()
    }

    pub fn capabilities_snapshot(&self) -> HashMap<String, SubscriberCapabilities> {
        let guard = self.slots.lock().unwrap_or_else(|p| p.into_inner());
        guard.values().map(|s| (s.id.to_string(), s.caps.clone())).collect()
    }

    pub fn remove_subscriber(&self, id: SubscriberId) -> bool {
        let mut guard = self.slots.lock().unwrap_or_else(|p| p.into_inner());
        let removed = guard.remove(&id).is_some();
        // Dispatch may already have pruned a just-closed receiver.
        if guard.is_empty() {
            if let Some(wake) = &self.idle_wake {
                wake.notify_one();
            }
        }
        removed
    }

    /// Instantly drop all subscriptions bound to a revoked `device_grant_id`.
    pub fn revoke_device(&self, device_grant_id: &str) -> usize {
        let mut guard = self.slots.lock().unwrap_or_else(|p| p.into_inner());
        let before = guard.len();
        guard.retain(|_, s| s.device_grant_id.as_deref() != Some(device_grant_id));
        before - guard.len()
    }

    /// Instantly drop all subscriptions in this session.
    pub fn revoke_all(&self) -> usize {
        let mut guard = self.slots.lock().unwrap_or_else(|p| p.into_inner());
        let count = guard.len();
        guard.clear();
        count
    }

    /// Fan out a zero-copy `MediaFrame` to all matching subscribers.
    pub fn dispatch(&self, frame: &MediaFrame) -> HubDispatchReport {
        let mut report = HubDispatchReport::default();
        let mut guard = self.slots.lock().unwrap_or_else(|p| p.into_inner());
        guard.retain(|_, s| !s.video_tx.is_closed());

        if frame.meta.codec.is_audio() {
            for slot in guard.values_mut() {
                if slot.caps.is_relay_lite() {
                    continue;
                }
                let wants = match frame.meta.codec {
                    crate::frame::EncodedCodec::AudioOpus => slot.caps.wants_audio_opus,
                    crate::frame::EncodedCodec::AudioPcm16 => slot.caps.wants_audio_pcm,
                    _ => false,
                };
                if !wants {
                    continue;
                }
                if slot.audio_tx.try_send(frame.clone()).is_ok() {
                    report.delivered += 1;
                } else {
                    slot.dropped_frames += 1;
                    report.dropped += 1;
                }
            }
            return report;
        }

        let is_video = frame.meta.codec.is_video();
        let is_keyframe = is_video && frame.meta.is_keyframe();
        let is_roi = frame.meta.is_roi_refresh();
        let is_lossless = frame.meta.is_lossless_refresh();

        for slot in guard.values_mut() {
            // Relay Lite receives only self-contained frames from Primary/PreviewLite at <= 0.5 FPS.
            if slot.caps.is_relay_lite() {
                if is_roi || (is_video && !is_keyframe) {
                    continue;
                }
                if frame.meta.rendition_id == RenditionId::Observer {
                    continue;
                }
                if let Some(prev) = slot.last_lite_ts_us {
                    if frame.meta.capture_ts_us.saturating_sub(prev) < RELAY_LITE_INTERVAL_US {
                        continue;
                    }
                }
                if slot.video_tx.try_send(frame.clone()).is_ok() {
                    slot.last_lite_ts_us = Some(frame.meta.capture_ts_us);
                    report.delivered += 1;
                } else {
                    slot.dropped_frames += 1;
                    report.dropped += 1;
                }
                continue;
            }

            // Still lossless / ROI detail frames route to detail_tx and yield whenever video is queued.
            if !is_video && (is_lossless || is_roi) {
                if (is_roi && !slot.caps.wants_roi) || (!is_roi && !slot.caps.wants_lossless) {
                    continue;
                }
                // Yield optional lossless refresh when video queue already has backlog.
                if slot.video_tx.capacity() < slot.video_tx.max_capacity() {
                    continue;
                }
                if send_picture(slot, &slot.detail_tx, frame) {
                    report.delivered += 1;
                } else {
                    slot.dropped_frames += 1;
                    report.dropped += 1;
                }
                continue;
            }

            // Video / Browser frames match subscriber's assigned rendition.
            if slot.rendition != frame.meta.rendition_id {
                continue;
            }

            if is_video && !is_keyframe && slot.recovery != RecoveryState::Continuous {
                if slot.recovery == RecoveryState::WaitingForCapacity && slot.video_tx.capacity() > 0 {
                    slot.recovery = RecoveryState::KeyframeRequested;
                    match slot.rendition {
                        RenditionId::Primary | RenditionId::PreviewLite => report.request_keyframe_primary = true,
                        RenditionId::Observer => report.request_keyframe_observer = true,
                    }
                }
                slot.dropped_frames += 1;
                report.dropped += 1;
                continue;
            }

            if send_picture(slot, &slot.video_tx, frame) {
                if is_keyframe {
                    slot.recovery = RecoveryState::Continuous;
                }
                report.delivered += 1;
            } else if !slot.video_tx.is_closed() {
                // A metered writer waits for actual byte credit before
                // requesting recovery. Queue space alone is insufficient.
                if is_video && slot.admission.is_none() {
                    slot.recovery = RecoveryState::WaitingForCapacity;
                }
                slot.dropped_frames += 1;
                report.dropped += 1;
            }
        }

        report
    }
}

fn send_picture(slot: &Slot, tx: &mpsc::Sender<MediaFrame>, frame: &MediaFrame) -> bool {
    let Some(admit) = &slot.admission else {
        return tx.try_send(frame.clone()).is_ok();
    };
    let permit = tx.try_reserve();
    if !admit(frame, permit.is_ok()) {
        return false;
    }
    let Ok(permit) = permit else { return false };
    permit.send(frame.clone());
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capabilities::TransportKind;
    use crate::frame::{
        EncodedCodec, MediaFrameMeta, COMPUTER_FRAME_FLAG_KEYFRAME, COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH,
    };
    use bytes::Bytes;

    fn video_frame(seq: u32, keyframe: bool, rendition: RenditionId, ts_us: u64) -> MediaFrame {
        let mut meta = MediaFrameMeta::new_v2(
            EncodedCodec::H264AnnexB,
            if keyframe { COMPUTER_FRAME_FLAG_KEYFRAME } else { 0 },
            seq,
            1,
            1920,
            1080,
            4,
            ts_us,
        );
        meta.rendition_id = rendition;
        MediaFrame::new(meta, Bytes::from_static(&[1, 2, 3, 4])).unwrap()
    }

    #[test]
    fn revoke_device_disconnects_only_revoked_device() {
        let hub = Arc::new(SubscriberHub::new());
        let mut sub_a = hub.subscribe(
            SubscriberCapabilities::default(),
            Some("dev-a".into()),
            RenditionId::Primary,
        );
        let mut sub_b = hub.subscribe(
            SubscriberCapabilities::default(),
            Some("dev-b".into()),
            RenditionId::Primary,
        );
        assert_eq!(hub.subscriber_count(), 2);

        let revoked = hub.revoke_device("dev-a");
        assert_eq!(revoked, 1);
        assert_eq!(hub.subscriber_count(), 1);
        assert!(sub_a.video_rx.try_recv().is_err());

        let rep = hub.dispatch(&video_frame(1, true, RenditionId::Primary, 1_000));
        assert_eq!(rep.delivered, 1);
        assert!(sub_b.video_rx.try_recv().is_ok());
    }

    #[tokio::test]
    async fn picture_admission_applies_to_the_first_dispatch_and_only_the_owning_subscription() {
        let hub = Arc::new(SubscriberHub::new());
        let subscribe = || hub.subscribe(SubscriberCapabilities::default(), None, RenditionId::Primary);
        let mut existing = subscribe();
        let key = video_frame(1, true, RenditionId::Primary, 0);
        let mut limited = MediaSubscription::with_picture_admission(|_, _| false, async {
            let sub = subscribe();
            tokio::task::yield_now().await;
            let report = hub.dispatch(&key);
            assert_eq!((report.delivered, report.dropped), (1, 1));
            Ok(sub)
        })
        .await
        .unwrap();
        assert_eq!(existing.video_rx.try_recv().unwrap(), key);
        assert!(limited.video_rx.try_recv().is_err());
        let mut later = subscribe();
        assert_eq!(hub.dispatch(&key).delivered, 2);
        assert_eq!(later.video_rx.try_recv().unwrap(), key);
        // A factory that returns an already-live slot cannot bypass admission.
        let result = MediaSubscription::with_picture_admission(|_, _| true, async { Ok(later) }).await;
        assert!(result.is_err());
        assert_eq!(hub.subscriber_count(), 2);
    }

    #[test]
    fn relay_lite_caps_at_half_fps_and_skips_deltas_and_audio() {
        let hub = Arc::new(SubscriberHub::new());
        let mut lite = hub.subscribe(
            SubscriberCapabilities {
                transport: TransportKind::RelayLite,
                wants_audio_opus: true,
                ..Default::default()
            },
            None,
            RenditionId::PreviewLite,
        );
        // Keyframe at t=0 -> delivered
        assert_eq!(
            hub.dispatch(&video_frame(1, true, RenditionId::Primary, 0)).delivered,
            1
        );
        // Delta at t=100ms -> skipped
        assert_eq!(
            hub.dispatch(&video_frame(2, false, RenditionId::Primary, 100_000))
                .delivered,
            0
        );
        // Keyframe at t=1.5s -> rate-limited (< 2s)
        assert_eq!(
            hub.dispatch(&video_frame(3, true, RenditionId::Primary, 1_500_000))
                .delivered,
            0
        );
        // Keyframe at t=2.1s -> delivered
        assert_eq!(
            hub.dispatch(&video_frame(4, true, RenditionId::Primary, 2_100_000))
                .delivered,
            1
        );
        // Opus audio -> muted on Lite
        let audio = MediaFrame::new(
            MediaFrameMeta::new_v2(EncodedCodec::AudioOpus, 0, 1, 1, 0, 0, 3, 2_200_000),
            Bytes::from_static(&[9, 9, 9]),
        )
        .unwrap();
        assert_eq!(hub.dispatch(&audio).delivered, 0);
        assert!(lite.video_rx.try_recv().is_ok());
        assert!(lite.video_rx.try_recv().is_ok());
        assert!(lite.video_rx.try_recv().is_err());
    }

    #[test]
    fn lossless_frame_routes_only_to_subscribers_wanting_lossless() {
        let hub = Arc::new(SubscriberHub::new());
        let mut wants = hub.subscribe(
            SubscriberCapabilities {
                wants_lossless: true,
                ..Default::default()
            },
            None,
            RenditionId::Primary,
        );
        let mut skips = hub.subscribe(
            SubscriberCapabilities {
                wants_lossless: false,
                ..Default::default()
            },
            None,
            RenditionId::Primary,
        );
        let png = MediaFrame::new(
            MediaFrameMeta::new_v2(
                EncodedCodec::PngLossless,
                COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH,
                10,
                1,
                1920,
                1080,
                4,
                5_000,
            ),
            Bytes::from_static(&[0x89, b'P', b'N', b'G']),
        )
        .unwrap();
        let rep = hub.dispatch(&png);
        assert_eq!(rep.delivered, 1);
        assert!(wants.detail_rx.try_recv().is_ok());
        assert!(skips.detail_rx.try_recv().is_err());
    }
}
