import { describe, expect, it, vi } from "vitest";
import { createHostClient } from "./host-client.ts";

const baseUrl = "http://127.0.0.1:4031";
const status = {
  state: "healthy",
  version: "1.2.3",
  endpoint: "http://127.0.0.1:3425",
  canOpen: true,
  sync: { state: "off", provider: null },
};

describe("Host-scoped Magpie transport", () => {
  it("uses the selected Host, strips unknown fields and never replays a lost launch acknowledgement", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ ...status, raw: "secret" }))
      .mockRejectedValueOnce(new TypeError("lost launch response"));
    const client = createHostClient({ baseUrl, token: "fixture", fetch, retryDelaysMs: [0] });
    await expect(client.magpie!.status()).resolves.toEqual(status);
    expect(String(fetch.mock.calls[0]?.[0])).toBe(`${baseUrl}/api/magpie/status`);
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Ramulus-Host fixture");
    await expect(client.magpie!.handoff!("sync")).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({ method: "POST", body: '{"surface":"sync"}', redirect: "error" });
  });

  it("sends embedded requests only to the authenticated Host, with no redirect or mutation retry", async () => {
    const id = crypto.randomUUID();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ id, bundle: "opaque", boot: "prefs", cookie: "private" }))
      .mockRejectedValueOnce(new TypeError("lost response"));
    const client = createHostClient({ baseUrl, token: "fixture", fetch, retryDelaysMs: [0] });
    expect(await client.magpie!.web!()).toEqual({ id, bundle: "opaque", boot: "prefs" });
    const input = { id, path: "api/settings", method: "POST" as const, body: "{}" };
    await expect(client.magpie!.request!(input)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[1]?.[0])).toBe(`${baseUrl}/api/magpie/web/request`);
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({
      method: "POST",
      redirect: "error",
      body: JSON.stringify({ id, path: input.path, method: "POST", body: "{}" }),
    });
  });

  it("validates projections and refuses invalid surfaces before dispatch", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ ...status, endpoint: "https://outside.example" }));
    const client = createHostClient({ baseUrl, fetch });
    await expect(client.magpie!.status()).rejects.toThrow();
    expect(() => client.magpie!.handoff!("web" as "sync")).toThrow();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("keeps admin reads on the paired identity and never exposes a launcher to devices or agents", async () => {
    const device = { token: "test", hostId: "other", dataEpoch: "epoch" };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ ...status, canOpen: false }));
    const paired = createHostClient({ baseUrl, device, fetch });
    expect(paired.magpie!.handoff).toBeUndefined();
    await paired.magpie!.status();
    const headers = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get("authorization")).toBe("Ramulus-Device test");
    expect(headers.get("x-ramulus-host")).toBe("other");
    expect(headers.get("x-ramulus-epoch")).toBe("epoch");
    expect(createHostClient({ baseUrl, agentToken: "test", fetch }).magpie).toBeUndefined();
  });
});
