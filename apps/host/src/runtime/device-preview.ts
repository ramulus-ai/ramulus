import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { NATIVE_FRAME_MAX_BYTES, NATIVE_PREVIEW_RENEW } from "@ramulus/core";

type Capture = (lossless: boolean, signal: AbortSignal) => Promise<Buffer>;
type Viewer = { id: string; wake: () => void };

function packet(frame?: Buffer, marker = 0) {
  const bytes = new Uint8Array(4 + (frame?.length ?? 0));
  new DataView(bytes.buffer).setUint32(0, frame?.length ?? marker);
  if (frame) bytes.set(frame, 4);
  return bytes;
}

// ADB launch, memory and bandwidth are bounded by demand. Never build up a
// backlog of captures while the HTTP client is slow or a device is idle.
export class DevicePreviews {
  private viewers = new Set<Viewer>();

  wake(id: string) {
    for (const viewer of this.viewers) if (viewer.id === id) viewer.wake();
  }

  open(id: string, capture: Capture, request: AbortSignal) {
    request.throwIfAborted();
    if (this.viewers.size >= 4) throw new Error("busy");
    const lifetime = new AbortController();
    const signal = lifetime.signal;
    let sleep = new AbortController();
    let until = 0;
    let due = 0;
    let same = 0;
    let previous: string | undefined;
    const viewer = {
      id,
      wake() {
        until = Date.now() + 1200;
        same = 0;
        due = 0;
        sleep.abort();
      },
    };
    const retire = () => {
      clearTimeout(expiry);
      request.removeEventListener("abort", retire);
      this.viewers.delete(viewer);
      lifetime.abort();
    };
    // Recheck authorization and the transport on renewal. A stalled reader
    // must also release its slot even if it never pulls another frame.
    const renew = Date.now() + 60000;
    const expiry = setTimeout(retire, 75000);
    expiry.unref();
    request.addEventListener("abort", retire, { once: true });
    this.viewers.add(viewer);
    return new ReadableStream<Uint8Array>({
      cancel: retire,
      async pull(output) {
        try {
          if (due > Date.now()) {
            sleep = new AbortController();
            await wait(due - Date.now(), undefined, { signal: AbortSignal.any([signal, sleep.signal]) }).catch(
              () => {},
            );
          }
          signal.throwIfAborted();
          const start = Date.now();
          if (start >= renew) {
            output.enqueue(packet(undefined, NATIVE_PREVIEW_RENEW));
            output.close();
            retire();
            return;
          }
          // JPEG for motion. Upgrade a settled image once, then compare only
          // JPEGs so a format change cannot be mistaken for new motion.
          const lossless = same === 2 && start >= until;
          const bytes = await capture(lossless, signal);
          signal.throwIfAborted();
          if (
            bytes.length < 8 ||
            bytes.length > NATIVE_FRAME_MAX_BYTES ||
            (lossless
              ? bytes.readUInt32BE(0) !== 0x89504e47
              : bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9)
          )
            throw new Error("invalid frame");
          const digest = lossless ? undefined : createHash("sha256").update(bytes).digest("hex");
          const repeat = !lossless && digest === previous;
          if (!lossless) previous = digest;
          same = repeat || lossless ? Math.min(6, same + 1) : 0;
          const interactive = Date.now() < until;
          if (interactive) same = Math.min(1, same);
          due = Math.max(start + 80, Date.now() + (interactive || same < 2 ? 0 : Math.min(1600, 48 * same ** 2)));
          output.enqueue(packet(repeat ? undefined : bytes));
        } catch {
          retire();
          if (request.aborted) {
            if (output.desiredSize !== null && output.desiredSize > 0) output.close();
          } else output.error(new Error("preview interrupted"));
        }
      },
    });
  }
}
