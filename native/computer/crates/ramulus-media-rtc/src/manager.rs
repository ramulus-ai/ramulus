// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Session-scoped WebRTC Peer Manager (`RtcMediaManager`).
//!
//! Connects zero-copy `MediaSubscription` feeds directly from `ramulus-media-core`
//! into live `str0m` peers, supporting instant session/device revocation and
//! forwarding control/telemetry/BWE events back to the daemon IPC bridge.

use std::collections::HashMap;
use std::sync::Arc;

use anyhow::{anyhow, Result};
use bytes::Bytes;
use ramulus_media_core::{EncodedCodec, MediaSubscription};
use tokio::sync::{mpsc, Mutex};

use crate::peer::{spawn_rtc_peer, RtcOfferAnswer, RtcPeerConfig, RtcPeerEvent, RtcPeerHandle};

struct ManagedPeer {
    handle: RtcPeerHandle,
    pump_task: tokio::task::JoinHandle<()>,
}

impl ManagedPeer {
    async fn stop_all(peers: &mut [Self], reason: &str) -> usize {
        // Once removed from the map, no other caller can stop these pumps.
        // Cancel the entire batch before yielding, even if the caller goes
        // away or a full command queue stalls delivery of Close.
        for peer in peers.iter() {
            peer.pump_task.abort();
        }
        for peer in peers.iter_mut() {
            let _ = (&mut peer.pump_task).await;
        }
        if let [peer] = peers {
            peer.handle.close(reason).await;
        } else {
            let mut pending = tokio::task::JoinSet::new();
            for peer in peers.iter() {
                peer.handle.queue_close(reason, &mut pending);
            }
            while pending.join_next().await.is_some() {}
        }
        peers.len()
    }
}

impl Drop for ManagedPeer {
    fn drop(&mut self) {
        // Dropping a JoinHandle would detach a live pump on manager teardown.
        // On remote close the pump itself removes its entry as its last step.
        if !self.pump_task.is_finished() && tokio::task::try_id() != Some(self.pump_task.id()) {
            self.pump_task.abort();
        }
    }
}

pub struct RtcMediaManager {
    peers: Arc<Mutex<HashMap<String, ManagedPeer>>>,
    events_tx: mpsc::UnboundedSender<RtcPeerEvent>,
}

impl RtcMediaManager {
    pub fn new() -> (Self, mpsc::UnboundedReceiver<RtcPeerEvent>) {
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        (
            Self {
                peers: Arc::new(Mutex::new(HashMap::new())),
                events_tx,
            },
            events_rx,
        )
    }

    pub async fn accept_offer(
        &self,
        cfg: RtcPeerConfig,
        remote_offer_sdp: &str,
        subscription: MediaSubscription,
    ) -> Result<RtcOfferAnswer> {
        let (handle, answer) = spawn_rtc_peer(cfg, remote_offer_sdp, self.events_tx.clone()).await?;
        tracing::debug!(codec = ?answer.negotiated_video_codec, "RTC negotiated video format");
        self.attach(handle, subscription).await;
        Ok(answer)
    }

    async fn attach(&self, handle: RtcPeerHandle, mut subscription: MediaSubscription) {
        let peer_id = handle.peer_id.clone();
        let pump_handle = handle.clone();
        let peers_ref = Arc::downgrade(&self.peers);
        // Publish under the same lock as cleanup, even if the channel
        // closed between SDP setup and the pump's first poll.
        let mut peers = self.peers.lock().await;
        let pump_task = tokio::spawn(async move {
            let mut first_picture = tracing::enabled!(tracing::Level::DEBUG).then(std::time::Instant::now);
            let mut first_video = first_picture;
            loop {
                let frame = tokio::select! {
                    biased;
                    _ = pump_handle.closed() => break,
                    frame = subscription.recv() => match frame {
                        Some(frame) => frame,
                        None => break,
                    },
                };
                if first_picture.is_some() && !frame.meta.codec.is_audio() {
                    if let Some(start) = first_picture.take() {
                        tracing::debug!(codec = ?frame.meta.codec, elapsed_us = start.elapsed().as_micros() as u64,
                            detail = frame.meta.is_lossless_refresh() || frame.meta.is_roi_refresh(),
                            "RTC first source image");
                    }
                }
                // A full command queue is transient. Only receiver closure
                // ends this pump, independently of another viewer's progress.
                let _ = if frame.meta.codec.is_video() {
                    let queued = pump_handle.try_send_video(frame);
                    if queued {
                        if let Some(start) = first_video.take() {
                            tracing::debug!(
                                elapsed_us = start.elapsed().as_micros() as u64,
                                "RTC first video queued"
                            );
                        }
                    }
                    queued
                } else if frame.meta.codec == EncodedCodec::AudioOpus {
                    let ts_48k = ((frame.meta.capture_ts_us as u128 * 48_000) / 1_000_000) as u32;
                    pump_handle.try_send_audio_opus(frame.payload, ts_48k)
                } else if frame.meta.codec == EncodedCodec::AudioPcm16 {
                    // Legacy PCM16 units carry a 16-byte audio metadata prefix before raw samples.
                    let pcm = if frame.payload.len() > 16 {
                        frame.payload.slice(16..)
                    } else {
                        frame.payload
                    };
                    pump_handle.try_send_audio_pcm16(pcm, frame.meta.capture_ts_us)
                } else if frame.meta.is_lossless_refresh() || frame.meta.is_roi_refresh() {
                    pump_handle.try_send_detail_patch(frame)
                } else {
                    true
                };
            }
            drop(subscription);
            if let Some(peers) = peers_ref.upgrade() {
                let mut peers = peers.lock().await;
                if peers
                    .get(&pump_handle.peer_id)
                    .is_some_and(|peer| peer.handle.same_peer(&pump_handle))
                {
                    peers.remove(&pump_handle.peer_id);
                }
            }
        });
        // Replacing an ID drops the old owner and cancels only its pump.
        peers.insert(peer_id, ManagedPeer { handle, pump_task });
    }

