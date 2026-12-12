// Web Fetch adapter over a local Unix Domain Socket (`node:http`) for Pinned Agent Mode CLI calls.
// Supports JSON/text/binary requests, SSE streaming responses (`Readable.toWeb`), and AbortSignal.
import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function toOutgoingHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

async function readRequestBody(req: Request): Promise<Buffer | null> {
  if (req.method === "GET" || req.method === "HEAD" || req.body === null) return null;
  const buf = await req.arrayBuffer();
  return Buffer.from(buf);
}

export function createUnixSocketFetch(socketPath: string): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? new Request(input, init) : new Request(input, init);
    const url = new URL(req.url);
    const body = await readRequestBody(req);
    const headers = toOutgoingHeaders(req.headers);
    if (!headers.host) headers.host = url.host || "127.0.0.1";
    if (body !== null && !headers["content-length"]) {
      headers["content-length"] = String(body.byteLength);
    }

    return await new Promise<Response>((resolveResponse, rejectResponse) => {
      const signal = req.signal;
      if (signal?.aborted) {
        rejectResponse(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
        return;
      }

      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };

      const clientReq = httpRequest(
        {
          socketPath,
          method: req.method,
          path: `${url.pathname}${url.search}`,
          headers,
        },
        (res) => {
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (value === undefined) continue;
            if (Array.isArray(value)) {
              for (const item of value) responseHeaders.append(key, item);
            } else {
              responseHeaders.set(key, value);
            }
          }
          const status = res.statusCode ?? 500;
          const statusText = res.statusMessage ?? "";
          if (req.method === "HEAD" || NULL_BODY_STATUSES.has(status)) {
            res.resume();
            done(() => resolveResponse(new Response(null, { status, statusText, headers: responseHeaders })));
            return;
          }
          const onAbortDuringBody = () => {
            res.destroy();
          };
          signal?.addEventListener("abort", onAbortDuringBody, { once: true });
          res.once("end", () => signal?.removeEventListener("abort", onAbortDuringBody));
          res.once("close", () => signal?.removeEventListener("abort", onAbortDuringBody));
          const webStream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
          done(() => resolveResponse(new Response(webStream, { status, statusText, headers: responseHeaders })));
        },
      );

      const onAbort = () => {
        const reason = signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
        clientReq.destroy(reason instanceof Error ? reason : new Error(String(reason)));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      clientReq.once("error", (err) => {
        signal?.removeEventListener("abort", onAbort);
        done(() => rejectResponse(err));
      });
      clientReq.once("close", () => {
        signal?.removeEventListener("abort", onAbort);
      });

      if (body !== null && body.byteLength > 0) {
        clientReq.end(body);
      } else {
        clientReq.end();
      }
    });
  }) as typeof fetch;
}
