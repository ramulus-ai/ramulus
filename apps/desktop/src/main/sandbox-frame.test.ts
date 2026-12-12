import { describe, expect, it } from "vitest";
import { createSandboxFrameStore, SANDBOX_FRAME_CEILING_CSP } from "./sandbox-frame.ts";

describe("createSandboxFrameStore", () => {
  it("registers HTML under unguessable tokens, serves strict headers, and allows navigation only while active", async () => {
    const store = createSandboxFrameStore();
    const { id, url } = store.register("<!doctype html><html><body><script>1</script></body></html>");
    expect(id).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(url).toBe(`ramulus-sandbox://frame/${id}`);
    expect(store.isAllowedNavigationUrl(url)).toBe(true);
    expect(store.isAllowedNavigationUrl("ramulus-sandbox://frame/unregistered-token-123456")).toBe(false);
    expect(store.isAllowedNavigationUrl(`${url}?extra=1`)).toBe(false);
    expect(store.isAllowedNavigationUrl("https://example.com/")).toBe(false);

    const res = store.handleRequest(new Request(url, { method: "GET" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-security-policy")).toBe(SANDBOX_FRAME_CEILING_CSP);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await res.text()).toContain("<script>1</script>");

    const postRes = store.handleRequest(new Request(url, { method: "POST" }));
    expect(postRes.status).toBe(405);

    expect(store.release(id)).toBe(true);
    expect(store.release(id)).toBe(false);
    expect(store.isAllowedNavigationUrl(url)).toBe(false);
    expect(store.handleRequest(new Request(url)).status).toBe(404);
  });

  it("evicts oldest documents beyond maxDocs and rejects oversized payloads", () => {
    let seq = 0;
    const store = createSandboxFrameStore({
      maxDocs: 2,
      maxBytes: 2048,
      generateId: () => `token_${String(++seq).padStart(16, "0")}`,
    });
    const a = store.register("<p>a</p>");
    const b = store.register("<p>b</p>");
    const c = store.register("<p>c</p>");

    expect(store.size()).toBe(2);
    expect(store.isAllowedNavigationUrl(a.url)).toBe(false);
    expect(store.isAllowedNavigationUrl(b.url)).toBe(true);
    expect(store.isAllowedNavigationUrl(c.url)).toBe(true);

    expect(() => store.register("x".repeat(3000))).toThrow(/maximum allowed size/i);
    store.clear();
    expect(store.size()).toBe(0);
    expect(store.isAllowedNavigationUrl(c.url)).toBe(false);
  });
});
