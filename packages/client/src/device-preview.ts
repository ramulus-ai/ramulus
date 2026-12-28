import { NATIVE_FRAME_MAX_BYTES, NATIVE_PREVIEW_RENEW, NATIVE_PREVIEW_TYPE } from "@ramulus/core";

// HTTP chunks can split the four-byte length prefix, combine several images,
// or stop halfway through a frame. Only a complete renewal marker may reopen.
export async function* devicePreview(
  open: (signal: AbortSignal) => Promise<Response>,
  signal: AbortSignal,
): AsyncGenerator<Blob> {
  while (!signal.aborted) {
    const controller = new AbortController();
    const lifetime = AbortSignal.any([signal, controller.signal]);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const watch = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => controller.abort(), 8000);
    };
    const cancel = () => void reader?.cancel().catch(() => {});
    try {
      watch();
      const response = await open(lifetime);
      reader = response.body?.getReader();
      if (!reader || response.headers.get("content-type")?.split(";")[0] !== NATIVE_PREVIEW_TYPE)
        throw new Error("Invalid device preview");
      lifetime.throwIfAborted();
      lifetime.addEventListener("abort", cancel, { once: true });
      const header = new Uint8Array(4);
      let part: Uint8Array<ArrayBuffer> = header;
      let offset = 0;
      let previous: Blob | undefined;
      stream: while (true) {
        const chunk = await reader.read();
        lifetime.throwIfAborted();
        if (chunk.done) throw new Error("Interrupted device preview");
        const data = chunk.value;
        for (let i = 0; i < data.length; ) {
          const count = Math.min(part.length - offset, data.length - i);
          part.set(data.subarray(i, i + count), offset);
          i += count;
          offset += count;
          if (offset < part.length) continue;
          offset = 0;
          if (part === header) {
            const length = new DataView(header.buffer).getUint32(0);
            if (length === NATIVE_PREVIEW_RENEW && previous && i === data.length) break stream;
            if (length > NATIVE_FRAME_MAX_BYTES) throw new Error("Oversized device frame");
            if (length) {
              part = new Uint8Array(length);
              continue;
            }
          } else {
            const signature = new DataView(part.buffer).getUint16(0);
            if (signature !== 0xffd8 && signature !== 0x8950) throw new Error("Invalid device frame");
            previous = new Blob([part], { type: signature === 0xffd8 ? "image/jpeg" : "image/png" });
            part = header;
          }
          if (!previous) throw new Error("Missing initial device frame");
          watch();
          yield previous;
          lifetime.throwIfAborted();
        }
      }
    } finally {
      clearTimeout(timeout);
      lifetime.removeEventListener("abort", cancel);
      controller.abort();
      cancel();
      reader?.releaseLock();
    }
  }
}
