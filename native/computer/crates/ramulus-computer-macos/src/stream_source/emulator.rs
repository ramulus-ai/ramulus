// SPDX-License-Identifier: MIT
//! Read the Android Emulator's local WebRTC framebuffer. This internal child
//! never opens a desktop capture session, network listener or arbitrary path.
use super::{EncodedCodec, EncodedUnit, PendingFrameMeta, PipelineState, VtEncoder};
use crate::video_activity::VideoActivity;
use anyhow::{ensure, Context, Result};
use screencapturekit::{CVPixelBuffer, CVPixelBufferPool};
use std::ffi::CString;
use std::io::{self, IoSlice, Read, Write};
use std::os::fd::{AsFd, AsRawFd, FromRawFd, OwnedFd};
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

mod nv12;

const HEADER: usize = 24;
const BGRA: u32 = u32::from_be_bytes(*b"BGRA");
// Keep a short handoff runway between the shared-memory sampler and
// VideoToolbox. A single slot lets one encoder callback delay turn into a
// missed emulator publication. These bounds cover a few refreshes while
// keeping capture latency predictable and memory usage finite.
// VideoToolbox can occasionally hold a callback for 100–180 ms while the
// shared-memory producer continues at 60 Hz. Keep enough independent buffers
// to absorb that bounded media-engine jitter without stopping publication
// sampling, while remaining finite so latency cannot grow without limit.
const FRAME_QUEUE_CAPACITY: usize = 12;
const OUTPUT_QUEUE_CAPACITY: usize = FRAME_QUEUE_CAPACITY * 2;
const PIXEL_POOL_CAPACITY: usize = FRAME_QUEUE_CAPACITY + 2;

struct Surface {
    base: *mut u8,
    size: usize,
    width: usize,
    height: usize,
}

fn mapped_size(width: usize, height: usize) -> Result<usize> {
    ensure!((2..=8192).contains(&width) && (2..=8192).contains(&height));
    ensure!(width % 2 == 0 && height % 2 == 0 && width * height <= 4096 * 2160);
    Ok(HEADER + width * height * 4)
}

impl Surface {
    fn open(port: u16, width: usize, height: usize) -> Result<Option<Self>> {
        let size = mapped_size(width, height)?;
        let name = CString::new(format!("videmulator{port}"))?;
        // SAFETY: the derived name is NUL-terminated, the descriptor stays
        // open through mmap and we never map more than its validated length.
        unsafe {
            let raw = libc::shm_open(name.as_ptr(), libc::O_RDONLY, 0);
            if raw < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::NotFound {
                    return Ok(None);
                }
                return Err(err.into());
            }
            let fd = OwnedFd::from_raw_fd(raw);
            let mut info = std::mem::zeroed();
            ensure!(libc::fstat(fd.as_raw_fd(), &mut info) == 0);
            ensure!(info.st_uid == libc::geteuid() && info.st_mode & 0o077 == 0);
            ensure!((size as i64..size as i64 + 65536).contains(&info.st_size));
            let base = libc::mmap(
                ptr::null_mut(),
                size,
                libc::PROT_READ,
                libc::MAP_SHARED,
                fd.as_raw_fd(),
                0,
            );
            ensure!(base != libc::MAP_FAILED);
            Ok(Some(Self {
                base: base.cast(),
                size,
                width,
                height,
            }))
        }
    }

    fn stamp(&self) -> Result<(u32, u64)> {
        // SAFETY: this read-only mapping includes the aligned 24-byte
        // little-endian emulator header. Never expose a slice of live pixels.
        unsafe {
            let words = self.base.cast::<u32>();
            let width = words.read_volatile();
            let height = words.add(1).read_volatile();
            let fps = words.add(2).read_volatile();
            ensure!(width as usize == self.width && height as usize == self.height && fps == 60);
            let seq = words.add(3).read_volatile();
            let timestamp = words.add(4).cast::<u64>().read_volatile();
            Ok((seq, timestamp))
        }
    }

    fn copy(&self, pixel: &CVPixelBuffer) -> Result<()> {
        let mut guard = pixel.lock_read_write().map_err(|_| anyhow::anyhow!("pixel lock"))?;
        let stride = guard.bytes_per_row();
        let bytes = guard.as_slice_mut().context("pixel storage")?;
        let row = self.width * 4;
        ensure!(stride >= row && bytes.len() >= stride * self.height);
        // SAFETY: the producer owns the mapped pages. Copy into an independent
        // locked pool buffer, including only active pixels, then recheck the
        // producer stamp before handing that buffer to VideoToolbox.
        unsafe {
            let src = self.base.add(HEADER);
            if stride == row {
                libc::memcpy(bytes.as_mut_ptr().cast(), src.cast(), row * self.height);
            } else {
                for y in 0..self.height {
                    libc::memcpy(bytes.as_mut_ptr().add(y * stride).cast(), src.add(y * row).cast(), row);
                }
            }
        }
        Ok(())
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        // SAFETY: this is the sole owner of the mapping, never the shm object.
        unsafe {
            libc::munmap(self.base.cast(), self.size);
        }
    }
}

/// Keep the emulator's mutable shared memory out of asynchronous encoder
/// work. Use one pool for the stream, falling back once if Core Video or
/// Accelerate cannot supply a compatible bi-planar buffer.
struct FramePool {
    buffers: CVPixelBufferPool,
    converter: Option<nv12::Converter>,
    last_overwrite: Option<Instant>,
}

