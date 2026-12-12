import type { MessageStream, StreamCloseEvent, StreamMessageEvent } from "@libp2p/interface";

// 60 KiB payload + 5B HTTP frame header + 18B Noise overhead (2B len + 16B ChaCha20-Poly1305 tag)
// = 61,463 B, safely fitting inside one Noise record (max 65,537 B) and one Relay WS frame (65,542 B).
const frameBytes = 60 * 1024;
const bodyWindowBytes = 512 * 1024;
const creditThresholdBytes = 128 * 1024;
const maxRequestBytes = 72 * 1024 * 1024;
const defaultIoTimeoutMs = 45_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const frame = { head: 1, data: 2, end: 3, acknowledge: 4, endAck: 5 } as const;
const hopHeaders = new Set([
  "connection",
  "forwarded",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "set-cookie",
  "cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function safeHeaders(headers: Headers): Headers {
  const excluded = new Set(
    headers
      .get("connection")
      ?.toLowerCase()
      .split(",")
      .map((part) => part.trim()),
  );
  return new Headers(
    [...headers].filter(([name]) => !hopHeaders.has(name) && !excluded.has(name) && !name.startsWith("x-forwarded-")),
  );
}

function decodeHeaders(value: unknown): Headers {
  if (
    !Array.isArray(value) ||
    !value.every(
      (header) =>
        Array.isArray(header) && header.length === 2 && typeof header[0] === "string" && typeof header[1] === "string",
    )
  )
    throw new Error("Invalid Relay HTTP headers");
  return safeHeaders(new Headers(value));
}

function requestUrl(path: string): URL {
  const origin = "https://ramulus-relay.invalid";
  if (!path.startsWith("/api/") || /[\\\r\n\t]/.test(path)) throw new Error("Invalid Relay request path");
  const url = new URL(path, origin);
  if (url.origin !== origin || !url.pathname.startsWith("/api/") || url.hash)
    throw new Error("Invalid Relay request path");
  return url;
}

function unrefTimer(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    const unref = (timer as { unref?: unknown }).unref;
    if (typeof unref === "function") unref.call(timer);
  }
}

function isNodeRuntime(): boolean {
  const proc = (globalThis as { process?: { versions?: { node?: unknown } } }).process;
  return Boolean(proc?.versions?.node);
}

interface NodeGunzipStream {
  on(event: "data", listener: (chunk: Uint8Array) => void): void;
  on(event: "end", listener: () => void): void;
  on(event: "error", listener: (err: unknown) => void): void;
  once(event: "drain", listener: () => void): void;
  write(chunk: Uint8Array): boolean;
  end(): void;
  destroy(err?: Error): void;
}

function canDecompressGzip(): boolean {
  return typeof globalThis.DecompressionStream === "function" || isNodeRuntime();
}

async function decompressGzipStream(
  rawStream: ReadableStream<Uint8Array<ArrayBuffer>>,
): Promise<ReadableStream<Uint8Array>> {
  if (typeof globalThis.DecompressionStream === "function") {
    return rawStream.pipeThrough(new globalThis.DecompressionStream("gzip"));
  }
  if (isNodeRuntime()) {
    const mod = "node:zlib";
    const zlib = (await import(/* @vite-ignore */ mod)) as { createGunzip: () => NodeGunzipStream };
    const gunzip = zlib.createGunzip();
    const reader = rawStream.getReader();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        gunzip.on("data", (chunk: Uint8Array) => controller.enqueue(chunk.slice()));
        gunzip.on("end", () => controller.close());
        gunzip.on("error", (err: unknown) => controller.error(err));
        void (async () => {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                gunzip.end();
                break;
              }
              if (!gunzip.write(value)) {
                await new Promise<void>((resolve) => gunzip.once("drain", resolve));
              }
            }
          } catch (err) {
            gunzip.destroy(err instanceof Error ? err : new Error(String(err)));
          } finally {
            reader.releaseLock();
          }
        })();
      },
      cancel(reason) {
        gunzip.destroy();
        return reader.cancel(reason).catch(() => {});
      },
    });
  }
  throw new Error("Gzip decompression is unavailable in this runtime");
}

export interface RelayHttpChannelOptions {
  ioTimeoutMs?: number;
  onActivity?: () => void;
}

export class RelayHttpChannel {
  private rest = new Uint8Array();
  private readonly stream: MessageStream;
  private readonly ioTimeoutMs: number;
  private readonly onActivity: (() => void) | undefined;

  constructor(stream: MessageStream, options: RelayHttpChannelOptions = {}) {
    this.stream = stream;
    this.ioTimeoutMs = options.ioTimeoutMs ?? defaultIoTimeoutMs;
    this.onActivity = options.onActivity;
    stream.pause();
  }

