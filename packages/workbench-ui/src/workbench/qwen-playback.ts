import { QWEN_PCM_RATE } from "@ramulus/core";

/** Schedule the Host's mono L16 packets on one audio clock across paragraph boundaries. */
export async function playQwenStream(
  paragraphs: readonly string[],
  open: (text: string) => Promise<ReadableStream<Uint8Array>>,
  signal: AbortSignal,
  onPlaying: () => void,
): Promise<void> {
  signal.throwIfAborted();
  const context = new AudioContext({ latencyHint: "interactive" });
  let nextTime = 0;
  let lastEnded: Promise<void> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let rejectStop!: (error: unknown) => void;
  const stopped = new Promise<never>((_, reject) => {
    rejectStop = reject;
  });
  const stop = () => rejectStop(signal.reason);
  signal.addEventListener("abort", stop, { once: true });

  const schedule = (bytes: Uint8Array) => {
    const count = bytes.length / 2;
    if (!count) return;
    const buffer = context.createBuffer(1, count, QWEN_PCM_RATE);
    const samples = buffer.getChannelData(0);
    const pcm = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < count; i++) samples[i] = pcm.getInt16(i * 2, false) / 32768;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const first = !lastEnded;
    lastEnded = new Promise((resolve) => {
      source.onended = () => {
        source.disconnect();
        resolve();
      };
    });
    const at = nextTime > context.currentTime ? nextTime : context.currentTime + 0.035;
    source.start(at);
    nextTime = at + buffer.duration;
    if (first) onPlaying();
  };

  const play = async () => {
    // Request audio permission in the play gesture, before the first network await.
    await context.resume();
    for (const paragraph of paragraphs) {
      signal.throwIfAborted();
      reader = (await open(paragraph)).getReader();
      let carry: number | undefined;
      let received = false;
      let started = false;
      let target = 0;
      let recoveryTarget = 0.64;
      let buffered = 0;
      const pending: Uint8Array[] = [];
      const flush = () => {
        for (const chunk of pending) schedule(chunk);
        pending.length = 0;
        buffered = 0;
        target = 0;
        started = true;
      };
      for (;;) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        if (!value.length) continue;
        let bytes: Uint8Array = value;
        if (carry !== undefined) {
          bytes = new Uint8Array(value.length + 1);
          bytes[0] = carry;
          bytes.set(value, 1);
        }
        carry = bytes.length % 2 ? bytes[bytes.length - 1] : undefined;
        if (carry !== undefined) bytes = bytes.subarray(0, -1);
        if (bytes.length) {
          const now = context.currentTime;
          const duration = bytes.length / (2 * QWEN_PCM_RATE);
          if (started && target === 0 && nextTime < now - 0.02) {
            // Refill a bounded amount after an underrun, even on a long paragraph.
            target = recoveryTarget;
            recoveryTarget = Math.min(1.6, recoveryTarget * 2);
          }
          pending.push(bytes);
          buffered += duration;
          if (buffered >= target) flush();
          received = true;
        }
        // Limit scheduled audio on long replies while keeping two seconds of lookahead.
        const ahead = nextTime - context.currentTime - 2;
        if (ahead > 0) await new Promise((resolve) => setTimeout(resolve, ahead * 1000));
      }
      reader.releaseLock();
      reader = undefined;
      if (carry !== undefined || !received) throw new Error("The Qwen audio stream was incomplete.");
      if (pending.length) flush();
    }
    await lastEnded;
  };
  try {
    await Promise.race([play(), stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
    if (reader) void reader.cancel().catch(() => {});
    await context.close();
  }
}