impl FramePool {
    fn new(source: &Surface) -> Result<Self> {
        // Prefer pooled video-range NV12 for the emulator preview. The
        // conversion costs a small amount of CPU, but it shortens the
        // VideoToolbox callback and keeps the 60 Hz path closer to the source
        // cadence. BGRA remains the compatibility fallback for systems that
        // cannot create the Accelerate converter or a bi-planar pool.
        Self::nv12(source).or_else(|_| Self::bgra(source))
    }

    fn bgra(source: &Surface) -> Result<Self> {
        let buffers = CVPixelBufferPool::create(source.width, source.height, BGRA, PIXEL_POOL_CAPACITY)
            .map_err(|_| anyhow::anyhow!("pixel pool"))?;
        Ok(Self {
            buffers,
            converter: None,
            last_overwrite: None,
        })
    }

    fn nv12(source: &Surface) -> Result<Self> {
        let converter = nv12::Converter::new()?;
        let buffers = CVPixelBufferPool::create(source.width, source.height, nv12::FORMAT, PIXEL_POOL_CAPACITY)
            .map_err(|_| anyhow::anyhow!("pixel pool"))?;
        Ok(Self {
            buffers,
            converter: Some(converter),
            last_overwrite: None,
        })
    }

    fn capture(&mut self, source: &Surface) -> Result<CVPixelBuffer> {
        match self.fill(source) {
            Err(_) if self.converter.is_some() => {
                *self = Self::bgra(source)?;
                self.fill(source)
            }
            Err(_) => {
                *self = Self::nv12(source)?;
                self.fill(source)
            }
            result => result,
        }
    }

    // Keep CPU available to the guest in steady state. If the producer
    // overtook a conversion, let Accelerate tile the next second of work.
    // A pause consumes the same window without a timer or a background job.
    fn allow_tiling(&self, now: Instant) -> bool {
        self.last_overwrite
            .is_some_and(|last| now.duration_since(last) < Duration::from_secs(1))
    }

    fn fill(&self, source: &Surface) -> Result<CVPixelBuffer> {
        let pixel = self
            .buffers
            .create_pixel_buffer()
            .map_err(|_| anyhow::anyhow!("pixel buffer"))?;
        match &self.converter {
            Some(converter) => converter.convert(source, &pixel, self.allow_tiling(Instant::now()))?,
            None => source.copy(&pixel)?,
        }
        Ok(pixel)
    }
}

