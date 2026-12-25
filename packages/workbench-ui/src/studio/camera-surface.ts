// Only cropped bitmaps cross the popup boundary. Both the worker and the
// compatibility path have the same two-frame limit and acknowledgement rules.
type Picture = HTMLVideoElement | VideoFrame;

export function drawCamera(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, source: Picture) {
  const width = "videoWidth" in source ? source.videoWidth : source.displayWidth;
  const height = "videoHeight" in source ? source.videoHeight : source.displayHeight;
  const side = Math.min(width, height);
  ctx.drawImage(source, (width - side) / 2, (height - side) / 2, side, side, 0, 0, ctx.canvas.width, ctx.canvas.height);
}

export function previewSender(port: MessagePort, failed: () => void) {
  let pending = 0;
  let blockedAt: number | undefined;
  let surface: OffscreenCanvas | undefined;
  port.onmessageerror = failed;
  port.onmessage = ({ data }) => {
    if (data !== "painted") return failed();
    pending = Math.max(0, pending - 1);
    blockedAt = undefined;
  };
  return (source: Picture, now: number) => {
    // The first GPU draw can be slow. Only start the timeout when the
    // queue is actually full, never charge conversion time to the popup.
    if (pending >= 2) {
      blockedAt ??= now;
      if (now - blockedAt >= 3000) failed();
      return;
    }
    surface ??= new OffscreenCanvas(360, 360);
    const ctx = surface.getContext("2d", { alpha: false });
    if (!ctx) throw Error();
    drawCamera(ctx, source);
    const bitmap = surface.transferToImageBitmap();
    try {
      port.postMessage(bitmap, [bitmap]);
      pending++;
    } catch (err) {
      bitmap.close();
      throw err;
    }
    return true;
  };
}
