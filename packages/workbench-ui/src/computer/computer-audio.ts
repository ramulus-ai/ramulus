// Low-latency Web Audio PCM16 playback engine for ScreenCaptureKit system audio streams.
// Plays from a preallocated stereo ring buffer with short fades around underruns
// and resyncs. Buffer-source scheduling covers hosts without AudioWorklet support.
import type { ComputerAudioFrame } from "@ramulus/core";
import pcmWorkletUrl from "./computer-pcm-worklet.js?url&no-inline";

export interface ComputerAudioPlayer {
  unlock(): void;
  setEnabled(enabled: boolean): void;
  pushFrame(frame: ComputerAudioFrame): void;
  dispose(): void;
}

const MAX_LATENCY_SEC = 0.12;
const TARGET_LEAD_SEC = 0.025;
const FALLBACK_FADE_SAMPLES = 48;

const WORKLET_PROCESSOR_NAME = "ramulus-computer-pcm-ring";

export function createComputerAudioPlayer(): ComputerAudioPlayer {
  let ctx: AudioContext | null = null;
  let gain: GainNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let workletState: "idle" | "loading" | "ready" | "fallback" = "idle";
  let nextPlayAt = 0;
  let enabled = false;
  let disposed = false;
  const scheduled = new Set<AudioBufferSourceNode>();
  const clearScheduled = () => {
    for (const source of scheduled) {
      source.stop();
      source.disconnect();
    }
    scheduled.clear();
    nextPlayAt = 0;
  };

  const initWorklet = (ac: AudioContext, targetGain: GainNode) => {
    if (workletState !== "idle") return;
    if (typeof AudioWorkletNode === "undefined" || !ac.audioWorklet) {
      workletState = "fallback";
      return;
    }
    workletState = "loading";
    try {
      void ac.audioWorklet
        .addModule(pcmWorkletUrl)
        .then(() => {
          if (disposed || ctx !== ac) return;
          const node = new AudioWorkletNode(ac, WORKLET_PROCESSOR_NAME, {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            processorOptions: { targetLead: TARGET_LEAD_SEC, maxLatency: MAX_LATENCY_SEC },
          });
          node.onprocessorerror = () => {
            if (workletNode !== node) return;
            node.port.close();
            node.disconnect();
            workletNode = null;
            workletState = "fallback";
          };
          node.connect(targetGain);
          workletNode = node;
          workletState = "ready";
        })
        .catch(() => {
          if (workletState === "loading") workletState = "fallback";
        });
    } catch {
      workletState = "fallback";
    }
  };

  const ensureContext = (sampleRate = 48_000): AudioContext | null => {
    if (disposed || typeof globalThis.AudioContext === "undefined") return null;
    if (!ctx) {
      try {
        ctx = new globalThis.AudioContext({ sampleRate, latencyHint: "interactive" });
        gain = ctx.createGain();
        gain.gain.value = enabled ? 1 : 0;
        gain.connect(ctx.destination);
        initWorklet(ctx, gain);
      } catch {
        return null;
      }
    }
    return ctx;
  };

  return {
    unlock() {
      const ac = ensureContext();
      if (ac && ac.state === "suspended") {
        void ac.resume().catch(() => {});
      }
    },
    setEnabled(next) {
      enabled = next;
      if (enabled) {
        const ac = ensureContext();
        if (ac && ac.state === "suspended") {
          void ac.resume().catch(() => {});
        }
      }
      if (gain && ctx) {
        gain.gain.setTargetAtTime(enabled ? 1 : 0, ctx.currentTime, 0.008);
      }
      if (!enabled) {
        clearScheduled();
        workletNode?.port.postMessage({ type: "reset" });
        if (ctx && ctx.state === "running") {
          void ctx.suspend().catch(() => {});
        }
      }
    },
    pushFrame(frame) {
      if (disposed || !enabled) return;
      const sampleRate = frame.sampleRate || 48_000;
      const ac = ensureContext(sampleRate);
      if (!ac || !gain || ac.state !== "running") return;
      const channels = Math.max(1, Math.min(2, frame.channels || 2));
      const totalSamples = Math.floor(frame.pcm16.byteLength / 2);
      const framesPerChannel = Math.floor(totalSamples / channels);
      if (framesPerChannel <= 0) return;

      // Wait for the worklet to finish loading to avoid playing its first
      // packet over audio already scheduled on the fallback path.
      if (workletState === "loading") return;
      if (workletState === "ready" && workletNode && ac.sampleRate === sampleRate) {
        if (scheduled.size > 0) clearScheduled();
        const copy = frame.pcm16.slice().buffer;
        workletNode.port.postMessage({ type: "pcm", buffer: copy, byteOffset: 0, length: totalSamples, channels }, [
          copy,
        ]);
        return;
      }

      // The buffer source resamples when the capture rate differs from the output rate.
      const audioBuf = ac.createBuffer(channels, framesPerChannel, sampleRate);
      const view = new DataView(frame.pcm16.buffer, frame.pcm16.byteOffset, frame.pcm16.byteLength);
      const now = ac.currentTime;
      const resynced = nextPlayAt < now || nextPlayAt - now > MAX_LATENCY_SEC;
      const fadeLen = resynced ? Math.min(FALLBACK_FADE_SAMPLES, framesPerChannel) : 0;

      for (let ch = 0; ch < channels; ch++) {
        const out = audioBuf.getChannelData(ch);
        for (let i = 0; i < framesPerChannel; i++) {
          let s = view.getInt16((i * channels + ch) * 2, true) / 32768;
          if (fadeLen > 0 && i < fadeLen) {
            s *= i / fadeLen;
          }
          out[i] = s;
        }
      }

      if (resynced) {
        clearScheduled();
        nextPlayAt = now + TARGET_LEAD_SEC;
      }

      const src = ac.createBufferSource();
      src.buffer = audioBuf;
      src.connect(gain);
      src.onended = () => {
        if (scheduled.delete(src)) src.disconnect();
      };
      src.start(nextPlayAt);
      scheduled.add(src);
      nextPlayAt += audioBuf.duration;
    },
    dispose() {
      disposed = true;
      enabled = false;
      clearScheduled();
      if (workletNode) {
        try {
          workletNode.port.close();
          workletNode.disconnect();
        } catch {
          // ignore
        }
        workletNode = null;
      }
      if (gain) {
        try {
          gain.disconnect();
        } catch {
          // ignore
        }
        gain = null;
      }
      if (ctx) {
        void ctx.close().catch(() => {});
        ctx = null;
      }
    },
  };
}
