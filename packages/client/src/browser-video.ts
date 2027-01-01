import type { ViewerRefreshRate } from "@ramulus/core/viewer-timing";

// Allow the Host's 350 ms idle settle and a delayed final JPEG. An established
// track that silently stops decoding should not hold the canvas for seconds.
const VIDEO_STALL_MS = 600;
const SCROLL_STALL_MS = 180;
const SCROLL_GAP_MS = 100;

export interface BrowserVideoPlayback {
  track: MediaStreamTrack;
  width: number;
  height: number;
  signal: AbortSignal;
  presented(displayHz?: ViewerRefreshRate): void;
  failed(): void;
}

export function browserVideoReceiver(
  send: (message: unknown) => void,
  play: (playback: BrowserVideoPlayback) => void,
  accepted: () => void,
) {
  let current: {
    id: number;
    peer: RTCPeerConnection;
    lifetime: AbortController;
    playing: boolean;
    deadline: ReturnType<typeof setTimeout>;
    scrollConfirmed?: () => void;
  } | null = null;

  const close = () => {
    const state = current;
    if (!state) return;
    current = null;
    clearTimeout(state.deadline);
    state.lifetime.abort();
    state.peer.close();
  };

  const start = async (id: number, width: number, height: number) => {
    close();
    const lifetime = new AbortController();
    const failed = () => {
      if (lifetime.signal.aborted) return;
      close();
      send({ type: "rtc_failed", id });
    };
    try {
      const peer = new RTCPeerConnection({ iceServers: [] });
      current = { id, peer, lifetime, playing: false, deadline: setTimeout(failed, 4_000) };
      const { receiver } = peer.addTransceiver("video", { direction: "recvonly" });
      // The canvas already paces decoded frames. Allow the receiver to
      // minimize playout delay while still adapting to network jitter.
      try {
        if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = 0;
      } catch {
        // Some WebViews expose a read-only receiver setting.
      }
      peer.onconnectionstatechange = () => {
        if (["failed", "disconnected", "closed"].includes(peer.connectionState)) failed();
      };
      peer.ontrack = ({ track }) => {
        if (current?.peer !== peer || track.kind !== "video") return;
        track.addEventListener("ended", failed, { once: true, signal: lifetime.signal });
        let lastReport = -Infinity;
        let lastPaint = -Infinity;
        let lastScroll = -Infinity;
        let scrollingSince = 0;
        // Continuing Host confirmations let us detect frozen video before
        // the idle timeout. A single burst of queued receipts cannot do so.
        current.scrollConfirmed = () => {
          const now = performance.now();
          if (now - lastScroll > SCROLL_GAP_MS) scrollingSince = now;
          lastScroll = now;
          if (now - Math.max(lastPaint, scrollingSince) >= SCROLL_STALL_MS) failed();
        };
        const checkPlayback = () => {
          if (current?.peer !== peer) return;
          const remaining = VIDEO_STALL_MS - (performance.now() - lastPaint);
          if (remaining <= 0) return failed();
          current.deadline = setTimeout(checkPlayback, remaining);
        };
        const presented = (displayHz?: ViewerRefreshRate) => {
          if (!current || current.peer !== peer) return;
          lastPaint = performance.now();
          if (!current.playing) {
            current.playing = true;
            clearTimeout(current.deadline);
            current.deadline = setTimeout(checkPlayback, VIDEO_STALL_MS);
          }
          if (lastPaint - lastReport < 500) return;
          lastReport = lastPaint;
          accepted();
          send({ type: "rtc_playing", id, ...(displayHz && { displayHz }) });
        };
        try {
          play({ track, width, height, signal: lifetime.signal, presented, failed });
        } catch {
          failed();
        }
      };
      const offer = await peer.createOffer();
      if (lifetime.signal.aborted) return;
      await peer.setLocalDescription(offer);
      if (!lifetime.signal.aborted) send({ type: "rtc_offer", id, sdp: offer.sdp });
    } catch {
      failed();
    }
  };

  return {
    close,
    get playing() {
      return current?.playing === true;
    },
    scrollConfirmed() {
      if (current?.playing && !globalThis.document?.hidden) current.scrollConfirmed?.();
    },
    signal(message: { type: string; id: number; width?: number; height?: number; sdp?: string }) {
      const { id, width, height, sdp } = message;
      if (
        message.type === "rtc_start" &&
        Number.isSafeInteger(id) &&
        width &&
        height &&
        Number.isInteger(width) &&
        Number.isInteger(height) &&
        width > 0 &&
        height > 0 &&
        width < 32768 &&
        height < 32768
      ) {
        void start(id, width, height);
        return;
      }
      const state = current;
      if (!state || state.id !== id) return;
      if (message.type === "rtc_stop") close();
      if (message.type === "rtc_answer" && typeof sdp === "string" && sdp.length < 32_768) {
        void state.peer.setRemoteDescription({ type: "answer", sdp }).catch(() => {
          if (current !== state) return;
          close();
          send({ type: "rtc_failed", id });
        });
      }
    },
  };
}