    pub async fn add_ice_candidate(&self, peer_id: &str, candidate: String) -> Result<()> {
        let handle = self
            .peers
            .lock()
            .await
            .get(peer_id)
            .map(|p| p.handle.clone())
            .ok_or_else(|| anyhow!("unknown RTC peer_id: {peer_id}"))?;
        handle.add_remote_candidate(candidate).await
    }

    pub async fn send_control_json(&self, peer_id: &str, json: String) -> Result<()> {
        let handle = self
            .peers
            .lock()
            .await
            .get(peer_id)
            .map(|p| p.handle.clone())
            .ok_or_else(|| anyhow!("unknown RTC peer_id: {peer_id}"))?;
        let _ = handle.try_send_control_json(json);
        Ok(())
    }

    pub async fn broadcast_cursor_pose(&self, session_id: &str, pose: Bytes) {
        let guard = self.peers.lock().await;
        for peer in guard.values() {
            if peer.handle.session_id == session_id {
                let _ = peer.handle.try_send_cursor_pose(pose.clone());
            }
        }
    }

    pub async fn close_peer(&self, peer_id: &str, reason: &str) -> bool {
        let removed = self.peers.lock().await.remove(peer_id);
        if let Some(peer) = removed {
            ManagedPeer::stop_all(&mut [peer], reason).await;
            true
        } else {
            false
        }
    }

    async fn close_matching(&self, reason: &str, matches: impl Fn(&RtcPeerHandle) -> bool) -> usize {
        let mut removed: Vec<_> = self
            .peers
            .lock()
            .await
            .extract_if(|_, peer| matches(&peer.handle))
            .map(|(_, peer)| peer)
            .collect();
        ManagedPeer::stop_all(&mut removed, reason).await
    }

    pub async fn close_session(&self, session_id: &str, reason: &str) -> usize {
        self.close_matching(reason, |handle| handle.session_id == session_id)
            .await
    }

    pub async fn revoke_device(&self, device_grant_id: &str) -> usize {
        self.close_matching("device_grant_revoked", |handle| {
            handle.device_grant_id.as_deref() == Some(device_grant_id)
        })
        .await
    }

    pub async fn active_peer_count(&self) -> usize {
        self.peers.lock().await.len()
    }

