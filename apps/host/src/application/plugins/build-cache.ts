import { type BuildResult, digestOf, type PluginBuilder } from "./build.ts";

/** Per Host and authorization scope. Only serialized successful script results
 * survive a build. No live module instance or approval is cached. */
export function cachedBuilder(build: PluginBuilder, toolchain: string, capacity = 4 * 1024 * 1024): PluginBuilder {
  const cache = new Map<string, { workspace: string; draft: string; record: string }>();
  let bytes = 0;
  let generation = 0;
  const compile: PluginBuilder = async (sources, signal, scope) => {
    signal.throwIfAborted();
    if (!scope || capacity <= 0) return build(sources, signal, scope);
    const files = [...sources]
      .map(([name, content]) => [name, digestOf(content)] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const key = digestOf(JSON.stringify([toolchain, scope, files]));
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return JSON.parse(hit.record) as BuildResult;
    }
    const started = generation;
    const output = await build(sources, signal, scope);
    signal.throwIfAborted();
    if (output.ok && started === generation && !cache.has(key)) {
      const record = JSON.stringify(output);
      const size = Buffer.byteLength(record) + key.length;
      if (size > capacity) return output;
      for (const [id, data] of cache) {
        if (cache.size < 128 && size + bytes <= capacity) break;
        bytes -= Buffer.byteLength(data.record) + id.length;
        cache.delete(id);
      }
      cache.set(key, { workspace: scope.workspace, draft: scope.draft, record });
      bytes += size;
    }
    return output;
  };
  compile.clear = (workspace, draft) => {
    // An in-flight build must not repopulate data cleared on logout or deletion.
    generation++;
    for (const [id, data] of cache) {
      if ((workspace && workspace !== data.workspace) || (draft && draft !== data.draft)) continue;
      bytes -= Buffer.byteLength(data.record) + id.length;
      cache.delete(id);
    }
    build.clear?.(workspace, draft);
  };
  compile.close = () => {
    generation++;
    cache.clear();
    bytes = 0;
    build.close?.();
  };
  return compile;
}
