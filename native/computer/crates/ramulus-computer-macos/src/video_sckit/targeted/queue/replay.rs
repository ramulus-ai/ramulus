// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

//! Offline Studio replay. Step the real FIFO at scheduled completion times
//! instead of sleeping or asking the OS to capture or encode any media.

use super::super::{CallbackTimes, RecordingClock};
use super::Queue;
use crate::video_sckit::studio::{Track, WavFile};
use anyhow::Result;
use std::collections::VecDeque;
use std::io::{self, Write};
use std::time::Duration;

const ORIGIN: f64 = 4_294_967.0;
const SECONDS: u64 = 600;
const STOP: u64 = SECONDS * 600;
const FPS: u64 = 120;
const VIDEO_BYTES: usize = 3840 * 2160 * 3 / 2; // Full-range NV12
const MIC: [u8; 441 * 2] = [1; 441 * 2]; // 10 ms, mono
const SYSTEM: [u8; 960 * 4] = [2; 960 * 4]; // 20 ms, stereo

// Exercise PCM append, checkpoint and seal without keeping a ten-minute WAV.
#[derive(Default)]
struct CountBytes(u64);

impl Write for CountBytes {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 += bytes.len() as u64;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl WavFile for CountBytes {
    fn replace_header(&mut self, header: &[u8; 44]) -> io::Result<()> {
        assert_eq!(&header[..4], b"RIFF");
        let data = u32::from_le_bytes(header[40..44].try_into().unwrap());
        assert_eq!(self.0, 44 + u64::from(data));
        Ok(())
    }

    fn sync_all(&self) -> io::Result<()> {
        Ok(())
    }
}

#[derive(Clone, Copy)]
struct Packet {
    source: usize,
    pts: f64,
}

fn replay(queued: bool) -> Result<[CallbackTimes; 3]> {
    let mut clock = RecordingClock::Studio {
        fps: FPS as f64,
        next: 0,
    };
    let mut mic = Track::new(CountBytes::default(), true)?;
    let mut system = Track::new(CountBytes::default(), false)?;
    let mut written = [0_u64; 3];
    let mut last_video = 0.0;
    let mut write = |packet: Packet| -> Result<()> {
        let Packet { source, pts } = packet;
        match source {
            0 => {
                // Every change must retain its intended slot, even after a stall.
                assert_eq!(pts, written[0] as f64 / FPS as f64);
                last_video = pts;
            }
            1 => mic.append(pts - ORIGIN, 44_100, 1, &MIC)?,
            2 => system.append(pts - ORIGIN, 48_000, 2, &SYSTEM)?,
            _ => unreachable!(),
        }
        written[source] += 1;
        Ok(())
    };

    let (mut queue, consumer) = Queue::<Packet, ()>::channel();
    let mut due = VecDeque::new();
    let mut times: [CallbackTimes; 3] = Default::default();
    let (mut unlocked, mut writer_free) = (0_u64, 0_u64);
    // 600 ticks/s is the common clock for 120, 100 and 50 Hz. Video
    // arrives at the start of its slot, PCM at the end of each packet.
    for tick in 0..=STOP {
        let arrival = tick * 1_000_000 / 600;
        for (source, period) in [5, 6, 12].into_iter().enumerate() {
            let boundary = if source == 0 { STOP } else { 0 };
            if tick == boundary || !tick.is_multiple_of(period) {
                continue;
            }
            let index = tick / period - u64::from(source != 0);
            // Model identical per-callback work and periodic slow writes for
            // both modes. Only inline I/O extends the critical section.
            let (work, service, bytes) = match source {
                0 => (
                    120,
                    match index % 60 {
                        0 => 12_000,
                        12 | 24 | 36 | 48 => 6_200,
                        _ => 1_500,
                    },
                    VIDEO_BYTES,
                ),
                1 => (30, 400, MIC.len()),
                _ => (
                    40,
                    if index % 10 == 3 || tick == STOP { 9_400 } else { 600 },
                    SYSTEM.len(),
                ),
            };
            let acquired = arrival.max(unlocked);
            let admitted = acquired + work;
            writer_free = writer_free.max(admitted) + service;
            unlocked = if queued { admitted } else { writer_free };
            times[source].observe(
                Duration::from_micros(acquired - arrival),
                Duration::from_micros(unlocked - arrival),
            );

            let pts = ORIGIN + (index * period) as f64 / 600.0;
            let packet = Packet {
                source,
                pts: if source == 0 {
                    clock.select(pts - ORIGIN).expect("lost motion")
                } else {
                    pts
                },
            };
            if queued {
                while due.front().is_some_and(|&end| end <= admitted) {
                    assert!(consumer.write_next(&mut write));
                    due.pop_front().unwrap();
                }
                queue.submit(packet, source == 0, bytes)?;
                due.push_back(writer_free);
            } else {
                write(packet)?;
            }
        }
    }

    if queued {
        queue.close();
        assert_eq!(due.len(), 2, "both audio tails must be outstanding at stop");
        assert!(writer_free > SECONDS * 1_000_000);
        while consumer.write_next(&mut write) {
            due.pop_front().unwrap();
        }
        assert!(due.is_empty());
        assert_eq!(queue.failure(), None);
        let p = queue.pressure.lock().unwrap();
        assert_eq!((p.samples, p.video, p.bytes), (0, 0, 0));
        assert!(p.peak_bytes >= 2 * VIDEO_BYTES);
        eprintln!(
            "queue peak={} samples / {} bytes, drain={} us",
            p.peak_samples,
            p.peak_bytes,
            writer_free - SECONDS * 1_000_000
        );
    }
    assert_eq!(written, [SECONDS * FPS, SECONDS * 100, SECONDS * 50]);
    let end = last_video + 1.0 / FPS as f64;
    assert_eq!(end, SECONDS as f64);
    for (track, rate) in [(mic, 44_100_u64), (system, 48_000)] {
        let stats = track.finish(end)?;
        assert_eq!(stats["sampleRate"], rate);
        let frames = stats["frames"].as_u64().unwrap();
        let end_offset_us = (frames as f64 / rate as f64 - end) * 1e6;
        assert_eq!(stats["firstSampleOffsetMs"], 0.0);
        assert_eq!(frames, rate * SECONDS);
        assert_eq!(end_offset_us, 0.0);
        assert_eq!(stats["paddedFrames"], 0);
        assert_eq!(stats["gapFrames"], 0);
        eprintln!("queued={queued} video_end={end}s packets={written:?} end_offset_us={end_offset_us} PCM {stats}");
    }
    Ok(times)
}

#[test]
fn ten_minutes_of_dual_audio_and_slow_writes_preserve_motion_and_pcm() -> Result<()> {
    let inline = replay(false)?;
    let queued = replay(true)?;
    let bounds = |buckets: &[u64; 32]| [95, 99].map(|q| CallbackTimes::percentile_us(buckets, q));
    for (i, name) in ["screen", "mic", "system"].into_iter().enumerate() {
        let before = bounds(&inline[i].wait);
        let after = bounds(&queued[i].wait);
        let inline_elapsed = bounds(&inline[i].elapsed);
        let elapsed = bounds(&queued[i].elapsed);
        eprintln!(
            "virtual {name} p95/p99 upper bounds (us), lock {before:?} -> {after:?}, callback {inline_elapsed:?} -> {elapsed:?}"
        );
        for p in 0..2 {
            assert!(after[p] < before[p]);
            assert!(elapsed[p] < inline_elapsed[p]);
        }
    }
    Ok(())
}

// Permit an odd byte of a packet to reach a real temporary file, then
// simulate ENOSPC. In-place updates of the existing header still work.
struct ShortDisk {
    file: std::fs::File,
    left: usize,
}

impl Write for ShortDisk {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.left == 0 {
            return Err(io::Error::from_raw_os_error(libc::ENOSPC));
        }
        let n = self.file.write(&bytes[..bytes.len().min(self.left)])?;
        self.left -= n;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

impl WavFile for ShortDisk {
    fn replace_header(&mut self, header: &[u8; 44]) -> io::Result<()> {
        self.file.replace_header(header)
    }

