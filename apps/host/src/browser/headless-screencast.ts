interface CaptureSize {
  maxWidth: number;
  maxHeight: number;
  quality?: number;
}

const FRAME_MS = 1_000 / 60;

// Share one capture per page. Reduce detail only during sustained encoding
// or network pressure and restore it when motion stops.
export function headlessScreencast(
  full: CaptureSize,
  start: (size: CaptureSize) => Promise<unknown>,
  stop: () => Promise<unknown>,
) {
  const scaled = (pixels: number, quality?: number): CaptureSize => {
    const scale = Math.min(1, Math.sqrt(pixels / (full.maxWidth * full.maxHeight)));
    return {
      maxWidth: Math.round(full.maxWidth * scale),
      maxHeight: Math.round(full.maxHeight * scale),
      ...(quality !== undefined && { quality }),
    };
  };
  const motion = scaled(1152 * 720);
  const remoteMotion = scaled(960 * 600, 64);
  const congested = scaled(768 * 480, 54);
  const pairedSize = (size: CaptureSize) => size === remoteMotion || size === congested;
  let last = -Infinity;
  let count = 0;
  let late = 0;
  let missed = 0;
  let wheels = 0;
  let lastWheel = -Infinity;
  let alignWheel = false;
  let deferEarly = false;
  let pendingWheel: (() => void) | undefined;
  let switching = false;
  let closed = false;
  let burstStart = 0;
  let burstBytes = 0;
  let blocked = 0;
  let stalls = 0;
  let remoteOnly = false;
  let current = full;
  let restore: ReturnType<typeof setTimeout> | undefined;

  const resize = async (size: CaptureSize) => {
    switching = true;
    clearTimeout(restore);
    restore = undefined;
    try {
      // CDP rejects a second start while a screencast is active. Never
      // restart a page whose last viewer left while the stop was in flight.
      await stop();
      if (closed) return;
      try {
        current = pairedSize(size) && !remoteOnly ? full : size;
        await start(current);
      } catch {
        current = full;
        if (!closed) await start(full);
        return;
      }
      if (current !== full && !closed) {
        restore = setTimeout(() => void resize(full), 400);
        restore.unref();
      }
    } catch {
      // A disconnected target is cleaned up by the driver.
    } finally {
      switching = false;
      // A local viewer may join during start(). Never re-enter a failed
      // restore on a target that has stopped accepting CDP commands.
      if (size !== full && !closed && !remoteOnly && pairedSize(current)) void resize(full);
    }
  };

  return {
    started: start(full),
    flushWheel() {
      pendingWheel?.();
    },
    wheel(send: () => Promise<unknown>, signal?: AbortSignal) {
      pendingWheel?.();
      if (closed || signal?.aborted) return Promise.reject(signal?.reason ?? new DOMException("Closed", "AbortError"));
      if (!remoteOnly || switching) return send();
      const now = Date.now();
      const gap = now - lastWheel;
      lastWheel = now;
      if (gap >= 80 || gap < 0) {
        alignWheel = false;
        deferEarly = false;
        wheels = 0;
      }
      wheels++;
      if (!alignWheel || gap > 25) return send();
      // Two wheel events near a compositor boundary can update the same
      // paint, leaving the next one empty. Only after repeated misses,
      // move boundary arrivals a few ms into the next refresh.
      const age = now - last;
      if (age < -FRAME_MS || age > 4 * FRAME_MS) return send();
      const phase = age - Math.floor(age / FRAME_MS) * FRAME_MS;
      // Hysteresis around the midpoint keeps one millisecond of jitter
      // from alternating immediate and deferred input on every refresh.
      deferEarly = phase >= (deferEarly ? 7 : 10);
      if (!deferEarly && phase >= 3) return send();
      const offset = deferEarly ? phase - FRAME_MS : phase;
      const delay = Math.min(12, Math.round(FRAME_MS / 4 - offset));
      return new Promise<unknown>((resolve, reject) => {
        const flush = () => {
          clearTimeout(timer);
          pendingWheel = undefined;
          signal?.removeEventListener("abort", flush);
          if (closed || signal?.aborted) reject(signal?.reason ?? new DOMException("Closed", "AbortError"));
          else resolve(send());
        };
        const timer = setTimeout(flush, delay);
        pendingWheel = flush;
        signal?.addEventListener("abort", flush, { once: true });
      });
    },
    setRemoteOnly(value: boolean) {
      if (value === remoteOnly) return;
      remoteOnly = value;
      alignWheel = false;
      deferEarly = false;
      count = blocked = stalls = 0;
      if (!value && !closed && !switching && pairedSize(current)) void resize(full);
    },
    backpressure() {
      if (!remoteOnly || closed || switching || current === congested) return;
      if (++blocked === 3) void resize(congested);
    },
    accept(timestamp: number, bytes = 0) {
      const gap = timestamp - last;
      // Concurrent JPEG encodes can finish out of order. Allow clock resets.
      if (gap < 0 && gap > -1_000) return false;
      last = timestamp;
      if (switching || closed) return true;
      const age = Date.now() - timestamp;
      if (gap >= 100 || gap < 0) {
        count = blocked = 0;
        alignWheel = false;
        deferEarly = false;
      }
      // A busy Host can take over 100 ms to deliver consecutive captures.
      // Distinguish that from an idle page by the age of the capture itself.
      if (gap >= 400 || gap < 0 || !remoteOnly || age < 50) stalls = 0;
      else if (++stalls === 3 && current !== congested) {
        void resize(congested);
        return true;
      }
      if (restore) {
        if (gap < 100 || stalls > 0) restore.refresh();
        // A bandwidth reduction may still leave too much work per frame.
        // Keep checking capture latency until the paired session catches up.
        if (!remoteOnly) return true;
      }
      if (!count) {
        burstStart = timestamp;
        burstBytes = late = missed = wheels = 0;
      }
      burstBytes += bytes;
      if (count && gap > 25 && gap < 100) missed++;
      if (age > FRAME_MS) late++;
      count++;
      // At half rate, twelve frames already take too long for the
      // bandwidth check. A swipe may slow capture partway through that
      // sample. Look for at least three more moves than capture intervals.
      if (
        remoteOnly &&
        count >= 7 &&
        count <= 12 &&
        missed >= 4 &&
        wheels >= count + 2 &&
        timestamp - burstStart < 300
      ) {
        alignWheel = true;
        count = 0;
        if (current.maxWidth > congested.maxWidth) void resize(congested);
        return true;
      }
      // A paired viewer can saturate the network long before Chrome is
      // overloaded. Measure sustained JPEG demand at 12 and 20 Mbit/s.
      // Never reduce a concurrent local viewer's detail for a remote peer.
      if (remoteOnly && current === full && count === 12) {
        const elapsed = timestamp - burstStart;
        const bytesPerMs = (burstBytes * 11) / (12 * Math.max(1, elapsed));
        if (elapsed < 300 && bytesPerMs > 1_500) {
          count = 0;
          void resize(bytesPerMs > 2_500 ? congested : remoteMotion);
        }
      } else if (count === 24) {
        // A slow animation alone or a single expensive paint is not overload.
        if (current !== congested && late >= 3 && missed >= 2 && missed < 20) {
          if (remoteOnly) void resize(congested);
          else if (motion.maxWidth < full.maxWidth) void resize(motion);
        }
        count = late = missed = 0;
      }
      return true;
    },
    close() {
      closed = true;
      pendingWheel?.();
      clearTimeout(restore);
      return stop().catch(() => {});
    },
  };
}
