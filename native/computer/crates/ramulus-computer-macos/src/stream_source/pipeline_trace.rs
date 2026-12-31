// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! Opt-in emulator timings. Capture, VideoToolbox and the pipe writer must
//! never wait for CSV formatting or a filesystem operation.

use std::fs::{self, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const BATCH: usize = 256;
const INTERVAL: Duration = Duration::from_millis(500);

struct Event {
    kind: u8,
    elapsed_us: u64,
    capture_ts_us: u64,
    value: u64,
}

pub(super) struct PipelineTrace {
    started_at: Instant,
    tx: SyncSender<Option<Event>>,
    lost: Arc<AtomicU64>,
}

impl PipelineTrace {
    pub(super) fn record(&self, kind: u8, capture_ts_us: u64, value: u64) {
        let event = Event {
            kind,
            elapsed_us: self.started_at.elapsed().as_micros() as u64,
            capture_ts_us,
            value,
        };
        if self.tx.try_send(Some(event)).is_err() {
            self.lost.fetch_add(1, Ordering::Relaxed);
        }
    }
}

// The stdin listener can outlive the video producer. Close the writer at
// stream shutdown even if that listener still owns a pipeline reference.
pub(super) struct TraceSession {
    pub(super) trace: Arc<PipelineTrace>,
    worker: Option<JoinHandle<io::Result<()>>>,
}

impl TraceSession {
    pub(super) fn from_env() -> Option<Self> {
        Self::start(std::env::var_os("RAMULUS_DEVICE_VIDEO_TRACE_NATIVE")?.into()).ok()
    }

    fn start(path: PathBuf) -> io::Result<Self> {
        let (tx, rx) = sync_channel(8 * BATCH);
        let lost = Arc::new(AtomicU64::new(0));
        let started_at = Instant::now();
        let trace = Arc::new(PipelineTrace {
            started_at,
            tx,
            lost: lost.clone(),
        });
        let worker = thread::Builder::new()
            .name("emulator-video-trace".into())
            .spawn(move || write_trace(&path, rx, &lost, started_at))?;
        Ok(Self {
            trace,
            worker: Some(worker),
        })
    }
}

impl Drop for TraceSession {
    fn drop(&mut self) {
        let _ = self.trace.tx.send(None);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn write_trace(path: &Path, rx: Receiver<Option<Event>>, lost: &AtomicU64, start: Instant) -> io::Result<()> {
    // Append each event once. Keep the private log beside its public snapshot
    // so the filesystem can clone it and rename the complete copy atomically.
    let id = uuid::Uuid::new_v4();
    let log = path.with_file_name(format!(".{id}.log"));
    let snapshot = path.with_file_name(format!(".{id}.tmp"));
    let file = OpenOptions::new().create_new(true).write(true).mode(0o600).open(&log)?;
    let result = (|| {
        let mut output = BufWriter::new(file);
        writeln!(output, "kind,elapsed_us,capture_ts_us,value")?;
        let mut published = false;
        let mut pending = 0;
        let mut last = Instant::now();
        loop {
            let timeout = INTERVAL.saturating_sub(last.elapsed());
            let done = match rx.recv_timeout(timeout) {
                Ok(Some(event)) => {
                    writeln!(
                        output,
                        "{},{},{},{}",
                        event.kind, event.elapsed_us, event.capture_ts_us, event.value
                    )?;
                    pending += 1;
                    if pending < BATCH && last.elapsed() < INTERVAL {
                        continue;
                    }
                    false
                }
                Err(RecvTimeoutError::Timeout) => false,
                Ok(None) | Err(RecvTimeoutError::Disconnected) => true,
            };
            // Kind zero invalidates a measurement when the diagnostic queue
            // filled. Never lose a video picture to preserve trace data.
            let dropped = lost.swap(0, Ordering::Relaxed);
            if dropped > 0 {
                writeln!(output, "0,{},0,{dropped}", start.elapsed().as_micros())?;
            }
            if pending > 0 || dropped > 0 || !published {
                output.flush()?;
                fs::copy(&log, &snapshot)?;
                fs::rename(&snapshot, path)?;
                published = true;
                pending = 0;
            }
            if done {
                return Ok(());
            }
            last = Instant::now();
        }
    })();
    let _ = fs::remove_file(log);
    if result.is_err() {
        let _ = fs::remove_file(snapshot);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publishes_full_batches_and_flushes_the_tail_with_a_live_producer() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("pipeline.csv");
        let session = TraceSession::start(path.clone()).unwrap();
        let trace = session.trace.clone();
        for i in 0..BATCH as u64 {
            trace.record(1, i, i);
        }
        let start = Instant::now();
        while !path.exists() && start.elapsed() < Duration::from_secs(3) {
            thread::sleep(Duration::from_millis(5));
        }
        let first = fs::read_to_string(&path).unwrap();
        assert_eq!(first.lines().count(), BATCH + 1);
        assert!(first.lines().last().unwrap().ends_with(",255,255"));
        trace.record(2, 256, 256);
        drop(session);
        let second = fs::read_to_string(&path).unwrap();
        assert!(second.starts_with(&first));
        assert_eq!(second.lines().count(), BATCH + 2);
        assert!(second.lines().last().unwrap().ends_with(",256,256"));
        assert_eq!(directory.path().read_dir().unwrap().count(), 1);
    }

    #[test]
    fn empty_stream_replaces_the_previous_sessions_measurements() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("pipeline.csv");
        fs::write(&path, "previous session").unwrap();
        drop(TraceSession::start(path.clone()).unwrap());
        assert_eq!(
            fs::read_to_string(path).unwrap(),
            "kind,elapsed_us,capture_ts_us,value\n"
        );
    }

    #[test]
    fn marks_overflow_without_waiting_for_a_slow_consumer() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("pipeline.csv");
        let (tx, rx) = sync_channel(1);
        let lost = Arc::new(AtomicU64::new(0));
        let started_at = Instant::now();
        let trace = PipelineTrace {
            started_at,
            tx,
            lost: lost.clone(),
        };
        trace.record(1, 1, 1);
        trace.record(1, 2, 2);
        trace.record(1, 3, 3);
        drop(trace);
        write_trace(&path, rx, &lost, started_at).unwrap();
        let result = fs::read_to_string(path).unwrap();
        assert_eq!(result.lines().count(), 3);
        let loss = result.lines().last().unwrap();
        assert!(loss.starts_with("0,") && loss.ends_with(",0,2"));
    }
}