    fn sync_all(&self) -> io::Result<()> {
        self.file.sync_all()
    }
}

#[test]
fn dual_audio_short_write_during_drain_preserves_prefixes_and_allows_a_fresh_take() -> Result<()> {
    const BYTES: usize = 24_000; // 250 ms, larger than the PCM write buffer
    for fault in [Some(0), Some(1), None] {
        let dir = tempfile::tempdir()?;
        let paths = ["mic.wav", "system.wav"].map(|name| dir.path().join(name));
        let open = |i: usize| {
            let disk = ShortDisk {
                file: std::fs::File::create(&paths[i])?,
                left: if fault == Some(i) { 44 + BYTES + 1 } else { usize::MAX },
            };
            Track::new(disk, i == 0)
        };
        let (resume, gate) = std::sync::mpsc::channel();
        let mut queue = Queue::start([open(0)?, open(1)?], move |tracks, (i, n): (usize, u8)| {
            if i == 0 && n == 0 {
                gate.recv_timeout(Duration::from_secs(5))?;
            }
            tracks[i].append(f64::from(n) / 4.0, 48_000, 1, &[n + 1; BYTES])
        })?;
        for n in 0..3 {
            for i in 0..2 {
                queue.submit((i, n), false, BYTES)?;
            }
        }
        queue.close();
        resume.send(())?;
        let (tracks, failure) = queue.drain()?;
        assert_eq!(
            failure,
            fault.map(|_| io::Error::from_raw_os_error(libc::ENOSPC).to_string())
        );
        for (i, track) in tracks.into_iter().enumerate() {
            // On failure only packets preceding the partial write are safe.
            let packets = fault.map_or(3, |failed| 1 + usize::from(i < failed));
            let stats = track.finish(0.75)?;
            let wav = std::fs::read(&paths[i])?;
            let advertised = u32::from_le_bytes(wav[40..44].try_into()?) as usize;
            assert_eq!(advertised, packets * BYTES);
            assert_eq!(stats["frames"], advertised / 2);
            assert_eq!(wav.len(), 44 + advertised + usize::from(fault == Some(i)));
            for (n, packet) in wav[44..44 + advertised].chunks_exact(BYTES).enumerate() {
                assert!(packet.iter().all(|&byte| byte == n as u8 + 1));
            }
            eprintln!("fault={fault:?} track={i} recovered_bytes={advertised} error={failure:?}");
        }
    }
    Ok(())
}
