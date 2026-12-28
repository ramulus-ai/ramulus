// This is a packaged main-process entry, never a renderer-supplied script.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isMarkedAsUntransferable, parentPort, workerData } from "node:worker_threads";
import { type Pointer, unpack } from "./frontend-archive.ts";

export interface VerificationInput {
  pointer: Pointer;
  archive: string;
  bundled: string;
}

export type VerificationResult = Map<string, Uint8Array<ArrayBuffer>> | null;

const port = parentPort;
if (!port) throw Error("Missing frontend verification port");
const { pointer, archive, bundled } = workerData as VerificationInput;
let files: Map<string, Buffer> | undefined;
try {
  if (statSync(archive).size !== pointer.bytes) throw Error("Frontend archive changed");
  files = unpack(pointer, readFileSync(archive), (name) => readFileSync(join(bundled, name)));
} catch {
  // No filenames, untrusted data or partial files leave a failed verification.
  port.postMessage(null);
}
if (files) {
  // Expanded files share one backing store. Transfer it once, and never transfer
  // a Node buffer pool along with an unrelated small bundled asset.
  const buffers = new Set<ArrayBuffer>();
  const verified: NonNullable<VerificationResult> = new Map();
  for (const [name, bytes] of files) {
    const data =
      bytes.buffer instanceof ArrayBuffer && !isMarkedAsUntransferable(bytes.buffer)
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length)
        : Uint8Array.from(bytes);
    buffers.add(data.buffer);
    verified.set(name, data);
  }
  port.postMessage(verified, [...buffers]);
}
