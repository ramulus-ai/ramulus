// A big-endian length and viewport in CSS pixels precede each independently
// decodable JPEG. The JPEG may have a different resolution. Empty packets
// keep the transport alive on static pages without re-sending the image.
export const BROWSER_STREAM_TYPE = "application/vnd.ramulus.browser-jpeg";
export const BROWSER_FRAME_LIMIT = 8 * 1024 * 1024;
const HEADER_BYTES = 8;

export function encodeBrowserFrame(
  jpeg: Uint8Array,
  viewportWidth: number,
  viewportHeight: number,
): Uint8Array<ArrayBuffer> {
  if (jpeg.length > BROWSER_FRAME_LIMIT) throw new RangeError("Browser frame too large");
  const packet = new Uint8Array(HEADER_BYTES + jpeg.length);
  const header = new DataView(packet.buffer);
  header.setUint32(0, jpeg.length);
  header.setUint16(4, viewportWidth);
  header.setUint16(6, viewportHeight);
  packet.set(jpeg, HEADER_BYTES);
  return packet;
}

export class BrowserFrameReader {
  private readonly header = new DataView(new ArrayBuffer(HEADER_BYTES));
  private frame: Uint8Array<ArrayBuffer> | null = null;
  private offset = 0;

  push(
    chunk: Uint8Array,
    emit: (jpeg: Uint8Array<ArrayBuffer>, viewportWidth: number, viewportHeight: number) => void,
  ): void {
    while (chunk.length > 0) {
      const dest = this.frame ?? new Uint8Array(this.header.buffer);
      const n = Math.min(dest.length - this.offset, chunk.length);
      dest.set(chunk.subarray(0, n), this.offset);
      chunk = chunk.subarray(n);
      this.offset += n;
      if (this.offset < dest.length) continue;
      this.offset = 0;
      if (this.frame) {
        this.frame = null;
        emit(dest, this.header.getUint16(4), this.header.getUint16(6));
      } else {
        const length = this.header.getUint32(0);
        if (length > BROWSER_FRAME_LIMIT) throw new RangeError("Browser frame too large");
        if (length) this.frame = new Uint8Array(length);
      }
    }
  }
}
