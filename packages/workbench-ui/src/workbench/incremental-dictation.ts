import type { HostClient } from "@ramulus/client";
import type { VoiceTranscribeResult } from "@ramulus/core";
import { type PcmBlock, wavFromPcm } from "./audio-wav.ts";

export const BYTES_PER_MS = 32; // mono 16 kHz PCM16
const PAUSE_MS = 560;
const PREVIEW_MS = 800;
const MAX_PHRASE_MS = 25_000; // Bound recognizer input even without a pause.
export const MAX_PHRASE_BYTES = MAX_PHRASE_MS * BYTES_PER_MS;

export function appendText(previous: string, next: string) {
  if (!previous || !next) return previous || next;
  const separate = /[\p{Script=Latin}\d.!?]$/u.test(previous) && /^[\p{Script=Latin}\d]/u.test(next);
  return previous + (separate ? " " : "") + next;
}

/**
 * Stream speech segments through the selected authenticated SDK client. A preview is replaceable.
 * Pauses and the phrase limit seal audio. The recorder retains the full WAV for failure recovery.
 */
export function startIncrementalDictation(
  client: HostClient,
  language: string,
  modelId: string,
  preview: (text: string) => void,
  preparing?: Promise<boolean>,
) {
  const prepare = client.prepareVoiceDictation;
  const transcribe = client.transcribeVoiceAudio;
  if (!prepare || !transcribe) return null;
  const controller = new AbortController();
  const signal = controller.signal;
  let ready = false;
  let finalFailed = false;
  let finishing = false;
  let flight: Promise<void> | undefined;
  let sealed: VoiceTranscribeResult | undefined;
  let completePreview: VoiceTranscribeResult | undefined;
  let blocks: PcmBlock[] = [];
  let bytes = 0;
  let lastVoice = 0;
  let voicedBytes = 0;
  let lastSent = 0;
  const pending: PcmBlock[][] = [];
  const finalOnly = modelId === "qwen3-asr-0.6b";
  const firstPreviewMs = modelId === "sensevoice-small-int8" ? 480 : PREVIEW_MS;
  let intervalMs = PREVIEW_MS;

  const recognize = async (parts: PcmBlock[]) => {
    const result = await transcribe(
      {
        audioBlob: wavFromPcm(parts),
        mime: "audio/wav",
        fileName: "dictation.wav",
        ...(language !== "auto" ? { language } : {}),
      },
      signal,
    );
    if (result.modelId !== modelId) throw new Error("Dictation model changed");
    return { ...result, text: result.text.trim() };
  };

  // Rotate on capture even when an earlier decode is still running.
  function sealPhrase() {
    if (lastVoice) pending.push(blocks);
    blocks = [];
    bytes = lastVoice = voicedBytes = lastSent = 0;
  }

  function pump() {
    if (!ready || signal.aborted || flight) return;
    const phrase = pending.shift();
    const source = blocks;
    let parts = phrase;
    if (!parts) {
      if (
        finishing ||
        finalOnly ||
        bytes - lastSent < (lastSent ? intervalMs : firstPreviewMs) * BYTES_PER_MS ||
        lastVoice <= lastSent ||
        (lastSent && lastVoice < bytes) ||
        voicedBytes < 400 * BYTES_PER_MS
      )
        return;
      // Bound speculative work on uninterrupted speech. Never truncate a final phrase.
      let size = bytes;
      let offset = 0;
      while (size > 8000 * BYTES_PER_MS && offset < blocks.length - 1) size -= blocks[offset++]?.byteLength ?? 0;
      parts = blocks.slice(offset);
      lastSent = bytes;
    }
    const started = Date.now();
    const coversPhrase = !phrase && parts.length === source.length;
    const sentCount = source.length;
    flight = recognize(parts)
      .then((result) => {
        if (signal.aborted) return;
        // A short first window can end mid-word. Revisit it at the usual
        // 800 ms boundary if the decoder is fast, otherwise leave room for Done.
        if (!phrase) {
          const early = blocks === source && lastSent < PREVIEW_MS * BYTES_PER_MS;
          const minInterval = early ? PREVIEW_MS - firstPreviewMs : PREVIEW_MS;
          intervalMs = Math.min(2 * PREVIEW_MS, Math.max(minInterval, 2 * (Date.now() - started)));
        }
        if (!result.text) {
          if (phrase && !finishing) preview(sealed?.text ?? "");
          return;
        }
        const text = appendText(sealed?.text ?? "", result.text);
        if (phrase) sealed = { ...result, text };
        // This endpoint returns a full model result. It is reusable only if the
        // entire current phrase was decoded and no samples arrived meanwhile.
        else if (coversPhrase && blocks === source && blocks.length === sentCount)
          completePreview = { ...result, text };
        if (!finishing) preview(text);
      })
      .catch(() => {
        // A speculative decode is replaceable. A missing final needs full audio on Done.
        if (phrase) finalFailed = true;
      })
      .finally(() => {
        flight = undefined;
        pump();
      });
  }

  void (preparing ?? prepare(signal))
    .then((ok) => {
      ready = ok;
      pump();
    })
    .catch(() => {
      ready = false;
    });

  return {
    append(pcm: PcmBlock, rms: number) {
      if (finishing || signal.aborted) return;
      if (pcm.length) completePreview = undefined;
      while (pcm.length) {
        const room = MAX_PHRASE_BYTES - bytes;
        const block = pcm.length > room ? pcm.subarray(0, room) : pcm;
        blocks.push(block);
        bytes += block.byteLength;
        if (rms >= 0.004) {
          lastVoice = bytes;
          voicedBytes += block.byteLength;
        }
        if ((lastVoice && bytes - lastVoice >= PAUSE_MS * BYTES_PER_MS) || bytes >= MAX_PHRASE_BYTES) sealPhrase();
        if (block === pcm) break;
        pcm = pcm.subarray(room);
      }
      pump();
    },
    async finish(): Promise<VoiceTranscribeResult | null> {
      finishing = true;
      await flight;
      if (!ready || finalFailed || signal.aborted) return null;
      if (completePreview) return completePreview;
      sealPhrase();
      pump();
      while (flight) await flight;
      if (!ready || finalFailed || signal.aborted) return null;
      return sealed ?? null;
    },
    cancel: () => controller.abort(),
  };
}

export type IncrementalDictation = NonNullable<ReturnType<typeof startIncrementalDictation>>;
