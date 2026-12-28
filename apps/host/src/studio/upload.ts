import { issue } from "./store.ts";

export const STUDIO_UPLOAD_LIMIT = 512 * 1024 * 1024;
const HEADER_LIMIT = 16 * 1024;

// Preserve the SDK's multipart "file" field. The general body limiter buffers
// chunked requests, so count the entire envelope here, including skipped parts.
// Hand only the bounded part headers to the platform's FormData parser.
export async function readStudioUpload(request: Request) {
  const type = request.headers.get("content-type") ?? "";
  const match = /^multipart\/form-data\s*;\s*boundary=(?:"([^"\r\n]+)"|([^;\s]+))/i.exec(type);
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary || boundary.length > 70 || !request.body) issue("bad_request", 400);
  if (Number(request.headers.get("content-length")) > STUDIO_UPLOAD_LIMIT) issue("body_too_large", 413);
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  const finalBoundary = Buffer.concat([delimiter, Buffer.from("--")]);
  const reader = request.body.getReader();
  const abort = () => void reader.cancel().catch(() => {});
  request.signal.addEventListener("abort", abort, { once: true });
  const upload: { file?: File } = {};
  async function* contents() {
    let received = 0;
    let buffer: Buffer = Buffer.from("\r\n");
    let state: "start" | "header" | "body" | "end" = "start";
    let selected = false;
    try {
      for (;;) {
        request.signal.throwIfAborted();
        const { value, done } = await reader.read();
        request.signal.throwIfAborted();
        if (done) {
          // Some versions omit the final CRLF after the closing delimiter.
          if (state === "body" && buffer.equals(finalBoundary)) state = "end";
          break;
        }
        received += value.byteLength;
        if (received > STUDIO_UPLOAD_LIMIT) issue("body_too_large", 413);
        if (state === "end") continue;
        buffer = buffer.length
          ? Buffer.concat([buffer, value])
          : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        for (;;) {
          if (state === "start") {
            if (buffer.length < delimiter.length + 2) break;
            if (!buffer.subarray(0, delimiter.length).equals(delimiter)) issue("bad_request", 400);
            const suffix = buffer.toString("latin1", delimiter.length, delimiter.length + 2);
            buffer = buffer.subarray(delimiter.length + 2);
            if (suffix === "--") {
              state = "end";
              break;
            }
            if (suffix !== "\r\n") issue("bad_request", 400);
            state = "header";
          }
          if (state === "header") {
            const end = buffer.indexOf("\r\n\r\n");
            if ((end < 0 ? buffer.length : end) > HEADER_LIMIT) issue("bad_request", 400);
            if (end < 0) break;
            selected = false;
            if (!upload.file) {
              const header = Buffer.concat([
                delimiter.subarray(2),
                Buffer.from("\r\n"),
                buffer.subarray(0, end + 4),
                delimiter,
                Buffer.from("--\r\n"),
              ]);
              const form = await new Response(header, { headers: { "content-type": type } })
                .formData()
                .catch(() => null);
              if (!form) issue("bad_request", 400);
              const part = form.get("file");
              if (part !== null) {
                if (!(part instanceof File)) issue("bad_request", 400);
                upload.file = part;
                selected = true;
                yield Buffer.alloc(0); // Hand off name and MIME before reading the file.
              }
            }
            buffer = buffer.subarray(end + 4);
            state = "body";
          }
          let split = buffer.indexOf(delimiter);
          let incomplete = false;
          while (split >= 0) {
            const after = split + delimiter.length;
            const suffix = buffer.toString("latin1", after, after + 2);
            if (buffer.length < after + 2 || (suffix === "--" && buffer.length < after + 4)) {
              incomplete = true;
              break;
            }
            if (suffix === "\r\n" || (suffix === "--" && buffer.toString("latin1", after + 2, after + 4) === "\r\n"))
              break;
            split = buffer.indexOf(delimiter, split + 1);
          }
          const length = split < 0 ? Math.max(0, buffer.length - delimiter.length - 1) : split;
          if (selected && length) yield buffer.subarray(0, length);
          buffer = buffer.subarray(length);
          if (split < 0 || incomplete) break;
          state = "start";
        }
      }
      if (state !== "end" || !upload.file) issue("bad_request", 400);
    } finally {
      request.signal.removeEventListener("abort", abort);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  const bytes = contents();
  await bytes.next();
  const { file } = upload;
  if (!file) issue("bad_request", 400);
  return { name: file.name || "asset", mime: file.type || "application/octet-stream", bytes };
}