    pub async fn close_all(&self) {
        self.close_matching("shutdown", |_| true).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::peer::TestPeer;
    use ramulus_media_core::{
        MediaFrame, MediaFrameMeta, RenditionId, SubscriberCapabilities, SubscriberHub, TransportKind,
        COMPUTER_FRAME_FLAG_KEYFRAME,
    };
    use std::time::Duration;
    use tokio::sync::{oneshot, Notify};
    use tokio::task::AbortHandle;
    use tokio::time::timeout;

    fn video(seq: u32) -> MediaFrame {
        MediaFrame::new(
            MediaFrameMeta::new_v2(
                EncodedCodec::H264AnnexB,
                COMPUTER_FRAME_FLAG_KEYFRAME,
                seq,
                1,
                64,
                64,
                1,
                u64::from(seq),
            ),
            Bytes::copy_from_slice(&[1]),
        )
        .unwrap()
    }

    impl RtcMediaManager {
        pub(crate) async fn attach_test_peer(&self, hub: &Arc<SubscriberHub>, id: &str) -> (TestPeer, AbortHandle) {
            let (handle, peer) = RtcPeerHandle::controlled(id);
            let caps = SubscriberCapabilities {
                transport: TransportKind::WebRtc,
                ..Default::default()
            };
            let subscription = hub.subscribe(caps, handle.device_grant_id.clone(), RenditionId::Primary);
            self.attach(handle, subscription).await;
            let task = self.peers.lock().await[id].pump_task.abort_handle();
            (peer, task)
        }
    }

    async fn wait_finished(task: &AbortHandle) {
        while !task.is_finished() {
            tokio::task::yield_now().await;
        }
    }

    // Use the same last-subscriber wake as StreamEngine. The source here is
    // a bounded frame channel. Keep observing after EOF to count repeat closes.
    async fn run_source(
        hub: Arc<SubscriberHub>,
        idle: Arc<Notify>,
        mut frames: mpsc::Receiver<MediaFrame>,
        mut done: oneshot::Receiver<()>,
    ) -> usize {
        let mut closes = 0;
        loop {
            tokio::select! {
                biased;
                _ = idle.notified() => {
                    assert_eq!(hub.subscriber_count(), 0);
                    frames.close();
                    closes += 1;
                }
                _ = &mut done => return closes,
                Some(frame) = frames.recv() => {
                    assert_eq!(hub.dispatch(&frame).delivered, hub.subscriber_count());
                }
            }
        }
    }

    #[tokio::test]
    async fn quiet_rtc_close_releases_the_pump_and_preserves_a_second_reader() {
        timeout(Duration::from_secs(5), async {
            let (manager, _events) = RtcMediaManager::new();
            let idle = Arc::new(Notify::new());
            let hub = Arc::new(SubscriberHub::with_idle_wake(idle.clone()));
            let (frames, input) = mpsc::channel(1);
            let (done, finish) = oneshot::channel();
            let source = tokio::spawn(run_source(hub.clone(), idle, input, finish));
            let (mut survivor, survivor_task) = manager.attach_test_peer(&hub, "survivor").await;
            let mut tasks = vec![survivor_task];

            for i in 0..100 {
                let (mut reader, task) = manager.attach_test_peer(&hub, "reader").await;
                assert_eq!(manager.active_peer_count().await, 2);
                assert_eq!(hub.subscriber_count(), 2);

                // Hold one real video command in the slow peer's only slot.
                // The next frame's bytes become unique again only after both
                // pumps have consumed it and the slow send has let it go.
                let seq = i * 4;
                frames.send(video(seq)).await.unwrap();
                survivor.expect_video(seq).await;
                reader.wait_full().await;
                let blocked = video(seq + 1);
                frames.send(blocked.clone()).await.unwrap();
                survivor.expect_video(seq + 1).await;
                while !blocked.payload.is_unique() {
                    tokio::task::yield_now().await;
                }
                assert!(!task.is_finished());
                reader.expect_video(seq).await;

                // Recover on a fresh keyframe and stop producing before detach.
                frames.send(video(seq + 2)).await.unwrap();
                survivor.expect_video(seq + 2).await;
                reader.wait_full().await;
                let close_reason = match i % 3 {
                    0 => {
                        reader.disconnect();
                        None
                    }
                    1 => {
                        reader.expect_video(seq + 2).await;
                        if i % 2 == 1 {
                            assert!(manager.close_peer("reader", "explicit").await);
                            Some("explicit")
                        } else {
                            assert_eq!(manager.revoke_device("reader").await, 1);
                            Some("device_grant_revoked")
                        }
                    }
                    _ => {
                        // Hold the registry until the explicit close is queued,
                        // then close both ends of the pump in one scheduler turn.
                        let guard = manager.peers.lock().await;
                        tokio::join!(
                            biased;
                            manager.close_peer("reader", "concurrent"),
                            async {
                                reader.disconnect();
                                assert_eq!(hub.revoke_device("reader"), 1);
                                drop(guard);
                            }
                        );
                        None
                    }
                };
                wait_finished(&task).await;
                tasks.push(task);
                if close_reason.is_none() {
                    reader.expect_video(seq + 2).await;
                }
                reader.expect_end(close_reason).await;
                assert!(!manager.close_peer("reader", "repeat").await);
                assert_eq!(manager.revoke_device("reader").await, 0);
                assert_eq!(manager.active_peer_count().await, 1);
                assert_eq!(hub.subscriber_count(), 1);
                assert_eq!(tasks.iter().filter(|task| !task.is_finished()).count(), 1);
                assert!(!frames.is_closed());
                frames.send(video(seq + 3)).await.unwrap();
                survivor.expect_video(seq + 3).await;
            }

            assert!(manager.close_peer("survivor", "last").await);
            survivor.expect_end(Some("last")).await;
            frames.closed().await;
            assert!(!manager.close_peer("survivor", "repeat").await);
            manager.close_all().await;
            assert_eq!(manager.active_peer_count().await, 0);
            assert_eq!(hub.subscriber_count(), 0);
            assert_eq!(tasks.iter().filter(|task| task.is_finished()).count(), 101);
            done.send(()).unwrap();
            assert_eq!(source.await.unwrap(), 1);
        })
        .await
        .expect("RTC forwarding, detach or last-reader source close stalled");
    }

    #[tokio::test]
    async fn media_sender_shutdown_releases_a_quiet_pump_without_explicit_detach() {
        timeout(Duration::from_secs(1), async {
            let (manager, _events) = RtcMediaManager::new();
            let hub = Arc::new(SubscriberHub::new());
            for simultaneous in [false, true] {
                let (mut reader, task) = manager.attach_test_peer(&hub, "reader").await;
                assert_eq!(hub.dispatch(&video(1)).delivered, 1);
                reader.expect_video(1).await;
                // Drop all of this subscription's senders. In the second
                // pass both select branches become ready before the next poll.
                assert_eq!(hub.revoke_device("reader"), 1);
                if simultaneous {
                    reader.disconnect();
                }
                wait_finished(&task).await;
                reader.expect_end(None).await;
                assert_eq!(hub.subscriber_count(), 0);
                assert_eq!(manager.active_peer_count().await, 0);
                assert!(!manager.close_peer("reader", "repeat").await);
            }
        })
        .await
        .expect("the pump failed to observe the end of its media subscription");
    }

    #[tokio::test]
    async fn session_detach_stops_every_pump_before_waiting_for_command_capacity() {
        timeout(Duration::from_secs(1), async {
            let (manager, _events) = RtcMediaManager::new();
            let hub = Arc::new(SubscriberHub::new());
            let (mut first, first_task) = manager.attach_test_peer(&hub, "first").await;
            let (mut second, second_task) = manager.attach_test_peer(&hub, "second").await;
            assert_eq!(hub.dispatch(&video(1)).delivered, 2);
            first.wait_full().await;
            second.wait_full().await;

            // Both receivers start full. Once either has space, it must get
            // its own Close even while the other one is still blocked.
            let (count, ()) = tokio::join!(
                biased;
                manager.close_session("test-session", "session"),
                async {
                    wait_finished(&first_task).await;
                    wait_finished(&second_task).await;
                    assert_eq!(manager.active_peer_count().await, 0);
                    assert_eq!(hub.subscriber_count(), 0);
                    first.expect_video(1).await;
                    first.wait_full().await;
                    second.expect_video(1).await;
                }
            );
            assert_eq!(count, 2);
            first.expect_end(Some("session")).await;
            second.expect_end(Some("session")).await;
            assert_eq!(manager.close_session("test-session", "repeat").await, 0);
        })
        .await
        .expect("a full command queue held another viewer's pump");
    }

    #[tokio::test]
    async fn cancelling_shutdown_cannot_orphan_a_pump_removed_from_the_registry() {
        timeout(Duration::from_secs(1), async {
            let (manager, _events) = RtcMediaManager::new();
            let hub = Arc::new(SubscriberHub::new());
            let (first, first_task) = manager.attach_test_peer(&hub, "first").await;
            let (second, second_task) = manager.attach_test_peer(&hub, "second").await;
            assert_eq!(hub.dispatch(&video(1)).delivered, 2);
            first.wait_full().await;
            second.wait_full().await;
            // Cancel at the first suspension with both receivers still live.
            tokio::select! {
                biased;
                _ = manager.close_all() => panic!("both command queues were full"),
                _ = std::future::ready(()) => {}
            }
            assert_eq!(manager.active_peer_count().await, 0);
            wait_finished(&first_task).await;
            wait_finished(&second_task).await;
            assert_eq!(hub.subscriber_count(), 0);
            drop((first, second));
        })
        .await
        .expect("cancelling shutdown left an unreachable pump");
    }

    #[tokio::test]
    async fn replacing_a_peer_and_dropping_the_manager_leave_no_detached_pump() {
        timeout(Duration::from_secs(1), async {
            let (manager, _events) = RtcMediaManager::new();
            let hub = Arc::new(SubscriberHub::new());
            let (mut old, old_task) = manager.attach_test_peer(&hub, "reused").await;
            let (mut current, current_task) = manager.attach_test_peer(&hub, "reused").await;
            wait_finished(&old_task).await;
            old.expect_end(None).await;
            assert_eq!(manager.active_peer_count().await, 1);
            assert_eq!(hub.dispatch(&video(1)).delivered, 1);
            current.expect_video(1).await;
            drop(manager);
            wait_finished(&current_task).await;
            current.expect_end(None).await;
            assert_eq!(hub.subscriber_count(), 0);
        })
        .await
        .expect("a discarded owner left its pump running");
    }
}
