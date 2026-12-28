import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { VerificationInput, VerificationResult } from "./frontend-verifier.ts";

// No worker-owned filesystem writes. Only the main process may advance a
// receipt, after rechecking the selection and receiving the complete file set.
export function verifyFrontend(input: VerificationInput, signal: AbortSignal): Promise<VerificationResult> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const entry = import.meta.url.endsWith(".ts") ? "frontend-verifier.ts" : "frontend-verifier.js";
    const worker = new Worker(join(import.meta.dirname, entry), {
      name: "frontend-verifier",
      workerData: input,
      execArgv: [],
    });
    let result: VerificationResult | undefined;
    let failure: Error | undefined;
    const stop = () => {
      clearTimeout(deadline);
      signal.removeEventListener("abort", stop);
      failure ??= new Error("Frontend verification interrupted");
      // A synchronous native read can outlive terminate(). Release the bundled
      // launch immediately. This worker has no ability to commit a receipt.
      reject(failure);
      worker.unref();
      void worker.terminate().catch(() => {});
    };
    const deadline = setTimeout(stop, 30_000);
    signal.addEventListener("abort", stop, { once: true });
    worker.once("message", (files: VerificationResult) => {
      if (!failure) result = files;
    });
    worker.once("messageerror", stop);
    worker.once("error", (error) => {
      failure = error instanceof Error ? error : new Error("Frontend verifier failed", { cause: error });
    });
    worker.once("exit", (code) => {
      clearTimeout(deadline);
      signal.removeEventListener("abort", stop);
      if (failure || code !== 0 || result === undefined)
        reject(failure ?? new Error("Frontend verifier exited without a result"));
      else resolve(result);
    });
  });
}
