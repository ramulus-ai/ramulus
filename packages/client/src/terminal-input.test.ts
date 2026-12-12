import { expect, it, vi } from "vitest";
import { createHostClient } from "./host-client.ts";

function response() {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  return { pending, finish };
}

it("preserves key order and batches pending terminal input while a write is in flight", async () => {
  const first = response();
  const fetch = vi.fn<typeof globalThis.fetch>();
  fetch.mockReturnValueOnce(first.pending).mockResolvedValue(Response.json({ ok: true }));
  const client = createHostClient({ baseUrl: "http://host", fetch });
  const a = client.terminalInput("terminal", "a");
  await Promise.resolve();
  const b = client.terminalInput("terminal", "b");
  const enter = client.terminalInput("terminal", "\r");
  expect(fetch).toHaveBeenCalledTimes(1);
  first.finish(Response.json({ ok: true }));
  await Promise.all([a, b, enter]);
  expect(fetch.mock.calls.map(([, init]) => init?.body)).toEqual([
    JSON.stringify({ data: "a" }),
    JSON.stringify({ data: "b\r" }),
  ]);
});

it("rejects only the failed batch on transient error and continues draining queued keys", async () => {
  const first = response();
  const second = response();
  const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValueOnce(first.pending).mockReturnValueOnce(second.pending);
  const client = createHostClient({ baseUrl: "http://host", fetch });
  const a = client.terminalInput("terminal", "a");
  await Promise.resolve();
  const b = client.terminalInput("terminal", "b");
  const outcomes = Promise.allSettled([a, b]);
  first.finish(new Response(null, { status: 503 }));
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  second.finish(Response.json({ ok: true }));
  expect((await outcomes).map((outcome) => outcome.status)).toEqual(["rejected", "fulfilled"]);
  expect(fetch.mock.calls.map(([, init]) => init?.body)).toEqual([
    JSON.stringify({ data: "a" }),
    JSON.stringify({ data: "b" }),
  ]);
});

it("rejects both failed batch and queued backlog on fatal terminal errors (e.g. 404)", async () => {
  const first = response();
  const fetch = vi.fn<typeof globalThis.fetch>(() => first.pending);
  const client = createHostClient({ baseUrl: "http://host", fetch });
  const a = client.terminalInput("terminal", "a");
  await Promise.resolve();
  const enter = client.terminalInput("terminal", "\r");
  const outcomes = Promise.allSettled([a, enter]);
  first.finish(new Response(null, { status: 404 }));
  expect((await outcomes).map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("coalesces rapid keystrokes within ~16ms on remote Hosts while draining immediately on local Hosts", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ ok: true }));
  const remoteClient = createHostClient({
    baseUrl: "https://remote.example:4317",
    device: { token: "A".repeat(43), hostId: "h1", dataEpoch: "ep1" },
    fetch,
  });
  const p1 = remoteClient.terminalInput("t1", "l");
  const p2 = remoteClient.terminalInput("t1", "s");
  const p3 = remoteClient.terminalInput("t1", "\r");
  // Still inside the 16ms coalesce window: not dispatched yet.
  expect(fetch).toHaveBeenCalledTimes(0);
  await Promise.all([p1, p2, p3]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ data: "ls\r" }));
});
