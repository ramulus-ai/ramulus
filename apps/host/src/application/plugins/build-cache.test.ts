import { expect, it, vi } from "vitest";
import { type BuildResult, digestOf } from "./build.ts";
import { cachedBuilder } from "./build-cache.ts";

it("keeps only successful script outputs in a bounded, private LRU and copies returns", async () => {
  const scope = { workspace: "w", draft: "d", owner: "actor" };
  const program = "export default 42;";
  const script = { runtime: "quickjs-wasm-v1" as const, programDigest: digestOf(program), actions: [], view: false };
  const success: BuildResult = {
    ok: true,
    digest: digestOf(JSON.stringify(script)),
    script,
    program,
    lockDigest: digestOf("lock"),
  };
  const build = vi.fn(async (): Promise<BuildResult> => structuredClone(success));
  const cache = cachedBuilder(build, "test", 2 * (Buffer.byteLength(JSON.stringify(success)) + 64));
  const call = (s: string, context = scope) =>
    cache(new Map([["plugin.ts", s]]), new AbortController().signal, context);
  const first = await call("one");
  if (!first.ok) throw Error();
  first.script.view = true;
  expect(await call("one")).toEqual(success);
  await call("two");
  await call("one");
  await call("three");
  expect(build).toHaveBeenCalledTimes(3);
  await call("two");
  await call("two", { ...scope, owner: "second" });
  await call("two", { ...scope, workspace: "other" });
  expect(build).toHaveBeenCalledTimes(6);
  build.mockResolvedValueOnce({ ok: false, diagnostic: { code: "interrupted", retry: "edit" } });
  expect((await call("bad")).ok).toBe(false);
  expect((await call("bad")).ok).toBe(true);
  expect(build).toHaveBeenCalledTimes(8);
  const pending = call("late");
  cache.clear?.(scope.workspace, scope.draft);
  await pending;
  await call("late");
  expect(build).toHaveBeenCalledTimes(10);
  cache.clear?.();
  await call("late");
  expect(build).toHaveBeenCalledTimes(11);
  await expect(cache(new Map(), AbortSignal.abort(), scope)).rejects.toMatchObject({ name: "AbortError" });
});
