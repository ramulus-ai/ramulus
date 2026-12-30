import type { HostClient } from "@ramulus/client";
import type { CloudSttPresetId, VoiceTranscribeResult } from "@ramulus/core";
import type { PcmBlock } from "./audio-wav.ts";
import { BYTES_PER_MS, type IncrementalDictation } from "./incremental-dictation.ts";

const FIRST_CHUNK_BYTES = 160 * BYTES_PER_MS;
export const CLOUD_LIVE_CHUNK_MS = 220;
export const CLOUD_LIVE_CHUNK_BYTES = CLOUD_LIVE_CHUNK_MS * BYTES_PER_MS;
// Same cap as local live previews, including room for base64 in DictationChunk.
const MAX_CHUNK_BYTES = 4000 * BYTES_PER_MS;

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
 * A single ordered request carries all available audio up to the chunk limit.
 * Batch at send time so a slow Host cannot leave a queue of one RTT per 220 ms.
 * The recorder retains the full WAV for recovery.
 */
export function startCloudLiveDictation(options: CloudLiveDictationOptions): IncrementalDictation | null {
  const send = options.client.previewVoiceDictation;
  const discard = options.client.discardVoicePreview;
  const session = createSessionId();
  if (!send || !session) return null;

  const controller = new AbortController();
  const { signal } = controller;
  const blocks: PcmBlock[] = [];
  let bytes = 0;
  let nextIndex = 0;
  let failed = false;
  let finished = false;
  let finishPromise: Promise<VoiceTranscribeResult | null> | null = null;
  let finalResponse = "";
  const startedAt = Date.now();
  let flight: Promise<void> | undefined;

  function takeAudio() {
    const pcm = new Uint8Array(Math.min(bytes, MAX_CHUNK_BYTES));
    let count = 0;
    let offset = 0;
    for (const block of blocks) {
      if (offset === pcm.length) break;
      const take = Math.min(block.length, pcm.length - offset);
      pcm.set(block.subarray(0, take), offset);
      offset += take;
      if (take === block.length) count++;
      else {
        blocks[count] = block.subarray(take);
        break;
      }
    }
    blocks.splice(0, count);
    bytes -= pcm.length;
    return pcm;
  }

  const pump = () => {
    if (flight || failed || signal.aborted) return;
    const threshold = nextIndex === 1 ? FIRST_CHUNK_BYTES : CLOUD_LIVE_CHUNK_BYTES;
    if (nextIndex && !finished && bytes < threshold) return;
    const index = nextIndex++;
    const pcm = takeAudio();
    const final = finished && !bytes;
    flight = Promise.resolve()
      .then(async () => {
        if (signal.aborted) return;
        const text = (await send({ session, index, pcm, final }, signal)).trim();
        if (signal.aborted) return;
        if (text) {
          if (final) finalResponse = text;
          options.show(text);
        }
      })
      .catch(() => {
        failed = true;
      })
      .finally(() => {
        flight = undefined;
        if (!final) pump();
      });
  };

  // Index zero opens the upstream socket while the microphone fills the first block.
  pump();

  return {
    append(pcm: PcmBlock, _rms: number) {
      if (finished || failed || signal.aborted || pcm.byteLength === 0) return;
      blocks.push(pcm);
      bytes += pcm.byteLength;
      pump();
    },

    finish() {
      if (finishPromise) return finishPromise;
      finished = true;
      pump();
      finishPromise = (async () => {
        while (flight) await flight;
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
      })();
      return finishPromise;
    },

    cancel() {
      if (signal.aborted) return;
      finished = true;
      controller.abort();
      blocks.length = bytes = 0;
      // A confirmed commit has already released the Host session.
      if (discard && !finalResponse) {
        try {
          void discard(session).catch(() => {});
        } catch {
          // Cleanup is best effort and must not change the AbortController contract.
        }
      }
    },
  };
}