  private async send(type: number, payload?: Uint8Array, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const length = payload?.byteLength ?? 0;
    if (length > frameBytes) throw new Error("Relay HTTP frame exceeds its limit");
    const bytes = new Uint8Array(5 + length);
    bytes[0] = type;
    new DataView(bytes.buffer).setUint32(1, length);
    if (payload) bytes.set(payload, 5);
    this.onActivity?.();
    if (!this.stream.send(bytes)) {
      await this.stream.onDrain(signal ? { signal } : undefined);
      this.onActivity?.();
    }
  }

  private async sendCredit(bytes: number, signal?: AbortSignal) {
    const payload = new Uint8Array(4);
    new DataView(payload.buffer).setUint32(0, bytes >>> 0);
    await this.send(frame.acknowledge, payload, signal);
  }

  private receive(signal?: AbortSignal): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      if (this.stream.status !== "open") {
        reject(new Error("Relay HTTP channel closed before the frame arrived"));
        return;
      }
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", aborted);
        this.stream.removeEventListener("message", message);
        this.stream.removeEventListener("close", close);
      };
      const message = (event: StreamMessageEvent) => {
        cleanup();
        this.stream.pause();
        this.onActivity?.();
        resolve(event.data.subarray());
      };
      const close = (event: StreamCloseEvent) => {
        cleanup();
        reject(event.error ?? new Error("Relay HTTP channel closed before the frame arrived"));
      };
      const aborted = () => {
        cleanup();
        const reason = signal?.reason instanceof Error ? signal.reason : new Error("Relay HTTP channel aborted");
        this.stream.abort(reason);
        reject(signal?.reason ?? reason);
      };
      const timer = setTimeout(() => {
        cleanup();
        const error = new DOMException("Relay HTTP channel timed out", "TimeoutError");
        this.stream.abort(error);
        reject(error);
      }, this.ioTimeoutMs);
      unrefTimer(timer);
      this.stream.addEventListener("message", message);
      this.stream.addEventListener("close", close);
      signal?.addEventListener("abort", aborted, { once: true });
      this.stream.resume();
    });
  }

  private async readBytes(length: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    const result = new Uint8Array(length);
    for (let offset = 0; offset < length; ) {
      if (!this.rest.length) {
        const received = await this.receive(signal);
        this.rest = received.slice();
      }
      const count = Math.min(length - offset, this.rest.length);
      result.set(this.rest.subarray(0, count), offset);
      this.rest = this.rest.subarray(count);
      offset += count;
    }
    return result;
  }

  private async next(signal?: AbortSignal) {
    const header = await this.readBytes(5, signal);
    const size = new DataView(header.buffer).getUint32(1);
    if (size > frameBytes) throw new Error("Invalid Relay HTTP frame length");
    return { type: header[0], bytes: await this.readBytes(size, signal) };
  }

  private async writeHead(head: Record<string, unknown>, signal?: AbortSignal) {
    await this.send(frame.head, encoder.encode(JSON.stringify(head)), signal);
  }

  private async readHead(signal?: AbortSignal, skipAcks = false): Promise<Record<string, unknown>> {
    while (true) {
      const { type, bytes } = await this.next(signal);
      if (skipAcks && type === frame.acknowledge && bytes.length === 4) continue;
      if (type !== frame.head) throw new Error("Expected Relay HTTP header");
      const value: unknown = JSON.parse(decoder.decode(bytes));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Relay HTTP header");
      return value as Record<string, unknown>;
    }
  }

  private async readCredit(signal?: AbortSignal): Promise<number> {
    const { type, bytes } = await this.next(signal);
    if (type !== frame.acknowledge || bytes.length !== 4) throw new Error("Invalid Relay HTTP acknowledgement");
    return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
  }

  private async waitForEndAck(signal?: AbortSignal): Promise<void> {
    while (true) {
      const { type, bytes } = await this.next(signal);
      if (type === frame.acknowledge && bytes.length === 4) continue;
      if (type === frame.endAck && bytes.length === 0) return;
      throw new Error("Invalid Relay HTTP acknowledgement");
    }
  }

  private async writeBody(
    body: ReadableStream<Uint8Array> | null,
    signal: AbortSignal,
    options: { limit?: number; expectEndAck: boolean },
  ) {
    const limit = options.limit ?? Infinity;
    let inFlight = 0;
    let transferred = 0;
    if (body) {
      const reader = body.getReader();
      const abort = () => void reader.cancel(signal.reason).catch(() => {});
      signal.addEventListener("abort", abort, { once: true });
      try {
        while (true) {
          signal.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.length === 0) continue;
          transferred += value.length;
          if (transferred > limit) throw new Error("Relay HTTP request exceeds its body limit");

          for (let offset = 0; offset < value.length; offset += frameBytes) {
            signal.throwIfAborted();
            const chunk = value.subarray(offset, offset + frameBytes);
            while (inFlight + chunk.byteLength > bodyWindowBytes) {
              const credit = await this.readCredit(signal);
              if (credit <= 0 || credit > inFlight) throw new Error("Invalid Relay HTTP flow credit");
              inFlight -= credit;
            }
            await this.send(frame.data, chunk, signal);
            inFlight += chunk.byteLength;
          }
        }
      } finally {
        signal.removeEventListener("abort", abort);
        void reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
    signal.throwIfAborted();
    await this.send(frame.end, undefined, signal);
    if (options.expectEndAck) await this.waitForEndAck(signal);
  }

  private createBodyReader(sendEndAck: boolean, signal?: AbortSignal) {
    let unackedBytes = 0;
    return async (): Promise<Uint8Array<ArrayBuffer> | null> => {
      const { type, bytes } = await this.next(signal);
      if (type === frame.data && bytes.length) {
        unackedBytes += bytes.byteLength;
        if (unackedBytes >= creditThresholdBytes) {
          const credit = unackedBytes;
          unackedBytes = 0;
          await this.sendCredit(credit, signal);
        }
        return bytes;
      }
      if (type !== frame.end || bytes.length) throw new Error("Invalid Relay HTTP body frame");
      if (sendEndAck) await this.send(frame.endAck, undefined, signal);
      return null;
    };
  }

  async sendRequest(request: Request, signal: AbortSignal) {
    const url = new URL(request.url);
    const path = url.pathname + url.search;
    requestUrl(path);
    const wireHeaders = [...safeHeaders(request.headers)];
    if (canDecompressGzip() && !wireHeaders.some(([name]) => name.toLowerCase() === "accept-encoding")) {
      wireHeaders.push(["accept-encoding", "gzip"]);
    }
    const hasBody = request.body !== null;
    await this.writeHead(
      hasBody
        ? { method: request.method, path, headers: wireHeaders }
        : { method: request.method, path, headers: wireHeaders, fin: true },
      signal,
    );
    if (hasBody) {
      await this.writeBody(request.body, signal, { limit: maxRequestBytes, expectEndAck: false });
    }
  }

  async receiveRequest(signal: AbortSignal): Promise<Request> {
    const { method, path, headers, fin } = await this.readHead(signal, false);
    if (typeof method !== "string" || typeof path !== "string") throw new Error("Invalid Relay HTTP request");
    const url = requestUrl(path);
    const requestHeaders = decodeHeaders(headers);
    if (fin === true) {
      return new Request(url, { method, headers: requestHeaders, signal, body: null });
    }
    const readChunk = this.createBodyReader(false, signal);
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let length = 0;
    while (true) {
      signal.throwIfAborted();
      const next = await readChunk();
      if (!next) break;
      length += next.length;
      if (length > maxRequestBytes) throw new Error("Relay HTTP request exceeds its body limit");
      chunks.push(next);
    }
    return new Request(url, { method, headers: requestHeaders, signal, body: length ? new Blob(chunks) : null });
  }

  async sendResponse(response: Response, signal: AbortSignal) {
    const hasBody = response.body !== null;
    await this.writeHead(
      {
        status: response.status,
        statusText: response.statusText,
        headers: [...safeHeaders(response.headers)],
        ...(hasBody ? {} : { fin: true }),
      },
      signal,
    );
    if (!hasBody) {
      await this.waitForEndAck(signal);
      return;
    }
    await this.writeBody(response.body, signal, { expectEndAck: true });
  }

  async receiveResponse(method: string, finish: (reusable: boolean) => void, signal?: AbortSignal): Promise<Response> {
    const { status, statusText, headers, fin } = await this.readHead(signal, true);
    if (
      typeof status !== "number" ||
      !Number.isInteger(status) ||
      status < 200 ||
      status > 599 ||
      typeof statusText !== "string"
    )
      throw new Error("Invalid Relay HTTP response");
    const responseHeaders = decodeHeaders(headers);
    const readChunk = this.createBodyReader(true, signal);
    if (method === "HEAD" || status === 204 || status === 205 || status === 304) {
      if (fin === true) {
        await this.send(frame.endAck, undefined, signal);
      } else if ((await readChunk()) !== null) {
        throw new Error("Unexpected Relay HTTP response body");
      }
      finish(true);
      return new Response(null, { status, statusText, headers: responseHeaders });
    }
    if (fin === true) {
      await this.send(frame.endAck, undefined, signal);
      finish(true);
      return new Response(null, { status, statusText, headers: responseHeaders });
    }

    const encoding = responseHeaders.get("content-encoding")?.trim().toLowerCase();
    const isGzip = encoding === "gzip" || encoding === "x-gzip";
    if (isGzip) {
      responseHeaders.delete("content-encoding");
      responseHeaders.delete("content-length");
    }

    const rawStream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull: async (stream) => {
        try {
          const next = await readChunk();
          if (next) {
            stream.enqueue(next);
          } else {
            stream.close();
            finish(true);
          }
        } catch (error) {
          stream.error(error);
          finish(false);
        }
      },
      cancel: () => finish(false),
    });

    const body = isGzip ? await decompressGzipStream(rawStream) : rawStream;
    return new Response(body, { status, statusText, headers: responseHeaders });
  }
}
