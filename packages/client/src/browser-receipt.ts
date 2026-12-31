import { HostRequestError } from "./errors.ts";

// A lost HTTP reply can still be confirmed by this exact write's socket
// receipt. A denial is final. Never issue the write a second time.
export async function withBrowserReceipt<T>(
  signal: AbortSignal | undefined,
  graceMs: number,
  listen: (confirm: (result: T) => void) => () => void,
  write: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const done = new AbortController();
  const transport = signal ? AbortSignal.any([signal, done.signal]) : done.signal;
  let remove!: () => void;
  const receipt = new Promise<T>((resolve) => {
    remove = listen(resolve);
  });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const request = write(transport).catch((error) => {
      const lost =
        error instanceof TypeError ||
        (error instanceof Error && error.name === "TimeoutError") ||
        (error instanceof HostRequestError && error.code === "http_error" && [502, 503, 504].includes(error.status));
      if (!lost || transport.aborted) throw error;
      return new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(error), graceMs);
        transport.addEventListener("abort", () => reject(transport.reason), { once: true });
      });
    });
    return await Promise.race([receipt, request]);
  } finally {
    clearTimeout(deadline);
    remove();
    // Retire the HTTP reader immediately if the socket confirmed delivery.
    done.abort();
  }
}
