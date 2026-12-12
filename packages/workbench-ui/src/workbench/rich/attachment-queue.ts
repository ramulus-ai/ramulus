import { probeImageDimensionsFromBytes } from "@ramulus/core";

/** FIFO so a large image cannot starve behind continuous small uploads. */
export class AttachmentSlots {
  private available: number;
  private readonly waiting = new Set<() => boolean>();

  private readonly capacity: number;
  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError("Invalid attachment capacity");
    this.capacity = capacity;
    this.available = capacity;
  }

  acquire(signal: AbortSignal, weight = 1): Promise<() => void> {
    if (!Number.isSafeInteger(weight) || weight < 1) return Promise.reject(new RangeError("Invalid attachment weight"));
    const cost = Math.min(weight, this.capacity);
    return new Promise((resolve, reject) => {
      const cancel = () => {
        this.waiting.delete(start);
        reject(signal.reason);
        this.drain();
      };
      const start = () => {
        if (this.available < cost) return false;
        this.waiting.delete(start);
        signal.removeEventListener("abort", cancel);
        this.available -= cost;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.available += cost;
          this.drain();
        });
        return true;
      };
      if (signal.aborted) return cancel();
      signal.addEventListener("abort", cancel, { once: true });
      this.waiting.add(start);
      this.drain();
    });
  }

  private drain() {
    for (const start of this.waiting) if (!start()) break;
  }
}

// Shared across split panes. Bound retained upload bodies even while the network
// stalls, and return the scarce decode slots as soon as processing finishes.
export const attachmentTransfers = new AttachmentSlots(4);
const imageProcessing = new AttachmentSlots(2);

export async function reserveImageProcessing(file: File, compact: boolean, signal: AbortSignal) {
  signal.throwIfAborted();
  // Two images of up to 6 MP can decode together. Unknown dimensions (including
  // HEIC), larger images, and compact clients take the entire decode budget.
  if (!compact) {
    const bytes = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
    const size = probeImageDimensionsFromBytes(bytes, file.type);
    if (size && size.width * size.height <= 6_000_000) return imageProcessing.acquire(signal);
  }
  return imageProcessing.acquire(signal, 2);
}
