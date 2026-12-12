// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { pairedCache } from "./paired-cache.ts";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it("switches projection and SSE namespaces only after a confirmed exchange", async () => {
  const origin = "http://localhost";
  const read = () => pairedCache({ pair: vi.fn() }, origin, false);
  const original = read();
  const client = { pair: vi.fn().mockRejectedValueOnce(new Error("invalid")).mockResolvedValue(undefined) };
  const pending = pairedCache(client, origin, true);
  expect(pending.treeCacheKey).not.toBe(original.treeCacheKey);
  expect(pending.skipInitialCache).toBe(true);
  await expect(client.pair("bad")).rejects.toThrow();
  expect(read().treeCacheKey).toEqual(original.treeCacheKey);
  expect(original.isCurrentCacheScope()).toBe(true);
  expect(pending.isCurrentCacheScope()).toBe(false);
  await client.pair("private-code");
  expect(original.isCurrentCacheScope()).toBe(false);
  expect(pending.isCurrentCacheScope()).toBe(true);
  expect(read()).toMatchObject({
    treeCacheKey: pending.treeCacheKey,
    sharedSseKey: pending.sharedSseKey,
    grantId: pending.grantId,
    skipInitialCache: false,
  });
  expect(read().sharedSseKey).not.toContain("private-code");
  expect(pairedCache({ pair: vi.fn() }, origin, true).grantId).not.toEqual(read().grantId);
});

it("keeps a second successful exchange isolated from a late writer in the first tab", async () => {
  const client = { pair: vi.fn().mockResolvedValue(undefined) };
  const first = pairedCache(client, location.origin, true);
  await client.pair("first");
  const other = { pair: vi.fn().mockResolvedValue(undefined) };
  const second = pairedCache(other, location.origin, true);
  expect(first.isCurrentCacheScope()).toBe(true);
  await other.pair("second");
  expect(first.isCurrentCacheScope()).toBe(false);
  expect(second.isCurrentCacheScope()).toBe(true);
  expect(first.sharedSseKey).not.toBe(second.sharedSseKey);
});
