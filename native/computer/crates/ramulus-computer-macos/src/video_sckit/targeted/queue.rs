// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! One FIFO per recording. The capture mutex orders admission across tracks.
//! The worker never takes it, even when reporting a failure.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use anyhow::{anyhow, ensure, Result};

// Count the item being written too. Limit retained screen surfaces separately
// so an audio burst can still enter without exhausting the SCK surface pool.
const MAX_SAMPLES: usize = 32;
const DRAIN_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_VIDEO: usize = 2;
const MAX_BYTES: usize = 192 * 1024 * 1024;

#[derive(Default)]
struct Pressure {
    samples: usize,
    video: usize,
    bytes: usize,
    peak_samples: usize,
    peak_bytes: usize,
}

type Entry<T> = (T, usize, usize);

// Normally only the writer touches the receiver. A shutdown that has
// exhausted its drain budget can reclaim the backlog without waiting for
// the active native call. Never hold this lock while writing a sample.
struct Backlog<T> {
    rx: Mutex<mpsc::Receiver<Entry<T>>>,
    abandoned: AtomicBool,
}

impl<T> Backlog<T> {
    fn abandon(&self) {
        self.abandoned.store(true, Ordering::Release);
        // Admission is already closed. If the consumer is between samples
        // it will see the flag and release the receiver itself.
        if let Ok(rx) = self.rx.try_lock() {
            for entry in rx.try_iter() {
                drop(entry);
            }
        }
    }
}

pub(super) struct Queue<T, S> {
    tx: Option<mpsc::SyncSender<Entry<T>>>,
    backlog: Weak<Backlog<T>>,
    worker: Option<JoinHandle<S>>,
    done: mpsc::Receiver<()>,
    pressure: Arc<Mutex<Pressure>>,
    failure: Arc<OnceLock<String>>,
}

struct Consumer<T> {
    backlog: Arc<Backlog<T>>,
    pressure: Arc<Mutex<Pressure>>,
    failure: Arc<OnceLock<String>>,
    finished: mpsc::Sender<()>,
}

impl<T> Consumer<T> {
    // Return capacity only once the write succeeds. On failure the item
    // and anything behind it remain accounted for as unfinished.
    fn write_next(&self, write: impl FnOnce(T) -> Result<()>) -> bool {
        let next = self.backlog.rx.lock().unwrap_or_else(|e| e.into_inner()).recv();
        let Ok((item, video, bytes)) = next else {
            return false;
        };
        if self.backlog.abandoned.load(Ordering::Acquire) {
            return false;
        }
        // Serialize the outcome with admission, never the write itself.
        let error = write(item).err().map(|err| err.to_string());
        let mut p = self.pressure.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(error) = error {
            let _ = self.failure.set(error);
            return false;
        }
        p.samples -= 1;
        p.video -= video;
        p.bytes -= bytes;
        true
    }
}

impl<T: Send + 'static, S: Send + 'static> Queue<T, S> {
    fn channel() -> (Self, Consumer<T>) {
        let (tx, rx) = mpsc::sync_channel(MAX_SAMPLES);
        let backlog = Arc::new(Backlog {
            rx: Mutex::new(rx),
            abandoned: AtomicBool::new(false),
        });
        let (finished, done) = mpsc::channel();
        let queue = Self {
            tx: Some(tx),
            backlog: Arc::downgrade(&backlog),
            worker: None,
            done,
            pressure: Arc::default(),
            failure: Arc::default(),
        };
        let consumer = Consumer {
            backlog,
            pressure: queue.pressure.clone(),
            failure: queue.failure.clone(),
            finished,
        };
        (queue, consumer)
    }

    pub(super) fn start(mut sink: S, write: impl Fn(&mut S, T) -> Result<()> + Send + 'static) -> Result<Self> {
        let (mut queue, consumer) = Self::channel();
        queue.worker = Some(thread::Builder::new().name("recording-writer".into()).spawn(move || {
            while consumer.write_next(|item| write(&mut sink, item)) {}
            // Releasing queued native buffers is part of the drain budget.
            drop(consumer.backlog);
            let _ = consumer.finished.send(());
            sink
        })?);
        Ok(queue)
    }

