// Big-endian v1 header: payload length, key/rotation flags, three reserved
// bytes and the emulator capture timestamp in microseconds. One Annex B
// access unit per packet. Empty packets are heartbeats, never video frames.
export const NATIVE_VIDEO_TYPE = "application/x-ramulus-device-h264-v1";
export const NATIVE_VIDEO_HEADER = 16;
export const NATIVE_VIDEO_LEASE_MS = 60_000;
export type NativeVideoFrame = {
  data: Uint8Array<ArrayBuffer>;
  key: boolean;
  rotation: number;
  timestamp: number;
};

function payloadLength(header: DataView) {
  const length = header.getUint32(0);
  if (length > 8 * 1024 * 1024 || header.getUint8(4) > 7 || (header.getUint32(4) & 0x00ffffff) !== 0)
    throw new Error("Invalid video header");
  return length;
}

// The helper pipe and HTTP response both support arbitrary chunk boundaries.
// Keep at most one incomplete packet with a bounded allocation per access unit.
export class NativeVideoPackets {
  private pending: Uint8Array<ArrayBuffer> = new Uint8Array(NATIVE_VIDEO_HEADER);
  private offset = 0;

  *push(bytes: Uint8Array, ownership: "copy" | "take" = "copy"): Generator<Uint8Array<ArrayBuffer>> {
    // A decoder can detach the yielded buffer before the generator resumes.
    // Never give it a slab, a fragment, or the next packet in a batched read.
    if (
      ownership === "take" &&
      this.offset === 0 &&
      bytes.byteLength >= NATIVE_VIDEO_HEADER &&
      bytes.buffer instanceof ArrayBuffer &&
      bytes.byteLength === bytes.buffer.byteLength &&
      payloadLength(new DataView(bytes.buffer)) === bytes.byteLength - NATIVE_VIDEO_HEADER
    ) {
      yield new Uint8Array(bytes.buffer);
      return;
    }
    for (let i = 0; i < bytes.length; ) {
      const count = Math.min(this.pending.length - this.offset, bytes.length - i);
      this.pending.set(bytes.subarray(i, i + count), this.offset);
      this.offset += count;
      i += count;
      if (this.offset !== this.pending.length) return;
      if (this.offset === NATIVE_VIDEO_HEADER) {
        const length = payloadLength(new DataView(this.pending.buffer));
        if (length) {
          const packet = new Uint8Array(NATIVE_VIDEO_HEADER + length);
          packet.set(this.pending);
          this.pending = packet;
          continue;
        }
      }
      const packet = this.pending;
      this.offset = 0;
      this.pending = new Uint8Array(NATIVE_VIDEO_HEADER);
      yield packet;
    }
  }
}
