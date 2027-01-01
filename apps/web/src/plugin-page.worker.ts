import loadModule from "@jitl/quickjs-wasmfile-release-sync/emscripten-module";
import { QuickJSFFI } from "@jitl/quickjs-wasmfile-release-sync/ffi";
import binaryUrl from "@jitl/quickjs-wasmfile-release-sync/wasm?url";
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";
import { createPageRealm, type PageInput } from "./plugin-page-runtime.ts";

type Open = { type: "ramulus-page-worker-v1"; code: string; data: PageInput };
type Press = { revision: number; event: number };

// This is the same pinned Wasm as the isolated Host executor. Only the
// trusted loader sees fetch. No browser API is mapped into the realm.
async function open({ code, data }: Open) {
  const response = await fetch(binaryUrl, { credentials: "omit", redirect: "error", mode: "same-origin" });
  if (!response.ok) throw new Error("unavailable");
  const wasmBinary = await response.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", wasmBinary));
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (hex !== "105c3bed22d457e43e3d1c3c1c6959fda62a8fe06f0fc8a985303c3a2be72232") throw new Error("invalid_runtime");
  const wasmMemory = new WebAssembly.Memory({ initial: 256, maximum: 512 });
  const engine = await newQuickJSWASMModuleFromVariant(
    newVariant(
      { type: "sync", importFFI: async () => QuickJSFFI, importModuleLoader: async () => loadModule },
      { wasmBinary, wasmMemory },
    ),
  );
  if (engine.getWasmMemory() !== wasmMemory) throw new Error("invalid_memory");
  return createPageRealm(engine, code, data);
}

let page: ReturnType<typeof createPageRealm> | undefined;
let revision = 0;
self.onmessage = async ({ data }: MessageEvent<Open | Press>) => {
  try {
    if ("type" in data) {
      if (revision !== 0 || data.type !== "ramulus-page-worker-v1") throw new Error();
      revision = 1;
      page = await open(data);
      self.postMessage(page.draw());
    } else {
      if (!page || data.revision !== revision) throw new Error();
      revision++;
      self.postMessage(page.draw(data.event));
    }
  } catch {
    // Never send guest text, exceptions or stack traces to the Workbench.
    self.postMessage(null);
  }
};