    pub(super) fn submit(&mut self, item: T, video: bool, bytes: usize) -> Result<()> {
        ensure!(self.tx.is_some(), "recording writer closed");
        let mut p = self.pressure.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(error) = self.failure() {
            return Err(anyhow!(error));
        }
        let video = usize::from(video);
        if p.samples == MAX_SAMPLES || p.video + video > MAX_VIDEO || bytes > MAX_BYTES - p.bytes {
            // Seal admission. The receiver still drains all earlier entries.
            let _ = self.failure.set("recording writer queue full".into());
            self.tx.take();
            anyhow::bail!("recording writer queue full");
        }
        self.tx
            .as_ref()
            .unwrap()
            .try_send((item, video, bytes))
            .map_err(|_| anyhow!(self.failure().unwrap_or_else(|| "recording writer disconnected".into())))?;
        p.samples += 1;
        p.video += video;
        p.bytes += bytes;
        p.peak_samples = p.peak_samples.max(p.samples);
        p.peak_bytes = p.peak_bytes.max(p.bytes);
        Ok(())
    }

    pub(super) fn failure(&self) -> Option<String> {
        self.failure.get().cloned().or_else(|| {
            self.worker
                .as_ref()
                .is_some_and(|worker| worker.is_finished() && self.tx.is_some())
                .then(|| "recording writer exited unexpectedly".into())
        })
    }

    pub(super) fn drain(mut self) -> Result<(S, Option<String>)> {
        let started = Instant::now();
        let sink = self.join(DRAIN_TIMEOUT)?;
        let p = self.pressure.lock().unwrap_or_else(|e| e.into_inner());
        tracing::debug!(target: "recording", peak_samples = p.peak_samples, peak_bytes = p.peak_bytes,
            unfinished = p.samples, join_wait_us = started.elapsed().as_micros() as u64,
            "deferred recording writes");
        Ok((sink, self.failure.get().cloned()))
    }
}

impl<T, S> Queue<T, S> {
    pub(super) fn close(&mut self) {
        self.tx.take();
    }

    fn join(&mut self, timeout: Duration) -> Result<S> {
        self.close();
        let worker = self
            .worker
            .take()
            .ok_or_else(|| anyhow!("recording writer already stopped"))?;
        // A blocked native write cannot safely be cancelled from this thread.
        // On timeout the worker retains sole ownership until it returns. No
        // code on that thread can publish the Studio manifest or stop receipt.
        if matches!(self.done.recv_timeout(timeout), Err(mpsc::RecvTimeoutError::Timeout)) {
            if let Some(backlog) = self.backlog.upgrade() {
                backlog.abandon();
            }
            anyhow::bail!("recording writer drain timed out");
        }
        worker.join().map_err(|_| anyhow!("recording writer panicked"))
    }
}

impl<T, S> Drop for Queue<T, S> {
    fn drop(&mut self) {
        if self.worker.is_some() {
            if let Err(err) = self.join(DRAIN_TIMEOUT) {
                tracing::warn!(target: "recording", %err, "recording writer cleanup failed");
            }
        }
    }
}

