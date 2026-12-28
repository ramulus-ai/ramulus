// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus

use super::super::studio::{ScreenClock, Tracks};
use super::queue::Queue;
use super::{blackout_generation, Interruption, Studio, Writer};
use anyhow::{anyhow, ensure, Result};
use screencapturekit::prelude::{CMSampleBuffer, SCStreamOutputType};
use screencapturekit::CVPixelBuffer;
use std::sync::mpsc;

// Both are owned, retained Core Foundation handles provided by the bindings.
// Never send a borrowed plane, AudioBufferList, raw pointer or unmasked image.
enum Sample {
    Video(CVPixelBuffer, f64, u64, Option<ScreenClock>),
    Audio(CMSampleBuffer, SCStreamOutputType, f64, u64),
}

struct Sink {
    writer: Writer,
    tracks: Tracks,
    first: Option<mpsc::Sender<Result<()>>>,
}

impl Sink {
    fn write(&mut self, sample: Sample) -> Result<()> {
        let result = objc2::rc::autoreleasepool(|_| match sample {
            Sample::Video(buffer, pts, generation, clock) => {
                // The first frame and its checkpoint share one FIFO entry.
                // Neither fsync may hold the capture lock or follow readiness.
                if let Some(clock) = clock {
                    clock.publish()?;
                }
                self.writer.push_queued(buffer, pts, generation)
            }
            Sample::Audio(sample, ty, origin, generation) => {
                ensure!(
                    generation == blackout_generation(),
                    "recording protection policy changed before audio write"
                );
                self.tracks.push(&sample, ty, origin)
            }
        });
        if result.is_err() {
            // A later mic callback or watchdog may be the first observer.
            // Anchor the end here and retain any more specific PCM failure.
            self.tracks.record_failure(Interruption::Screen);
        }
        // The producer rejects audio pre-roll. A ready sink has accepted
        // the first protected frame and written every required WAV header.
        if self.first.is_some() && (result.is_err() || self.tracks.ready()) {
            if let Some(tx) = self.first.take() {
                let _ = tx.send(result.as_ref().map(|_| ()).map_err(|err| anyhow!(err.to_string())));
            }
        }
        result
    }
}

pub(super) struct Output(Mode);

enum Mode {
    Inline(Writer),
    Queued(Queue<Sample, Sink>, Option<ScreenClock>),
}

impl Output {
    pub(super) fn inline(writer: Writer) -> Self {
        Self(Mode::Inline(writer))
    }

    pub(super) fn queued(writer: Writer, studio: &mut Option<Studio>, first: mpsc::Sender<Result<()>>) -> Result<Self> {
        let tracks = studio
            .as_mut()
            .map(|s| std::mem::take(&mut s.tracks))
            .unwrap_or_default();
        let sink = Sink {
            writer,
            tracks,
            first: Some(first),
        };
        Ok(Self(Mode::Queued(Queue::start(sink, Sink::write)?, None)))
    }

    pub(super) fn deferred(&self) -> bool {
        matches!(self.0, Mode::Queued(..))
    }

    pub(super) fn stage_clock(&mut self, clock: ScreenClock) -> Result<()> {
        match &mut self.0 {
            Mode::Inline(_) => clock.publish(),
            Mode::Queued(_, pending) => {
                *pending = Some(clock);
                Ok(())
            }
        }
    }

    pub(super) fn close(&mut self) {
        if let Mode::Queued(queue, _) = &mut self.0 {
            queue.close();
        }
    }

    pub(super) fn failure(&self) -> Option<String> {
        match &self.0 {
            Mode::Inline(_) => None,
            Mode::Queued(queue, _) => queue.failure(),
        }
    }

    pub(super) fn video(&mut self, buffer: CVPixelBuffer, pts: f64, generation: u64) -> Result<()> {
        match &mut self.0 {
            Mode::Inline(writer) => writer.push(buffer, pts),
            Mode::Queued(queue, clock) => {
                let bytes = buffer.data_size();
                ensure!(bytes > 0, "missing recording image size");
                queue.submit(Sample::Video(buffer, pts, generation, clock.take()), true, bytes)
            }
        }
    }

    pub(super) fn audio(
        &mut self,
        studio: &mut Studio,
        sample: CMSampleBuffer,
        ty: SCStreamOutputType,
        origin: f64,
    ) -> Result<()> {
        match &mut self.0 {
            Mode::Inline(_) => {
                studio.verify_scope()?;
                studio.tracks.push(&sample, ty, origin)
            }
            Mode::Queued(queue, _) => {
                let generation = blackout_generation();
                studio.verify_scope()?;
                let bytes = sample
                    .data_buffer()
                    .ok_or_else(|| anyhow!("missing recording audio data"))?
                    .data_length();
                queue.submit(Sample::Audio(sample, ty, origin, generation), false, bytes)
            }
        }
    }

    pub(super) fn drain(self, studio: &mut Option<Studio>) -> Result<(Writer, Option<String>)> {
        match self.0 {
            Mode::Inline(writer) => Ok((writer, None)),
            Mode::Queued(queue, _) => {
                let (sink, error) = queue.drain()?;
                if let Some(studio) = studio {
                    studio.tracks = sink.tracks;
                }
                Ok((sink.writer, error))
            }
        }
    }
}
