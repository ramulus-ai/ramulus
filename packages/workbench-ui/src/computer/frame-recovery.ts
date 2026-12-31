const KEYFRAME_INTERVAL_MS = 8_000;
const KEYFRAME_GRACE_MS = 4_000;

// A connected media transport can still have no playable frames. Ask for a fresh
// keyframe and keep the target visible through the authorized session inspect API.
export function watchComputerFrames(options: {
  firstPreviewMs?: number;
  requestKeyframe(): void;
  /** Only challenge an active binary stream that can answer with a cached keyframe. */
  canProbePlayback?(): boolean;
  onStalled?(): void;
  refreshAfterInput?(): void;
  showPreview(signal: AbortSignal): Promise<void>;
  onError(error: unknown): boolean;
}) {
  let waiting = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextKeyframeAt = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let nextRefreshAt = 0;
  let capture: AbortController | undefined;
  let lastPaintAt = 0;
  let playbackTimer: ReturnType<typeof setTimeout> | undefined;
  let probing = false;
  let idlePaused = false;

  function resetPlaybackCheck() {
    clearTimeout(playbackTimer);
    playbackTimer = undefined;
    probing = false;
  }

  function watchPlayback() {
    if (waiting || idlePaused || document.hidden || !options.canProbePlayback?.()) return;
    lastPaintAt = performance.now();
    playbackTimer ??= setTimeout(checkPlayback, KEYFRAME_INTERVAL_MS);
  }

  // Static desktops legitimately send no pictures. Give the encoder time to
  // return a cached frame before pausing input or asking for a preview.
  function checkPlayback() {
    playbackTimer = undefined;
    if (waiting || document.hidden || !options.canProbePlayback?.()) {
      probing = false;
      return;
    }
    if (probing) {
      probing = false;
      waiting = true;
      failures = 0;
      nextKeyframeAt = performance.now() + KEYFRAME_INTERVAL_MS;
      cancelRefresh();
      options.onStalled?.();
      void preview();
      return;
    }
    const remaining = lastPaintAt + KEYFRAME_INTERVAL_MS - performance.now();
    if (remaining > 0) {
      playbackTimer = setTimeout(checkPlayback, remaining);
      return;
    }
    probing = true;
    playbackTimer = setTimeout(checkPlayback, KEYFRAME_GRACE_MS);
    options.requestKeyframe();
  }

  function cancelRefresh() {
    if (refreshTimer === undefined) return;
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
  }

  function cancel() {
    cancelRefresh();
    resetPlaybackCheck();
    clearTimeout(timer);
    capture?.abort();
    capture = undefined;
  }

  function failed(error: unknown) {
    failures++;
    if (options.onError(error) && failures <= 2) {
      timer = setTimeout(preview, 2_000 * failures);
    }
  }

  async function preview() {
    if (performance.now() >= nextKeyframeAt) {
      options.requestKeyframe();
      nextKeyframeAt = performance.now() + KEYFRAME_INTERVAL_MS;
    }
    const controller = new AbortController();
    capture = controller;
    const timeout = setTimeout(() => {
      if (capture !== controller) return;
      capture = undefined;
      controller.abort();
      failed(new DOMException("Timed out", "TimeoutError"));
    }, 8_000);
    try {
      await options.showPreview(controller.signal);
      if (capture === controller) {
        failures = 0;
        timer = setTimeout(preview, 1_000);
      }
    } catch (error) {
      if (capture === controller) failed(error);
    } finally {
      clearTimeout(timeout);
      if (capture === controller) capture = undefined;
    }
  }

  function schedule() {
    cancel();
    if (document.hidden) return;
    if (waiting) timer = setTimeout(preview, options.firstPreviewMs ?? 2_000);
    else watchPlayback();
  }

  document.addEventListener("visibilitychange", schedule);
  return {
    // A quiet window can stop producing video even though the socket is
    // healthy. Request one sharp frame only if no paint follows an action.
    // A burst shares one deadline, and a stationary pointer never polls.
    afterInput() {
      if (!options.refreshAfterInput || waiting || idlePaused || document.hidden || refreshTimer !== undefined) return;
      refreshTimer = setTimeout(
        () => {
          refreshTimer = undefined;
          if (waiting || document.hidden) return;
          nextRefreshAt = performance.now() + 1_000;
          options.refreshAfterInput?.();
        },
        Math.max(350, nextRefreshAt - performance.now()),
      );
    },
    wait() {
      if (waiting) return;
      waiting = true;
      nextKeyframeAt = 0;
      failures = 0;
      schedule();
    },
    setIdlePaused(paused: boolean) {
      if (idlePaused === paused) return;
      idlePaused = paused;
      if (paused) {
        cancelRefresh();
        resetPlaybackCheck();
      } else watchPlayback();
    },
    // Called on each real paint. Keep one timer off the hot frame path.
    painted() {
      const recovered = waiting;
      if (waiting) cancel();
      else cancelRefresh();
      waiting = false;
      // A quiet screen answered. Leave it alone until the next natural change.
      if (probing) resetPlaybackCheck();
      else watchPlayback();
      return recovered;
    },
    dispose() {
      waiting = false;
      cancel();
      document.removeEventListener("visibilitychange", schedule);
    },
  };
}
