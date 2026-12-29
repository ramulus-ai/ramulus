import type { HostClient } from "@ramulus/client";
import type { CloudSttPresetId, VoiceTranscribeResult } from "@ramulus/core";
import type { PcmBlock } from "./audio-wav.ts";
import { BYTES_PER_MS, type IncrementalDictation } from "./incremental-dictation.ts";

// Keep the first request small enough for a caption to arrive during the first syllable,
// while avoiding a request for every short AudioWorklet callback.
export const CLOUD_LIVE_CHUNK_MS = 220;
export const CLOUD_LIVE_CHUNK_BYTES = CLOUD_LIVE_CHUNK_MS * BYTES_PER_MS;

export interface CloudLiveDictationOptions {
  client: HostClient;
  language: string;
  provider: CloudSttPresetId;
  model: string;
  show: (text: string) => void;
}

function createSessionId(): string | null {
  const randomUUID = globalThis.crypto?.randomUUID;
  if (typeof randomUUID !== "function") return null;
  return randomUUID.call(globalThis.crypto);
}

/**
 * Keeps one Cloud Realtime preview session open for a recording. PCM is sent in
 * fixed 220ms deltas from index zero, so the Host can overlap its upstream WS
 * handshake with the beginning of speech. The original WAV remains owned by
 * the caller for recovery when this session cannot finalize.
 */
export function startCloudLiveDictation(options: CloudLiveDictationOptions): IncrementalDictation | null {
  const send = options.client.previewVoiceDictation;
  const discard = options.client.discardVoicePreview;
  const session = createSessionId();
  if (!send || !session) return null;

  const controller = new AbortController();
  const { signal } = controller;
  let buffer = new Uint8Array(0);
  let nextIndex = 0;
  let failed = false;
  let finished = false;
  let finishPromise: Promise<VoiceTranscribeResult | null> | null = null;
  let finalResponse = "";
  const startedAt = Date.now();
  let queue: Promise<void> = Promise.resolve();

  const enqueue = (pcm: Uint8Array, final: boolean) => {
    const index = nextIndex++;
    queue = queue
      .then(async () => {
        if (failed || signal.aborted) return;
        const text = (await send({ session, index, pcm, final }, signal)).trim();
        if (signal.aborted) return;
        if (text) {
          if (final) finalResponse = text;
          options.show(text);
        }
      })
      .catch(() => {
        failed = true;
      });
  };

  // Start the provider handshake as soon as the microphone session begins.
  // The Host treats an empty non-final Cloud chunk as a prewarm request, so the
  // first real PCM delta does not pay the WebSocket setup latency.
  enqueue(new Uint8Array(0), false);

  const drainFullChunks = () => {
    while (buffer.byteLength >= CLOUD_LIVE_CHUNK_BYTES) {
      enqueue(buffer.slice(0, CLOUD_LIVE_CHUNK_BYTES), false);
      buffer = buffer.slice(CLOUD_LIVE_CHUNK_BYTES);
    }
  };

  return {
    append(pcm: PcmBlock, _rms: number) {
      if (finished || failed || signal.aborted || pcm.byteLength === 0) return;
      const merged = new Uint8Array(buffer.byteLength + pcm.byteLength);
      merged.set(buffer, 0);
      merged.set(pcm, buffer.byteLength);
      buffer = merged;
      drainFullChunks();
    },

    finish() {
      if (finishPromise) return finishPromise;
      finished = true;
      if (!failed && !signal.aborted) {
        // An empty final delta commits an exact multiple of 220ms without
        // replaying audio. A short tail is included in the final request.
        enqueue(buffer, true);
        buffer = new Uint8Array(0);
      }
      finishPromise = queue.then(() => {
        if (failed || signal.aborted || !finalResponse) return null;
        return {
          text: finalResponse,
          language: options.language === "auto" ? null : options.language,
          durationMs: Math.max(0, Date.now() - startedAt),
          engine: "cloud_api",
          modelId: null,
          cloudProvider: options.provider,
          cloudModel: options.model,
        } satisfies VoiceTranscribeResult;
      });
      return finishPromise;
    },

    cancel() {
      finished = true;
      controller.abort();
      if (discard) {
        try {
          void discard(session).catch(() => {});
        } catch {
          // Cleanup is best effort and must not change the AbortController contract.
        }
      }
    },
  };
}
