import { decodePluginJson, type PluginNode, type PluginPageProgram, PluginPageTree } from "@ramulus/core";

export type PageLoader = (signal: AbortSignal) => Promise<PluginPageProgram>;
export type PageProgram = {
  load: PageLoader;
  createWorker: () => Worker;
  data: { columns: string[]; rows: (string | number)[][]; locale: string };
};

// Called only after the opaque document proves its challenge. The untrusted
// program runs in a separate Wasm realm and cannot access the document port.
export function startPageProgram(
  source: PageProgram,
  paint: (frame: { revision: number; root: object }) => void,
  fail: () => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let worker: Worker | undefined;
  let revision = 0;
  let windowStart = -Infinity;
  let presses = 0;
  let waiting = true;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const controls = new Set<string>();
  function present(item: PluginNode): object {
    const { key: _key, ...value } = item;
    if ("children" in value) return { ...value, children: value.children.map(present) };
    if ("event" in value) controls.add(value.event);
    return value;
  }
  async function open() {
    const { code } = await source.load(signal);
    if (signal.aborted) return;
    worker = source.createWorker();
    worker.onmessageerror = fail;
    worker.onerror = (error) => {
      error.preventDefault();
      fail();
    };
    worker.onmessage = ({ data }) => {
      if (signal.aborted) return;
      if (!waiting || typeof data !== "string") return fail();
      try {
        const tree = decodePluginJson(data, PluginPageTree);
        clearTimeout(deadline);
        waiting = false;
        controls.clear();
        paint({ revision: ++revision, root: present(tree) });
      } catch {
        fail();
      }
    };
    worker.postMessage({ type: "ramulus-page-worker-v1", code, data: source.data });
  }
  void open().catch(() => {
    if (!signal.aborted) fail();
  });
  return {
    press(message: string) {
      const [kind, current, event, extra] = message.split(":");
      const now = performance.now();
      if (now - windowStart >= 1000) {
        windowStart = now;
        presses = 0;
      }
      if (
        !worker ||
        waiting ||
        signal.aborted ||
        kind !== "press" ||
        current !== String(revision) ||
        !event ||
        !controls.has(event) ||
        extra !== undefined ||
        presses >= 20
      )
        return fail();
      presses++;
      waiting = true;
      deadline = setTimeout(fail, 1500);
      worker.postMessage({ revision, event: Number(event) });
    },
    close() {
      controller.abort();
      clearTimeout(deadline);
      worker?.terminate();
    },
  };
}
