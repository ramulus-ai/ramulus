import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { digest } from "./frontend-archive.ts";
import { frontendPatches, rendererResponse } from "./frontend-patch.ts";
import { startupProbe } from "./startup-probe.ts";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { force: true, recursive: true });
});

function fixture(reuse = false) {
  const home = mkdtempSync(join(tmpdir(), "renderer-"));
  homes.push(home);
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const key = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const now = Date.now();
  const identity = { target: "desktop" as const, channel: "stable" as const, shell: "1.2.3" };
  const entry = join(home, "index.html");
  const body = Buffer.from("patched");
  const bundled = Buffer.from("shared");
  if (reuse) writeFileSync(join(home, "shared.js"), bundled);
  const index = Buffer.from(
    JSON.stringify([
      ["index.html", body.length, digest(body), false],
      ...(reuse ? [["shared.js", bundled.length, digest(bundled), true]] : []),
    ]),
  );
  const n = Buffer.alloc(4);
  n.writeUInt32BE(index.length);
  const archive = gzipSync(Buffer.concat([n, index, body]));
  const pointer = {
    protocol: 1,
    ...identity,
    issued: now - 500,
    expires: now + 120000,
    sequence: 1,
    percent: 100,
    commit: "a".repeat(40),
    digest: digest(archive),
    bytes: archive.length,
    index: digest(index),
  };
  const make = (patch: Record<string, unknown> = {}) => {
    const payload = JSON.stringify({ ...pointer, ...patch });
    return { payload, signature: sign("sha256", Buffer.from(payload), keys.privateKey).toString("base64") };
  };
  let response = make();
  let data = archive;
  let enabled = true;
  const request = vi.fn(async (url: Parameters<typeof fetch>[0]) => {
    if (String(url).endsWith("/index.json")) return Response.json(response);
    return new Response(new Uint8Array(data));
  });
  const start = () => frontendPatches({ ...identity, home, key, entry, enabled: () => enabled, request });
  return {
    start,
    req: new Request(pathToFileURL(entry)),
    request,
    make,
    offer: (p: Record<string, unknown>) => {
      response = make(p);
    },
    corrupt: () => {
      data = Buffer.alloc(data.length);
    },
    disable: () => {
      enabled = false;
    },
    file: join(home, "frontend-v1", "stable", "1.2.3", `${pointer.digest}.gz`),
  };
}

it("snapshots only the requested slice and sends no body on HEAD", async () => {
  const bytes = Buffer.from("before:verified:after");
  const files = new Map([["index.html", bytes.subarray(7, 15)]]);
  const root = "file:///renderer/";
  const url = new URL("index.html", root);
  const response = rendererResponse(root, files, new Request(url));
  bytes.fill(0);
  expect(await response?.text()).toBe("verified");
  expect(rendererResponse(root, files, new Request(url, { method: "HEAD" }))?.body).toBeNull();
});

it("validates all changed and bundled bytes in a worker before recording a trial", async () => {
  const { start, file, req } = fixture(true);
  const launcher = start();
  const state = () => JSON.parse(readFileSync(join(dirname(file), "state.json"), "utf8")).phase;
  const { signal } = new AbortController();
  expect(launcher.bootInWorker(signal)).toBeUndefined();
  await launcher.check();
  const sample = { archiveBytes: 0, verifiedFiles: 0, verifiedBytes: 0 };
  const pending = launcher.bootInWorker(signal, sample);
  expect(launcher.bootInWorker(signal)).toBeUndefined();
  expect(launcher.boot()).toBeUndefined();
  expect(state()).toBe("staged");
  expect(launcher.testing()).toBe(false);
  const serve = (await pending)!;
  expect(state()).toBe("trial");
  expect(sample).toMatchObject({ verifiedFiles: 2, verifiedBytes: 13 });
  expect(await serve(req)?.text()).toBe("patched");
  expect(await serve(new Request(new URL("./shared.js", req.url)))?.text()).toBe("shared");
  expect(serve(new Request("file:///outside/asset.js"))).toBeNull();
  expect(serve(req)?.headers.get("content-security-policy")).toContain("script-src 'self'");
  launcher.finish(true);
  expect(state()).toBe("active");
  expect(await start().bootInWorker(signal)).toBeDefined();
  writeFileSync(file, "bad");
  await expect(start().bootInWorker(signal)).rejects.toThrow("Invalid frontend archive");
  expect(state()).toBe("rejected");
  expect(start().bootInWorker(signal)).toBeUndefined();
  expect(await serve(req)?.text()).toBe("patched");
});

it("does not serve even a verified index when a bundled asset was replaced", async () => {
  const { start, file } = fixture(true);
  await start().check();
  writeFileSync(join(dirname(file), "../../..", "shared.js"), "broken");
  await expect(start().bootInWorker(new AbortController().signal)).rejects.toThrow("Invalid frontend archive");
  expect(start().boot()).toBeUndefined();
});