fn write_packet(out: &mut impl Write, data: &[u8], key: bool, timestamp: u64) -> Result<()> {
    // NATIVE_VIDEO_TYPE v1. The Host supplies the current display rotation.
    let mut header = [0u8; 16];
    header[..4].copy_from_slice(&u32::try_from(data.len())?.to_be_bytes());
    header[4] = u8::from(key);
    header[8..].copy_from_slice(&timestamp.to_be_bytes());
    let mut parts = &mut [IoSlice::new(&header), IoSlice::new(data)][..];
    while !parts.is_empty() {
        match out.write_vectored(parts) {
            Ok(0) => return Err(io::Error::from(io::ErrorKind::WriteZero).into()),
            Ok(n) => IoSlice::advance_slices(&mut parts, n),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

fn write_units(mut rx: mpsc::Receiver<EncodedUnit>, trace: Option<Arc<super::PipelineTrace>>) -> Result<()> {
    // This child owns the binary stdout stream. Bypass stdout's line buffer
    // so a newline in H.264 can't split a packet or leave its tail buffered.
    let mut out = std::fs::File::from(io::stdout().as_fd().try_clone_to_owned()?);
    while let Some(unit) = rx.blocking_recv() {
        let started = Instant::now();
        if let Some(trace) = &trace {
            trace.record(9, unit.capture_ts_us, unit.data.len() as u64);
        }
        write_packet(&mut out, &unit.data, unit.is_keyframe, unit.capture_ts_us)?;
        if let Some(trace) = &trace {
            trace.record(10, unit.capture_ts_us, started.elapsed().as_micros() as u64);
        }
    }
    Ok(())
}

const ACTIVE_POLL: Duration = Duration::from_micros(850);
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(1);

// VideoFrameSharer writes the pixels, frame number and timestamp in that
// order. Seeing just one header field change can expose the next picture
// with the previous timestamp. The counter can wrap.
fn new_publication(last: (u32, u64), next: (u32, u64)) -> bool {
    next.1 != 0 && next.0 != last.0 && next.1 != last.1
}

// A delayed reader can see two normally spaced publications in quick
// succession. Only predict the next update if both intervals look regular.
fn regular_motion(previous_us: u64, next_us: u64, observed: Duration) -> bool {
    let regular = Duration::from_millis(13)..=Duration::from_millis(20);
    previous_us != 0
        && regular.contains(&Duration::from_micros(next_us.saturating_sub(previous_us)))
        && regular.contains(&observed)
}

fn poll_interval(elapsed: Duration, paced: bool) -> Duration {
    match elapsed.as_micros() {
        80_000.. => Duration::from_millis(5),
        // Charge conversion time against the early wait. Save wakeups for
        // the window around the expected 16.67 ms publication.
        us @ 0..10_000 if paced => Duration::from_micros(11_000 - us as u64),
        10_000..14_500 if paced => ACTIVE_POLL,
        14_500..18_000 if paced => Duration::from_micros(200),
        0..20_000 => Duration::from_micros(400),
        // A late update can be overwritten at the next 60 Hz boundary.
        // Check more often only until that second boundary has passed.
        20_000..34_000 if paced => Duration::from_micros(180),
        _ => ACTIVE_POLL,
    }
}

enum Capture {
    Picture {
        pixel: CVPixelBuffer,
        capture_ts_us: u64,
        key: bool,
    },
    RepeatKeyframe(u64),
    Heartbeat(u64),
}

impl Capture {
    // A new emulator timestamp can still carry the previous pixels. Compare
    // the owned buffers on the submission thread, never the live mapping or
    // encoded deltas. A joining viewer or recovery always gets its keyframe.
    fn distinct(self, previous: &mut Option<CVPixelBuffer>, quiet: Duration) -> Option<Self> {
        if let Self::Picture {
            ref pixel,
            capture_ts_us,
            key,
        } = self
        {
            if !key
                && previous
                    .as_ref()
                    .is_some_and(|last| super::unchanged::same_pixels(last, pixel, nv12::FORMAT))
            {
                return (quiet >= HEARTBEAT_INTERVAL).then_some(Self::Heartbeat(capture_ts_us));
            }
            *previous = Some(pixel.clone());
        }
        Some(self)
    }
}

struct Submission {
    capture: Capture,
    output: mpsc::OwnedPermit<EncodedUnit>,
}

// Reserve the writer slot before conversion and keep it through the asynchronous
// VideoToolbox callback. Otherwise a full pipe can drop the final reference
// picture, leaving a static screen with only heartbeats to trigger recovery.
struct FrameQueue {
    frames: mpsc::Sender<Submission>,
    output: mpsc::Sender<EncodedUnit>,
}

impl FrameQueue {
    fn new(output: mpsc::Sender<EncodedUnit>) -> (Self, mpsc::Receiver<Submission>) {
        let (frames, pending) = mpsc::channel(FRAME_QUEUE_CAPACITY);
        (Self { frames, output }, pending)
    }

    fn try_reserve(&self) -> Result<Option<impl FnOnce(Capture) + '_>> {
        use mpsc::error::TrySendError::{Closed, Full};
        let frame = match self.frames.try_reserve() {
            Ok(slot) => slot,
            Err(Full(_)) => return Ok(None),
            Err(Closed(_)) => anyhow::bail!("encoder stopped"),
        };
        let output = match self.output.clone().try_reserve_owned() {
            Ok(slot) => slot,
            Err(Full(_)) => return Ok(None),
            Err(Closed(_)) => anyhow::bail!("writer stopped"),
        };
        Ok(Some(move |capture| frame.send(Submission { capture, output })))
    }
}

fn encode_frames(encoder: VtEncoder, mut pending: mpsc::Receiver<Submission>) -> Result<()> {
    let mut pts = 0u64;
    let mut previous = None;
    let mut last_output = Instant::now();
    while let Some(Submission { capture, output }) = pending.blocking_recv() {
        let Some(capture) = capture.distinct(&mut previous, last_output.elapsed()) else {
            continue;
        };
        last_output = Instant::now();
        let (pixel, capture_ts_us, key) = match capture {
            Capture::Picture {
                pixel,
                capture_ts_us,
                key,
            } => (pixel, capture_ts_us, key),
            Capture::RepeatKeyframe(capture_ts_us) => {
                // The channel orders this request after the last complete
                // picture, even if its submission was still pending.
                let pixel = previous.clone().context("keyframe before first picture")?;
                (pixel, capture_ts_us, true)
            }
            // Heartbeats take the same route as frames. Neither a blocked
            // encoder nor a blocked writer should look like a healthy idle screen.
            Capture::Heartbeat(capture_ts_us) => {
                // Complete the final delta before reporting an idle screen.
                encoder.flush();
                output.send(EncodedUnit {
                    codec: EncodedCodec::H264AnnexB,
                    data: Vec::new(),
                    width: 0,
                    height: 0,
                    is_keyframe: false,
                    is_config_change: false,
                    is_roi: false,
                    encode_us: 0,
                    capture_ts_us,
                    geometry_epoch: 1,
                });
                continue;
            }
        };
        // A keyframe requested on a static picture keeps the real
        // capture time, but VideoToolbox needs strictly increasing PTS.
        pts = capture_ts_us.max(pts + 1);
        encoder.encode(
            pixel.as_ptr(),
            pts,
            16_667,
            key,
            PendingFrameMeta {
                output_slot: Some(output),
                width: encoder.width as u16,
                height: encoder.height as u16,
                capture_ts_us,
                geometry_epoch: 1,
                is_config_change: false,
                submitted_at: Instant::now(),
            },
        )?;
        // Some encoders buffer even a forced keyframe until the next input.
        // The first picture or an idle refresh may be the only submission.
        // Keep consecutive motion frames asynchronous.
        if key {
            encoder.flush();
        }
    }
    encoder.flush();
    Ok(())
}

// Between publications the producer may already be replacing pixels.
// Serve a joining viewer from the encoder's owned buffer instead of
// reading that mapping again. A full queue must preserve the request.
fn queue_idle(frames: &FrameQueue, pipeline: &PipelineState, last_ts_us: u64, heartbeat_due: bool) -> bool {
    if last_ts_us == 0 || !(heartbeat_due || pipeline.force_idr.load(Ordering::Acquire)) {
        return false;
    }
    let Ok(Some(send)) = frames.try_reserve() else {
        return false;
    };
    if pipeline.force_idr.swap(false, Ordering::AcqRel) {
        send(Capture::RepeatKeyframe(last_ts_us));
    } else {
        send(Capture::Heartbeat(last_ts_us));
    }
    true
}

// Reserve before touching pixels. Under sustained pressure leave the
// current publication in shared memory and sample afresh on the next poll.
fn queue_picture(
    frames: &FrameQueue,
    pool: &mut FramePool,
    surface: &Surface,
    stamp: (u32, u64),
    first: bool,
    pipeline: &PipelineState,
) -> Result<bool> {
    let Some(send) = frames.try_reserve()? else {
        pipeline.trace(12, stamp.1, 0);
        thread::sleep(ACTIVE_POLL);
        return Ok(false);
    };
    pipeline.trace(2, stamp.1, 0);
    let started = Instant::now();
    let pixel = pool.capture(surface)?;
    pipeline.trace(3, stamp.1, started.elapsed().as_micros() as u64);
    if surface.stamp()? != stamp {
        pipeline.trace(13, stamp.1, 0);
        pool.last_overwrite = Some(Instant::now());
        return Ok(false);
    }
    // Only consume a request once we can deliver an independent, stable buffer.
    let key = pipeline.force_idr.swap(false, Ordering::AcqRel) || first;
    send(Capture::Picture {
        pixel,
        capture_ts_us: stamp.1,
        key,
    });
    pipeline.trace(4, stamp.1, 0);
    Ok(true)
}

fn stream(surface: Surface) -> Result<()> {
    let _activity = VideoActivity::begin("Android emulator video capture");
    let (width, height) = (surface.width, surface.height);
    let mut pool = FramePool::new(&surface)?;
    let (tx, rx) = mpsc::channel(OUTPUT_QUEUE_CAPACITY);
    let session = super::pipeline_trace::TraceSession::from_env();
    let trace = session.as_ref().map(|session| session.trace.clone());
    let pipeline = Arc::new(PipelineState {
        trace: trace.clone(),
        ..PipelineState::default()
    });
    let bitrate = (width * height * 6).clamp(3_000_000, 24_000_000) as u32;
    let encoder = VtEncoder::new_with_speed_priority(
        width as u32,
        height as u32,
        EncodedCodec::H264AnnexB,
        bitrate,
        60,
        false,
        true,
        tx.clone(),
        pipeline.clone(),
    )?;
    let closed = Arc::new(AtomicBool::new(false));
    let done = closed.clone();
    let requests = pipeline.clone();
    let capture = thread::current();
    thread::spawn(move || {
        let mut input = std::io::stdin().lock();
        let mut byte = [0];
        while input.read_exact(&mut byte).is_ok() && byte[0] == b'K' {
            requests.force_idr.store(true, Ordering::Release);
            capture.unpark();
        }
        done.store(true, Ordering::Release);
        capture.unpark();
    });
    let writer_trace = trace.clone();
    let writer = thread::spawn(move || write_units(rx, writer_trace));
    // Even with VTCompressionSessionPrepareToEncodeFrames the first
    // submission can block for more than a refresh. Keep a few owned buffers
    // in flight so one callback hiccup does not make the sampler miss a
    // publication, while the fixed capacity keeps latency bounded.
    let (frames, pending) = FrameQueue::new(tx);
    let submitter = thread::spawn(move || encode_frames(encoder, pending));
    let mut last = (0, 0);
    let mut observed = (0, 0);
    let mut paced = false;
    let mut idle = Instant::now();
    let mut heartbeat = idle;
    while !closed.load(Ordering::Acquire) && !writer.is_finished() && !submitter.is_finished() {
        let stamp = surface.stamp()?;
        if stamp != observed {
            pipeline.trace(1, stamp.1, u64::from(stamp.0));
            observed = stamp;
        }
        if stamp.1 == 0 || (last.1 != 0 && !new_publication(last, stamp)) {
            let elapsed = idle.elapsed();
            let due = elapsed > HEARTBEAT_INTERVAL && heartbeat.elapsed() > HEARTBEAT_INTERVAL;
            if stamp.1 != 0 && queue_idle(&frames, &pipeline, last.1, due) {
                heartbeat = Instant::now();
            }
            let delay = poll_interval(elapsed, paced);
            if delay >= Duration::from_millis(1) && !pipeline.force_idr.load(Ordering::Acquire) {
                // This child owns its capture thread. A request arriving just
                // before park leaves a wake token. The flags remain authoritative
                // if requests coalesce or the wait returns spuriously.
                thread::park_timeout(delay);
            } else {
                // A pending keyframe can be waiting for a free queue slot.
                thread::sleep(delay.min(ACTIVE_POLL));
            }
            continue;
        }
        let seen = Instant::now();
        if queue_picture(&frames, &mut pool, &surface, stamp, last.1 == 0, &pipeline)? {
            paced = regular_motion(last.1, stamp.1, seen.duration_since(idle));
            last = stamp;
            idle = seen;
        }
    }
    drop(frames);
    let submit_result = submitter
        .join()
        .map_err(|_| anyhow::anyhow!("encoder thread panicked"))?;
    drop(pipeline);
    let writer_result = writer.join().map_err(|_| anyhow::anyhow!("writer thread panicked"))?;
    drop(session);
    submit_result?;
    writer_result
}

pub fn run_if_requested() -> Option<i32> {
    let mut args = std::env::args_os().skip(1);
    if args.next()? != "--android-emulator-video" {
        return None;
    }
    let mut run = || -> Result<i32> {
        let mut number =
            || -> Result<u16> { Ok(args.next().context("argument")?.to_str().context("number")?.parse()?) };
        let (port, width, height) = (number()?, number()?, number()?);
        ensure!(port >= 1024 && args.next().is_none());
        let Some(surface) = Surface::open(port, width.into(), height.into())? else {
            return Ok(3); // Only the Host may request creation through a verified AVD console.
        };
        // The emulator can leave its named mapping behind after a shutdown.
        // A reused console port must never reveal the previous AVD's pixels.
        // Require a publication observed during this attachment, even when
        // the owner, size, format and last timestamp all look reasonable.
        let initial = surface.stamp()?;
        let start = Instant::now();
        loop {
            thread::sleep(Duration::from_millis(2));
            let next = surface.stamp()?;
            if new_publication(initial, next) {
                break;
            }
            if start.elapsed() >= Duration::from_millis(450) {
                return Ok(4);
            }
        }
        stream(surface)?;
        Ok(0)
    };
    Some(run().unwrap_or(1))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn emulator_writes_binary_packets_and_heartbeats_across_short_writes() -> Result<()> {
        struct ShortWriter(Vec<u8>);
        impl Write for ShortWriter {
            fn write(&mut self, data: &[u8]) -> io::Result<usize> {
                let n = data.len().min(5);
                self.0.extend_from_slice(&data[..n]);
                Ok(n)
            }
            fn flush(&mut self) -> io::Result<()> {
                unreachable!()
            }
        }
        let mut out = ShortWriter(Vec::new());
        write_packet(&mut out, b"\n\0\xff\n\x01\x02", true, 123)?;
        write_packet(&mut out, &[], false, 456)?;
        assert_eq!(&out.0[..8], &[0, 0, 0, 6, 1, 0, 0, 0]);
        assert_eq!(&out.0[8..16], &123u64.to_be_bytes());
        assert_eq!(&out.0[16..22], b"\n\0\xff\n\x01\x02");
        assert_eq!(&out.0[22..30], &[0; 8]);
        assert_eq!(&out.0[30..], &456u64.to_be_bytes());
        Ok(())
    }

    #[test]
    fn emulator_capture_follows_cadence_then_backs_off() {
        let delay = |ms, paced| poll_interval(Duration::from_millis(ms), paced);
        assert!(delay(3, true) > ACTIVE_POLL);
        assert!(delay(3, false) < ACTIVE_POLL);
        assert!(delay(16, true) < ACTIVE_POLL);
        assert_eq!(delay(20, false), ACTIVE_POLL);
        assert_eq!(delay(34, true), ACTIVE_POLL);
        assert_eq!(delay(80, false), Duration::from_millis(5));
    }

    #[test]
    fn emulator_predicts_only_regular_source_and_reader_intervals() {
        let regular = |prev, next, observed| regular_motion(prev, next, Duration::from_micros(observed));
        assert!(regular(100_000, 116_667, 16_100));
        assert!(!regular(0, 16_667, 16_100));
        assert!(!regular(100_000, 99_000, 16_100));
        assert!(!regular(100_000, 133_333, 16_100));
        assert!(!regular(100_000, 116_667, 2_000));
        assert!(!regular(100_000, 116_667, 24_000));
    }

    #[test]
    fn emulator_spends_early_wait_on_conversion_then_samples_near_publication() {
        let delay = |us| poll_interval(Duration::from_micros(us), true);
        for us in [0, 2_500, 8_800, 9_999] {
            assert_eq!(Duration::from_micros(us) + delay(us), Duration::from_millis(11));
        }
        assert_eq!(delay(10_000), ACTIVE_POLL);
        assert_eq!(delay(14_499), ACTIVE_POLL);
        assert_eq!(delay(14_500), Duration::from_micros(200));
        assert_eq!(delay(17_999), Duration::from_micros(200));
        assert_eq!(delay(18_000), Duration::from_micros(400));
        assert_eq!(
            poll_interval(Duration::from_millis(2), false),
            Duration::from_micros(400)
        );
    }

    #[test]
    fn emulator_only_accelerates_a_late_update_after_regular_motion() {
        let delay = |us, paced| poll_interval(Duration::from_micros(us), paced);
        let regular = delay(19_999, true);
        assert_eq!(regular, delay(19_999, false));
        for us in [20_000, 33_333, 33_999] {
            assert!(delay(us, true) < regular);
            assert_eq!(delay(us, false), ACTIVE_POLL);
        }
        for paced in [true, false] {
            assert_eq!(delay(34_000, paced), ACTIVE_POLL);
            assert_eq!(delay(79_999, paced), ACTIVE_POLL);
            assert_eq!(delay(80_000, paced), Duration::from_millis(5));
        }
    }

    #[test]
    fn emulator_waits_for_both_publication_fields_and_accepts_counter_wrap() {
        let last = (u32::MAX, 17);
        assert!(!new_publication(last, last));
        assert!(!new_publication(last, (0, 17)));
        assert!(!new_publication(last, (u32::MAX, 34)));
        assert!(!new_publication(last, (0, 0)));
        assert!(new_publication(last, (0, 34)));
        assert!(new_publication(last, (2, 68)));
    }

    #[test]
    fn emulator_replays_only_an_owned_picture_and_keeps_requests_behind_a_full_queue() {
        let (output, _rx) = mpsc::channel(OUTPUT_QUEUE_CAPACITY);
        let (frames, mut pending) = FrameQueue::new(output);
        let pipeline = PipelineState::default();
        pipeline.force_idr.store(true, Ordering::Release);
        assert!(!queue_idle(&frames, &pipeline, 0, true));
        assert!(pipeline.force_idr.load(Ordering::Acquire));
        for index in 0..FRAME_QUEUE_CAPACITY {
            frames.try_reserve().unwrap().unwrap()(Capture::Heartbeat(17 + index as u64));
        }
        assert!(!queue_idle(&frames, &pipeline, 34, true));
        assert!(pipeline.force_idr.load(Ordering::Acquire));
        assert!(matches!(
            pending.try_recv().map(|s| s.capture),
            Ok(Capture::Heartbeat(17))
        ));
        assert!(matches!(
            pending.try_recv().map(|s| s.capture),
            Ok(Capture::Heartbeat(18))
        ));
        assert!(matches!(
            pending.try_recv().map(|s| s.capture),
            Ok(Capture::Heartbeat(19))
        ));
        for timestamp in 20..17 + FRAME_QUEUE_CAPACITY as u64 {
            assert!(matches!(
                pending.try_recv().map(|s| s.capture),
                Ok(Capture::Heartbeat(value)) if value == timestamp
            ));
        }
        assert!(queue_idle(&frames, &pipeline, 34, true));
        assert!(matches!(
            pending.try_recv().map(|s| s.capture),
            Ok(Capture::RepeatKeyframe(34))
        ));
        assert!(!pipeline.force_idr.load(Ordering::Acquire));
        assert!(!queue_idle(&frames, &pipeline, 34, false));
        assert!(queue_idle(&frames, &pipeline, 34, true));
        assert!(matches!(
            pending.try_recv().map(|s| s.capture),
            Ok(Capture::Heartbeat(34))
        ));
    }

    #[test]
    fn emulator_output_pressure_preserves_the_last_picture_and_refresh() -> Result<()> {
        let (tx, mut rx) = mpsc::channel(1);
        let pipeline = Arc::new(PipelineState::default());
        let encoder = VtEncoder::new_with_speed_priority(
            320,
            240,
            EncodedCodec::H264AnnexB,
            1_500_000,
            60,
            false,
            true,
            tx.clone(),
            pipeline.clone(),
        )?;
        let (frames, pending) = FrameQueue::new(tx);
        let worker = thread::spawn(move || encode_frames(encoder, pending));
        let picture = |timestamp, key| -> Result<()> {
            let pixel = CVPixelBuffer::create(320, 240, nv12::FORMAT).map_err(|_| anyhow::anyhow!("pixel"))?;
            frames.try_reserve()?.context("writer slot")?(Capture::Picture {
                pixel,
                capture_ts_us: timestamp,
                key,
            });
            Ok(())
        };

        // Capacity covers pending submission, asynchronous encoding and queued
        // output. Neither an idle heartbeat nor another picture can take it.
        picture(16_667, true)?;
        pipeline.force_idr.store(true, Ordering::Release);
        assert!(frames.try_reserve()?.is_none());
        assert!(!queue_idle(&frames, &pipeline, 16_667, true));
        assert!(pipeline.force_idr.load(Ordering::Acquire));
        let receive = |rx: &mut mpsc::Receiver<EncodedUnit>, stage: &str| -> Result<EncodedUnit> {
            let start = Instant::now();
            loop {
                if let Ok(unit) = rx.try_recv() {
                    return Ok(unit);
                }
                ensure!(start.elapsed() < Duration::from_secs(3), "missing {stage}");
                thread::sleep(Duration::from_millis(1));
            }
        };
        let first = receive(&mut rx, "first keyframe")?;
        assert!(first.is_keyframe);
        assert_eq!(first.capture_ts_us, 16_667);
        picture(50_001, pipeline.force_idr.swap(false, Ordering::AcqRel))?;
        let last = receive(&mut rx, "keyframe after pressure")?;
        assert!(last.is_keyframe);
        assert_eq!(last.capture_ts_us, 50_001);
        pipeline.force_idr.store(true, Ordering::Release);
        assert!(queue_idle(&frames, &pipeline, 50_001, false));
        let refresh = receive(&mut rx, "idle refresh")?;
        assert!(refresh.is_keyframe);
        assert_eq!(refresh.capture_ts_us, last.capture_ts_us);
        assert!(!refresh.data.is_empty());
        assert!(queue_idle(&frames, &pipeline, 50_001, true));
        assert!(receive(&mut rx, "heartbeat")?.data.is_empty());
        drop(frames);
        worker.join().unwrap()?;
        Ok(())
    }

    #[test]
    fn emulator_releases_unused_output_slots_and_detects_a_closed_writer() -> Result<()> {
        let (tx, rx) = mpsc::channel(1);
        let (frames, mut pending) = FrameQueue::new(tx);
        drop(frames.try_reserve()?.unwrap());
        frames.try_reserve()?.unwrap()(Capture::Heartbeat(17));
        let held = pending.try_recv()?;
        assert!(frames.try_reserve()?.is_none());
        drop(held);
        assert!(frames.try_reserve()?.is_some());
        drop(rx);
        assert!(frames.try_reserve().is_err());
        Ok(())
    }

    #[test]
    fn emulator_keeps_key_requests_across_pressure_and_overwritten_pixels() -> Result<()> {
        // The backing storage is aligned for the volatile 64-bit timestamp.
        // ManuallyDrop leaves the allocation with the Vec.
        let (width, height) = (64, 64);
        let size = mapped_size(width, height)?;
        let mut bytes = vec![0u64; size / 8];
        bytes[0] = width as u64 | ((height as u64) << 32);
        bytes[1] = 60 | (1 << 32);
        bytes[2] = 16_667;
        let surface = std::mem::ManuallyDrop::new(Surface {
            base: bytes.as_mut_ptr().cast(),
            size,
            width,
            height,
        });
        let mut pool = FramePool::new(&surface)?;
        let pipeline = PipelineState::default();
        let (output, _rx) = mpsc::channel(OUTPUT_QUEUE_CAPACITY);
        let (frames, mut pending) = FrameQueue::new(output);
        let first = surface.stamp()?;
        assert!(queue_picture(&frames, &mut pool, &surface, first, true, &pipeline)?);
        pipeline.force_idr.store(true, Ordering::Release);
        for index in 0..FRAME_QUEUE_CAPACITY - 1 {
            frames.try_reserve()?.context("pressure slot")?(Capture::Heartbeat(20 + index as u64));
        }
        assert!(!queue_picture(&frames, &mut pool, &surface, first, false, &pipeline)?);
        assert!(!pool.allow_tiling(Instant::now()));
        assert!(matches!(
            pending.try_recv().map(|s| s.capture),
            Ok(Capture::Picture {
                capture_ts_us: 16_667,
                key: true,
                ..
            })
        ));
        while pending.try_recv().is_ok() {}
        bytes[1] = 60 | (2 << 32);
        bytes[2] = 33_333;
        assert!(!queue_picture(&frames, &mut pool, &surface, first, false, &pipeline)?);
        let missed = pool.last_overwrite.unwrap();
        assert!(pool.allow_tiling(missed));
        assert!(!pool.allow_tiling(missed + Duration::from_secs(1)));
        assert!(pending.is_empty());
        assert!(pipeline.force_idr.load(Ordering::Acquire));
        let latest = surface.stamp()?;
        assert!(queue_picture(&frames, &mut pool, &surface, latest, false, &pipeline)?);
        assert!(matches!(
            pending.try_recv().map(|s| s.capture),
            Ok(Capture::Picture {
                capture_ts_us: 33_333,
                key: true,
                ..
            })
        ));
        assert!(!pipeline.force_idr.load(Ordering::Acquire));
        assert!(queue_picture(&frames, &mut pool, &surface, latest, false, &pipeline)?);
        assert!(matches!(
            pending.try_recv().map(|s| s.capture),
            Ok(Capture::Picture { key: false, .. })
        ));
        drop(pending);
        assert!(queue_picture(&frames, &mut pool, &surface, latest, false, &pipeline).is_err());
        Ok(())
    }

    #[test]
    fn emulator_only_skips_unchanged_pixels_between_keyframes() -> Result<()> {
        let (width, height) = (66, 48);
        let size = mapped_size(width, height)?;
        let mut bytes = vec![0; size];
        let surface = std::mem::ManuallyDrop::new(Surface {
            base: bytes.as_mut_ptr(),
            size,
            width,
            height,
        });
        for format in [nv12::FORMAT, BGRA] {
            let mut pool = if format == BGRA {
                FramePool::bgra(&surface)?
            } else {
                FramePool::nv12(&surface)?
            };
            let mut previous = None;
            let mut next = |key, time, quiet| -> Result<Option<Capture>> {
                let pixel = pool.capture(&surface)?;
                assert_eq!(pixel.pixel_format(), format);
                let frame = Capture::Picture {
                    pixel,
                    key,
                    capture_ts_us: time,
                };
                Ok(frame.distinct(&mut previous, Duration::from_millis(quiet)))
            };
            assert!(matches!(next(true, 1, 0)?, Some(Capture::Picture { key: true, .. })));
            assert!(next(false, 2, 17)?.is_none());
            assert!(next(false, 3, 999)?.is_none());
            assert!(matches!(next(false, 4, 1000)?, Some(Capture::Heartbeat(4))));
            assert!(matches!(next(true, 4, 0)?, Some(Capture::Picture { key: true, .. })));
            assert!(next(false, 5, 17)?.is_none());
            bytes[size - 2] ^= 255;
            assert!(matches!(
                next(false, 6, 34)?,
                Some(Capture::Picture { capture_ts_us: 6, .. })
            ));
            assert!(next(false, 7, 17)?.is_none());
        }
        Ok(())
    }

    #[test]
    fn emulator_mapping_bounds() {
        assert_eq!(mapped_size(1080, 2400).unwrap(), 10_368_024);
        for size in [(0, 2400), (1081, 2400), (8192, 8192), (usize::MAX, 2)] {
            assert!(mapped_size(size.0, size.1).is_err());
        }
    }

    #[test]
    fn emulator_tiled_conversion_matches_serial_pixels() -> Result<()> {
        let (width, height) = (1080, 2400);
        let size = mapped_size(width, height)?;
        let mut bytes = vec![0u8; size];
        for (i, byte) in bytes[HEADER..].iter_mut().enumerate() {
            *byte = (i ^ (i >> 11)) as u8;
        }
        let surface = std::mem::ManuallyDrop::new(Surface {
            base: bytes.as_mut_ptr(),
            size,
            width,
            height,
        });
        let mut pool = FramePool::nv12(&surface)?;
        let serial = pool.capture(&surface)?;
        pool.last_overwrite = Some(Instant::now());
        let tiled = pool.capture(&surface)?;
        assert_eq!(serial.pixel_format(), nv12::FORMAT);
        assert_eq!(tiled.pixel_format(), nv12::FORMAT);
        assert!(super::super::unchanged::same_pixels(&serial, &tiled, nv12::FORMAT));
        Ok(())
    }

    #[test]
    fn emulator_nv12_preserves_channel_order_range_and_padded_rows() -> Result<()> {
        // Each color occupies two full rows. Width 66 exercises Core Video
        // padding at the end of each Y and CbCr row.
        let colors: [([u8; 4], [u8; 3]); 5] = [
            ([0, 0, 0, 255], [16, 128, 128]),
            ([255, 255, 255, 255], [235, 128, 128]),
            ([0, 0, 255, 255], [63, 102, 240]),
            ([0, 255, 0, 255], [173, 42, 26]),
            ([255, 0, 0, 255], [32, 240, 118]),
        ];
        let (width, height) = (66, colors.len() * 2);
        let size = mapped_size(width, height)?;
        let mut bytes = vec![0; size];
        for (rows, (bgra, _)) in bytes[HEADER..].chunks_exact_mut(width * 8).zip(colors) {
            for pixel in rows.chunks_exact_mut(4) {
                pixel.copy_from_slice(&bgra);
            }
        }
        // The Vec owns these pages. Never munmap them via Surface::drop.
        let surface = std::mem::ManuallyDrop::new(Surface {
            base: bytes.as_mut_ptr(),
            size,
            width,
            height,
        });
        let mut pool = FramePool::nv12(&surface)?;
        let pixel = pool.capture(&surface)?;
        assert_eq!(pixel.pixel_format(), nv12::FORMAT);
        let lock = pixel.lock_read_only().unwrap();
        for (i, (_, [y, cb, cr])) in colors.iter().copied().enumerate() {
            for row in [2 * i, 2 * i + 1] {
                assert!(lock.plane_row(0, row).unwrap()[..width]
                    .iter()
                    .all(|v| v.abs_diff(y) <= 1));
            }
            for pair in lock.plane_row(1, i).unwrap()[..width].chunks_exact(2) {
                assert!(
                    pair[0].abs_diff(cb) <= 1 && pair[1].abs_diff(cr) <= 1,
                    "{pair:?} vs {cb}, {cr}"
                );
            }
        }
        Ok(())
    }

    #[test]
    fn emulator_default_pool_prefers_video_range_nv12() -> Result<()> {
        let (width, height) = (66, 8);
        let size = mapped_size(width, height)?;
        let mut bytes = vec![0; size];
        let words = bytes.as_mut_ptr().cast::<u32>();
        unsafe {
            words.write(width as u32);
            words.add(1).write(height as u32);
            words.add(2).write(60);
            words.add(3).write(1);
            words.add(4).cast::<u64>().write(16_667);
        }
        let surface = std::mem::ManuallyDrop::new(Surface {
            base: bytes.as_mut_ptr(),
            size,
            width,
            height,
        });
        let mut pool = FramePool::new(&surface)?;
        let pixel = pool.capture(&surface)?;
        assert_eq!(pixel.pixel_format(), nv12::FORMAT);
        assert!(pool.converter.is_some());
        Ok(())
    }

    #[test]
    fn emulator_falls_back_once_for_an_incompatible_conversion_target() -> Result<()> {
        let (width, height) = (66, 8);
        let size = mapped_size(width, height)?;
        let mut bytes = vec![0; size];
        bytes[size - 4..].copy_from_slice(&[1, 2, 3, 255]);
        let surface = std::mem::ManuallyDrop::new(Surface {
            base: bytes.as_mut_ptr(),
            size,
            width,
            height,
        });
        let mut pool = FramePool::bgra(&surface)?;
        pool.converter = Some(nv12::Converter::new()?);
        for _ in 0..2 {
            let pixel = pool.capture(&surface)?;
            assert!(pool.converter.is_none());
            assert_eq!(pixel.pixel_format(), BGRA);
            let lock = pixel.lock_read_only().unwrap();
            let end = (height - 1) * lock.bytes_per_row() + width * 4;
            assert_eq!(&lock.as_slice()[end - 4..end], &[1, 2, 3, 255]);
        }
        Ok(())
    }
}
