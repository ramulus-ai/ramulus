// Pooled background Web Worker for offloading heavy file parsing (large CSV/TSV) off the main thread.
import { parseCsvSync } from "./csv.ts";
import type { ParseWorkerRequest, ParseWorkerResponse } from "./parse-client.ts";

self.onmessage = (event: MessageEvent<ParseWorkerRequest>) => {
  if (event.origin && event.origin !== self.location?.origin) return;
  const req = event.data;
  try {
    if (req.op === "parseCsv") {
      const result = parseCsvSync(req.text, req.path, req.delimiter);
      const response: ParseWorkerResponse = { id: req.id, ok: true, op: "parseCsv", result };
      self.postMessage(response);
      return;
    }
    const response: ParseWorkerResponse = { id: req.id, ok: false, error: "Unsupported parse operation" };
    self.postMessage(response);
  } catch (err: unknown) {
    const response: ParseWorkerResponse = {
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(response);
  }
};