it("releases a timed-out launch without consuming the staged release", async () => {
  const { start, file } = fixture();
  const launcher = start();
  await launcher.check();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pending = launcher.bootInWorker(new AbortController().signal);
    vi.advanceTimersByTime(30_000);
    await expect(pending).rejects.toThrow("interrupted");
    expect(launcher.testing()).toBe(false);
    expect(JSON.parse(readFileSync(join(dirname(file), "state.json"), "utf8")).phase).toBe("staged");
    expect(launcher.boot()).toBeDefined();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["shutdown", "pause", "withdrawal"])("abandons a stale worker result on %s", async (why) => {
  const { start, file, make, disable } = fixture();
  const launcher = start();
  await launcher.check();
  const state = join(dirname(file), "state.json");
  const controller = new AbortController();
  const pending = launcher.bootInWorker(controller.signal);
  if (why === "shutdown") controller.abort();
  if (why === "pause") disable();
  if (why === "withdrawal") {
    const receipt = make({ sequence: 2, digest: null, bytes: 0, index: null });
    writeFileSync(state, JSON.stringify({ receipt, phase: "bundled" }));
  }
  if (why === "shutdown") await expect(pending).rejects.toThrow("interrupted");
  else expect(await pending).toBeUndefined();
  expect(launcher.testing()).toBe(false);
  expect(JSON.parse(readFileSync(state, "utf8")).phase).toBe(why === "withdrawal" ? "bundled" : "staged");
  if (why === "shutdown") expect(launcher.boot()).toBeDefined();
});

it("measures empty, verified and corrupt selections without serving a failed archive", async () => {
  const { start, file, req } = fixture();
  const sample = () => ({ archiveBytes: 0, verifiedFiles: 0, verifiedBytes: 0 });
  const empty = sample();
  expect(start().boot(empty)).toBeUndefined();
  expect(empty).toEqual(sample());
  await start().check();
  const normal = sample();
  const launcher = start();
  const serve = launcher.boot(normal);
  expect(normal).toEqual({ archiveBytes: expect.any(Number), verifiedFiles: 1, verifiedBytes: 7 });
  expect(normal.archiveBytes).toBeGreaterThan(0);
  expect(await serve?.(req)?.text()).toBe("patched");
  launcher.finish(true);
  writeFileSync(file, "bad");
  const corrupt = sample();
  expect(() => start().boot(corrupt)).toThrow();
  expect(corrupt.verifiedFiles).toBe(0);
  expect(corrupt.verifiedBytes).toBe(0);
  expect(start().boot()).toBeUndefined();
});

it("records a bounded, anonymous startup sample and stops all sampling", () => {
  vi.useFakeTimers();
  try {
    const emit = vi.fn();
    const primary = { name: "private" },
      extra = { name: "private" };
    const probe = startupProbe(() => 123, emit, Date.now);
    probe.beginSelection();
    vi.advanceTimersByTime(20);
    probe.selected("verified");
    probe.load(primary, false);
    probe.ipc(primary);
    probe.paintReady(primary);
    vi.advanceTimersByTime(10);
    probe.interactive(primary);
    probe.load(extra, true);
    probe.ipc(extra);
    vi.advanceTimersByTime(45_000);
    probe.finish();
    expect(emit).toHaveBeenCalledOnce();
    const line = emit.mock.calls[0]?.[0];
    expect(line).not.toContain("private");
    expect(JSON.parse(line)).toMatchObject({
      selectionMs: 20,
      outcome: "verified",
      sampledWorkingSetPeakKiB: 123,
      windows: [
        { background: false, callsBeforePrimaryReady: 1, calls: 1 },
        { background: true, callsBeforePrimaryReady: 0, calls: 1 },
      ],
    });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("activates only at launch, keeps the renderer origin, and retains the signed bytes offline", async () => {
  const { start, req, request, file } = fixture();
  const one = start();
  expect(one.boot()).toBeUndefined();
  await one.check();
  const two = start();
  const serve = two.boot()!;
  expect(await serve(req)?.text()).toBe("patched");
  expect(serve(req)?.headers.get("content-security-policy")).toContain("script-src 'self'");
  expect(serve(new Request("file:///other/index.html"))).toBeNull();
  expect(serve(new Request(new URL("./missing.js", req.url)))?.status).toBe(404);
  expect(two.testing()).toBe(true);
  two.finish(true);
  expect(start().boot()).toBeDefined();
  expect(request).toHaveBeenCalledTimes(3);
  writeFileSync(file, "damaged");
  expect(() => start().boot()).toThrow();
  expect(start().boot()).toBeUndefined();
  expect(await serve(req)?.text()).toBe("patched");
});

it.each([false, true])("quarantines failed boots without retrying the same release (crash=%s)", async (crash) => {
  const { start, offer, request } = fixture();
  await start().check();
  const trial = start();
  expect(trial.boot()).toBeDefined();
  if (!crash) trial.finish(false);
  expect(start().boot()).toBeUndefined();
  await start().check();
  expect(request).toHaveBeenCalledTimes(4);
  expect(start().boot()).toBeUndefined();
  offer({ sequence: 2 });
  await start().check();
  expect(start().boot()).toBeDefined();
});

it("honors a signed restore and rejects a replay or a cross-channel packet", async () => {
  const { start, offer } = fixture();
  await start().check();
  const trial = start();
  trial.boot();
  trial.finish(true);
  offer({ sequence: 2, digest: null, index: null, bytes: 0 });
  await trial.check();
  expect(start().boot()).toBeUndefined();
  offer({ sequence: 1 });
  await start().check();
  expect(start().boot()).toBeUndefined();
  offer({ sequence: 3, channel: "nightly" });
  await expect(start().check()).rejects.toThrow();
});

it("keeps the built-in entry on opt-out, expiry, bad bytes or withdrawal while downloading", async () => {
  const { start, request, make, offer, disable, corrupt } = fixture();
  offer({ expires: Date.now() - 1 });
  await expect(start().check()).rejects.toThrow();
  request.mockResolvedValueOnce(Response.json(make())).mockImplementationOnce(async () => {
    offer({ sequence: 2, percent: 0 });
    return request("https://example.invalid/archive");
  });
  await start().check();
  expect(start().boot()).toBeUndefined();
  offer({ sequence: 3 });
  corrupt();
  await expect(start().check()).rejects.toThrow(/digest/);
  expect(start().boot()).toBeUndefined();
  disable();
  request.mockClear();
  await start().check();
  expect(request).not.toHaveBeenCalled();
});
