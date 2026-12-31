import { HostCredential } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { createMagpieReviews } from "./magpie-review.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

function setup() {
  const credentials = ["account-one", "account-two"].map((id) =>
    HostCredential.parse({
      id,
      label: id,
      kind: "custom_gateway",
      provider: "magpie",
      baseUrl: "http://127.0.0.1:1234",
      region: null,
      hint: "",
      configRevision: "v1",
      verifyStatus: "ok",
      createdAt: 1,
      updatedAt: 1,
      lastVerifiedAt: 1,
    }),
  );
  const keys = new Map(credentials.map((entry, i) => [entry.id, `synthetic-${i}`]));
  const reviews = createMagpieReviews(
    {
      get: (id) => credentials.find((entry) => entry.id === id) ?? null,
      list: () => credentials,
      readSecrets: (id) => ({ secrets: { apiKey: keys.get(id)! } }),
    },
    undefined,
    (input, init) => globalThis.fetch(input, init),
  );
  const probes: { accept(...ids: string[]): void; signal: AbortSignal; auth: string | null }[] = [];
  vi.stubGlobal(
    "fetch",
    (_url: string, options: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const signal = options.signal!;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        probes.push({
          signal,
          auth: new Headers(options.headers).get("Authorization"),
          accept: (...ids) => resolve(Response.json({ data: ids.map((id) => ({ id })) })),
        });
      }),
  );
  const [first, second] = reviews.accounts();
  const discover = (account = first!, cancel = new AbortController(), check = () => {}) =>
    reviews.routes(account, cancel.signal, check, "discover");
  return { credentials, keys, probes, reviews, discover, first: first!, second: second! };
}

it("shares simultaneous reads per account and keeps approvals independent of discovery", async () => {
  const { probes, reviews, discover, first, second } = setup();
  const a = discover();
  const b = discover();
  const c = discover(second);
  const confirmation = reviews.routes(first, new AbortController().signal, () => {}, "verify");
  expect(probes.map((probe) => probe.auth)).toEqual(["Bearer synthetic-0", "Bearer synthetic-1", "Bearer synthetic-0"]);
  probes[2]!.accept("current");
  expect(await confirmation).toEqual(["current"]);
  probes[1]!.accept("second");
  expect(await c).toEqual(["second"]);
  probes[0]!.accept("previous", "echo/synthetic-0", "echo/account-one");
  const items = await a;
  expect(items).toEqual(["previous"]);
  items.length = 0;
  expect(await b).toEqual(["previous"]);
  const refresh = discover();
  probes[3]!.accept("latest");
  expect(await refresh).toEqual(["latest"]);
});

it("shares simultaneous verification probes by account revision while keeping cancellation independent", async () => {
  const { probes, reviews, first } = setup();
  const aborted = new AbortController();
  const active = new AbortController();
  const a = reviews.routes(first, aborted.signal, () => {}, "verify");
  const b = reviews.routes(first, active.signal, () => {}, "verify");
  expect(probes).toHaveLength(1);
  aborted.abort();
  expect(probes[0]!.signal.aborted).toBe(false);
  probes[0]!.accept("current");
  await expect(a).rejects.toMatchObject({ name: "AbortError" });
  await expect(b).resolves.toEqual(["current"]);
  const next = reviews.routes(first, new AbortController().signal, () => {}, "verify");
  expect(probes).toHaveLength(2);
  probes[1]!.accept("next");
  await expect(next).resolves.toEqual(["next"]);
});

it("checks each caller and cancels the gateway read only after its last waiter leaves", async () => {
  const { probes, discover } = setup();
  const first = new AbortController();
  const check = vi
    .fn()
    .mockImplementationOnce(() => {})
    .mockImplementation(() => {
      throw Error("revoked");
    });
  const a = discover(undefined, first);
  const b = discover(undefined, undefined, check);
  const c = discover();
  first.abort();
  await expect(a).rejects.toMatchObject({ name: "AbortError" });
  expect(probes[0]!.signal.aborted).toBe(false);
  probes[0]!.accept("available");
  await expect(b).rejects.toThrow("revoked");
  expect(await c).toEqual(["available"]);
  const last = new AbortController();
  const d = discover(undefined, last);
  last.abort();
  expect(probes[1]!.signal.aborted).toBe(true);
  const e = discover();
  probes[2]!.accept("new");
  await expect(d).rejects.toMatchObject({ name: "AbortError" });
  expect(await e).toEqual(["new"]);
});

it("rejects a stale configuration or a replaced secret while a probe is running", async () => {
  const { credentials, keys, probes, reviews, discover, first } = setup();
  const old = discover();
  credentials[0]!.configRevision = "v2";
  const account = reviews.accounts()[0]!;
  const current = discover(account);
  probes[0]!.accept("stale");
  probes[1]!.accept("valid");
  await expect(old).rejects.toMatchObject({ code: "scope_changed" });
  expect(await current).toEqual(["valid"]);
  await expect(discover(first)).rejects.toMatchObject({ code: "scope_changed" });
  const rotated = discover(account);
  keys.set(account.id, "another-synthetic-key");
  probes[2]!.accept("obsolete");
  await expect(rotated).rejects.toMatchObject({ code: "scope_changed" });
});