#[cfg(test)]
mod replay;

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::TryLockError;

    const TIMEOUT: Duration = Duration::from_secs(5);

    // The baseline is the inline callback's critical section. Hold the
    // synthetic sink with a gate, never infer contention from a slow timer.
    #[test]
    fn slow_inline_write_blocks_both_audio_callbacks() {
        let capture = Mutex::new(());
        let (entered, writing) = mpsc::channel();
        let (resume, gate) = mpsc::channel();
        thread::scope(|scope| {
            let shared = &capture;
            scope.spawn(move || {
                let _guard = shared.lock().unwrap();
                entered.send(()).unwrap();
                gate.recv_timeout(TIMEOUT).unwrap();
            });
            writing.recv_timeout(TIMEOUT).unwrap();
            for _ in ["mic", "system"] {
                assert!(matches!(capture.try_lock(), Err(TryLockError::WouldBlock)));
            }
            resume.send(()).unwrap();
        });
    }

    #[test]
    fn slow_writer_releases_capture_preserves_pts_and_drains_before_finish() {
        let (entered, writing) = mpsc::channel();
        let (resume, gate) = mpsc::channel();
        let samples = [("screen", 0), ("mic", 8), ("system", 4), ("screen", 17)];
        let queue = Queue::start(Vec::new(), move |out, item| {
            if out.is_empty() {
                entered.send(())?;
                gate.recv_timeout(TIMEOUT)?;
            }
            out.push(item);
            Ok(())
        })
        .unwrap();
        let capture = Mutex::new(queue);
        capture.lock().unwrap().submit(samples[0], true, 64).unwrap();
        writing.recv_timeout(TIMEOUT).unwrap();
        for sample in &samples[1..] {
            capture
                .try_lock()
                .unwrap()
                .submit(*sample, sample.0 == "screen", 64)
                .unwrap();
        }
        let queue = capture.into_inner().unwrap();
        assert_eq!(queue.pressure.lock().unwrap().samples, samples.len());
        let (started, stopping) = mpsc::channel();
        let handle = thread::spawn(move || {
            started.send(()).unwrap();
            queue.drain()
        });
        stopping.recv_timeout(TIMEOUT).unwrap();
        assert!(!handle.is_finished());
        resume.send(()).unwrap();
        let (out, failure) = handle.join().unwrap().unwrap();
        assert_eq!(failure, None);
        assert_eq!(out, samples);
    }

    #[test]
    fn saturation_seals_admission_and_preserves_every_accepted_item() {
        for (video, bytes, capacity) in [(true, 1, MAX_VIDEO), (false, 1, MAX_SAMPLES), (false, MAX_BYTES, 1)] {
            let (resume, gate) = mpsc::channel();
            let mut queue = Queue::start(Vec::new(), move |out, value| {
                if out.is_empty() {
                    gate.recv_timeout(TIMEOUT)?;
                }
                out.push(value);
                Ok(())
            })
            .unwrap();
            for n in 0..capacity {
                queue.submit(n, video, bytes).unwrap();
            }
            assert!(queue
                .submit(capacity, video, bytes)
                .unwrap_err()
                .to_string()
                .contains("queue full"));
            resume.send(()).unwrap();
            assert!(queue.submit(capacity + 1, false, 1).is_err());
            let (prefix, failure) = queue.drain().unwrap();
            assert_eq!(prefix, (0..capacity).collect::<Vec<_>>());
            assert_eq!(failure.as_deref(), Some("recording writer queue full"));
        }
    }

    #[test]
    fn partial_write_fails_stop_without_replay_and_next_recording_can_start() {
        let (resume, gate) = mpsc::channel();
        let mut queue = Queue::start(Vec::new(), move |out, item| {
            out.push(item);
            if item == 2 {
                gate.recv_timeout(TIMEOUT)?;
                anyhow::bail!("disk full");
            }
            Ok(())
        })
        .unwrap();
        for item in 1..=3 {
            queue.submit(item, false, 1).unwrap();
        }
        resume.send(()).unwrap();
        let (attempts, failure) = queue.drain().unwrap();
        assert_eq!(attempts, [1, 2]);
        assert_eq!(failure.as_deref(), Some("disk full"));

        let mut next = Queue::start(0, |count, ()| {
            *count += 1;
            Ok(())
        })
        .unwrap();
        next.submit((), true, 1).unwrap();
        assert_eq!(next.drain().unwrap(), (1, None));
    }

    #[test]
    fn stalled_shutdown_releases_queued_surfaces_and_never_resumes_the_failed_recording() {
        let (unblock, gate) = mpsc::channel();
        let (entered, writing) = mpsc::channel();
        let (released, done) = mpsc::channel();
        let item = Arc::new(());
        let mut queue = Queue::start((), move |_, item: Arc<()>| {
            entered.send(())?;
            gate.recv_timeout(TIMEOUT)?;
            drop(item);
            released.send(())?;
            Ok(())
        })
        .unwrap();
        queue.submit(item.clone(), true, 1).unwrap();
        writing.recv_timeout(TIMEOUT).unwrap();
        for n in 1..MAX_SAMPLES {
            queue.submit(item.clone(), n == 1, 1).unwrap();
        }
        assert_eq!(Arc::strong_count(&item), 1 + MAX_SAMPLES);
        assert!(queue
            .join(Duration::ZERO)
            .unwrap_err()
            .to_string()
            .contains("timed out"));
        assert!(queue.submit(item.clone(), false, 1).is_err());
        // Only the native write already in progress can outlive the timeout.
        assert_eq!(Arc::strong_count(&item), 2);
        unblock.send(()).unwrap();
        done.recv_timeout(TIMEOUT).unwrap();
        queue.done.recv_timeout(TIMEOUT).unwrap();
        assert_eq!(Arc::strong_count(&item), 1);
        assert!(writing.try_recv().is_err());
    }

    #[test]
    fn early_return_closes_the_worker_and_releases_owned_items() {
        let token = Arc::new(());
        let mut queue = Queue::start((), |_, _: Arc<()>| Ok(())).unwrap();
        queue.submit(token.clone(), true, 1).unwrap();
        drop(queue);
        assert_eq!(Arc::strong_count(&token), 1);
    }
}
