import type { FileHandle } from "node:fs/promises";

const CHUNK_BYTES = 64 * 1024;

/** The caller owns the checked handle until this returns. The response then
 * owns it, including while waiting for its first read. End is inclusive. */
export function fileRangeBody(file: FileHandle, start: number, end: number, signal: AbortSignal) {
  signal.throwIfAborted();
  let offset = start;
  let closing: Promise<void> | undefined;
  let abort: () => void;
  const close = () => {
    signal.removeEventListener("abort", abort);
    closing ??= file.close();
    return closing;
  };
  return new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      start(controller) {
        abort = () => {
          controller.error(signal.reason);
          void close().catch(() => {});
        };
        signal.addEventListener("abort", abort, { once: true });
      },
      async pull(controller) {
        // A Node read stream and its Web adapter each prefetch a chunk.
        // Read directly from the already authorized descriptor so one
        // downstream read permit covers the entire retained buffer.
        try {
          const chunk = new Uint8Array(Math.min(CHUNK_BYTES, end + 1 - offset));
          const { bytesRead } = await file.read(chunk, 0, chunk.byteLength, offset);
          if (closing) return;
          if (!bytesRead) throw new Error("File ended before the requested range");
          offset += bytesRead;
          controller.enqueue(chunk.subarray(0, bytesRead));
          if (offset > end) {
            controller.close();
            await close();
          }
        } catch (error) {
          if (closing) return;
          controller.error(error);
          await close().catch(() => {});
        }
      },
      cancel: close,
    },
    { highWaterMark: 0 },
  );
}
