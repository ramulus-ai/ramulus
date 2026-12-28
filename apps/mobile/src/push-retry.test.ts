import { type ConnectionStatus, createHostClient, HostRequestError } from "@ramulus/client";
import { PushTokenRegistration } from "@ramulus/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHostDirectoryPushTargets, installMobilePushBridge, type PushRegistrableHostClient } from "./push.ts";

type Target = { hostKey: string; client: PushRegistrableHostClient };

async function setup(...targets: Target[]) {
  return { ...(await setupBridge(() => targets)), targets };
}

function directory(
  client: PushRegistrableHostClient,
  connection: ConnectionStatus = "live",
  reference: string | null = null,
) {
  const source = { key: "one", local: false, enabled: true, connection, client, reference, publicKey: "host-key" };
  const getConnectedHosts = createHostDirectoryPushTargets({
    getState: () => ({ hostSources: [source] }),
    directory: { clientForHost: (key) => (key === source.key ? source.client : undefined) },
  });
  return { source, getConnectedHosts };
}

// Each SDK client is bound to one Host grant. POST upserts one token and
// leaves all other installations' rows and notification preferences intact.
function pushGrant() {
  const rows = new Map<string, PushTokenRegistration>();
  const register = async (input: PushTokenRegistration, _signal?: AbortSignal) => {
    rows.set(input.token, input);
    return { ok: true };
  };
  const loseReceipt = async (input: PushTokenRegistration) => {
    await register(input);
    throw new Error("lost receipt");
  };
  const unregister = async (token: string, _signal?: AbortSignal) => {
    rows.delete(token);
    return { ok: true };
  };
  const client = { registerPushToken: vi.fn(register), unregisterPushToken: vi.fn(unregister) };
  return { rows, register, loseReceipt, unregister, client };
}

function gate() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pending, release };
}

async function startBridge(getConnectedHosts: ReturnType<typeof createHostDirectoryPushTargets>) {
  let emit!: (event: { value: string }) => void;
  vi.stubGlobal("Capacitor", {
    Plugins: {
      PushNotifications: {
        checkPermissions: async () => ({ receive: "granted" }),
        addListener(name: string, listener: typeof emit) {
          if (name === "registration") emit = listener;
          return { remove() {} };
        },
      },
    },
  });
  const bridge = installMobilePushBridge({ getConnectedHosts, platform: "ios" });
  await vi.advanceTimersByTimeAsync(0);
  return { bridge, token: (value: string) => emit({ value }) };
}

async function setupBridge(getConnectedHosts: ReturnType<typeof createHostDirectoryPushTargets>) {
  const push = await startBridge(getConnectedHosts);
  await push.bridge.syncPreferences({});
  push.token("original-token");
  await vi.advanceTimersByTimeAsync(0);
  return push;
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("backs off separately across 100 unrelated updates and recovers without another tree event", async () => {
  const attempts: number[] = [];
  let online = false;
  const healthy = vi.fn(async () => ({ ok: true }));
  const { bridge } = await setup(
    {
      hostKey: "offline",
      client: {
        async registerPushToken() {
          attempts.push(Date.now());
          if (!online) throw new Error("network");
        },
      },
    },
    { hostKey: "live", client: { registerPushToken: healthy } },
  );
  for (let i = 0; i < 100; i++) {
    await vi.advanceTimersByTimeAsync(300);
    await bridge.syncHosts();
  }
  expect(attempts.map((t) => t - (attempts[0] ?? 0))).toEqual([0, 1000, 3000, 7000, 15000]);
  expect(healthy).toHaveBeenCalledTimes(1);
  online = true;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(attempts).toHaveLength(6);
  expect(vi.getTimerCount()).toBe(0);
  bridge.dispose();
});

it("keeps the original retry deadline and exponent across directory reconnects and offline expiry", async () => {
  const registerPushToken = vi.fn(async () => ({ ok: false }));
  const { source, getConnectedHosts } = directory({ registerPushToken });
  const { bridge } = await setupBridge(getConnectedHosts);

  for (let i = 0; i < 10; i++) {
    source.connection = i % 2 ? "connecting" : "reconnecting";
    await bridge.syncHosts();
    await vi.advanceTimersByTimeAsync(90);
    source.connection = "live";
    await bridge.syncHosts();
  }
  await vi.advanceTimersByTimeAsync(99);
  expect(registerPushToken).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(registerPushToken).toHaveBeenCalledTimes(2);

  source.connection = "reconnecting";
  await bridge.syncHosts();
  await vi.advanceTimersByTimeAsync(5000);
  expect(registerPushToken).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
  source.connection = "live";
  await bridge.syncHosts();
  await vi.advanceTimersByTimeAsync(3999);
  expect(registerPushToken).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(registerPushToken).toHaveBeenCalledTimes(4);
  bridge.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("backs off an interrupted request and ignores its late success on the same client", async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const registerPushToken = vi.fn(async (_input: PushTokenRegistration, _signal?: AbortSignal) => ({ ok: false }));
  registerPushToken.mockImplementationOnce(async () => {
    await pending;
    return { ok: true };
  });
  const { source, getConnectedHosts } = directory({ registerPushToken });
  const { bridge } = await setupBridge(getConnectedHosts);
  source.connection = "reconnecting";
  await bridge.syncHosts();
  expect(registerPushToken.mock.calls[0]?.[1]?.aborted).toBe(true);
  source.connection = "live";
  await bridge.syncHosts();
  expect(registerPushToken).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(registerPushToken).toHaveBeenCalledTimes(2);
  finish();
  await vi.advanceTimersByTimeAsync(1999);
  expect(registerPushToken).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(registerPushToken).toHaveBeenCalledTimes(3);
  bridge.dispose();
});

it("syncs changed intent on reconnect and drops retries on credential changes, revocation or disable", async () => {
  const registerPushToken = vi.fn(async () => ({ ok: false }));
  const { source, getConnectedHosts } = directory({ registerPushToken });
  const { bridge, token } = await setupBridge(getConnectedHosts);
  source.connection = "reconnecting";
  token("replacement-token");
  await bridge.syncPreferences({ locale: "zh-CN" });
  expect(registerPushToken).toHaveBeenCalledTimes(1);
  source.connection = "live";
  await bridge.syncHosts();
  expect(registerPushToken).toHaveBeenCalledTimes(2);
  expect(registerPushToken).toHaveBeenLastCalledWith(
    expect.objectContaining({ token: "replacement-token", locale: "zh-CN" }),
    expect.any(AbortSignal),
  );

  source.connection = "connecting";
  const replacement = vi.fn(async () => ({ ok: false }));
  source.client = { registerPushToken: replacement };
  await bridge.syncHosts();
  expect(vi.getTimerCount()).toBe(0);
  expect(replacement).not.toHaveBeenCalled();
  source.connection = "live";
  await bridge.syncHosts();
  expect(replacement).toHaveBeenCalledTimes(1);
  source.connection = "unauthorized";
  await bridge.syncHosts();
  expect(vi.getTimerCount()).toBe(0);
  source.connection = "live";
  await bridge.syncHosts();
  expect(replacement).toHaveBeenCalledTimes(2);
  source.enabled = false;
  await bridge.syncHosts();
  expect(vi.getTimerCount()).toBe(0);
  bridge.dispose();
});

it("waits for a live directory client before prompting for push permission", async () => {
  const { source, getConnectedHosts } = directory({ registerPushToken: vi.fn() }, "reconnecting");
  const requestPermissions = vi.fn(async () => ({ receive: "granted" }));
  const push = { checkPermissions: async () => ({ receive: "prompt" }), requestPermissions };
  vi.stubGlobal("Capacitor", { Plugins: { PushNotifications: push } });
  const bridge = installMobilePushBridge({ getConnectedHosts, platform: "ios" });
  await vi.advanceTimersByTimeAsync(0);
  expect(getConnectedHosts()).toEqual([]);
  expect(requestPermissions).not.toHaveBeenCalled();
  source.connection = "live";
  await Promise.all([bridge.syncHosts(), bridge.syncHosts()]);
  expect(requestPermissions).toHaveBeenCalledTimes(1);
  bridge.dispose();
});

it("waits for saved preferences before the first directory POST when the token arrives early", async () => {
  const { client } = pushGrant();
  const { bridge, token } = await startBridge(directory(client).getConnectedHosts);
  token("original-token");
  await vi.advanceTimersByTimeAsync(300);
  await bridge.syncHosts();
  token("latest-token");
  await vi.advanceTimersByTimeAsync(200);
  expect(bridge.getToken()).toBe("latest-token");
  expect(client.registerPushToken).not.toHaveBeenCalled();
  const prefs = {
    locale: "zh-CN",
    mutedEvents: ["failed"],
    mutedKinds: ["plan.failed"],
    dndUntil: 1_900_000_000_000,
    quietHours: { enabled: true, start: "22:30", end: "08:00", allowUrgent: true },
  } satisfies Partial<PushTokenRegistration>;
  await bridge.syncPreferences(prefs);
  await bridge.syncHosts();
  expect(client.registerPushToken).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ token: "latest-token", ...prefs }),
    expect.any(AbortSignal),
  );
  expect(client.unregisterPushToken).not.toHaveBeenCalled();
  bridge.dispose();
});

const pairedReference = encodeURIComponent(JSON.stringify(["one", "epoch", "grant-one"]));

it("retires A after a muted cold start", async () => {
  const grant = pushGrant();
  const calls: [string | undefined, string][] = [];
  // Recreate the SDK client, directory and bridge on every launch. Only the
  // installation's storage and the grant's per-token Host rows survive.
  const launch = () => {
    const client = createHostClient({
      baseUrl: "https://host.example",
      requestTimeoutMs: 0,
      fetch: async (_, init) => {
        const body = JSON.parse(String(init?.body));
        calls.push([init?.method, body.token]);
        return Response.json(
          init?.method === "DELETE"
            ? await grant.unregister(body.token)
            : await grant.register(PushTokenRegistration.parse(body)),
        );
      },
    });
    return startBridge(directory(client, "live", pairedReference).getConnectedHosts);
  };
  const first = await launch();
  first.token("original-token");
  await first.bridge.syncPreferences({});
  first.bridge.dispose();

  const second = await launch();
  second.token("original-token");
  await vi.advanceTimersByTimeAsync(300);
  second.token("rotated-token");
  await vi.advanceTimersByTimeAsync(200);
  expect(calls).toEqual([["POST", "original-token"]]);
  expect([...grant.rows.keys()]).toEqual(["original-token"]);
  expect(grant.rows.get("original-token")?.mutedKinds).toBeUndefined();
  await second.bridge.syncPreferences({ mutedKinds: ["companion.message"] });
  expect(calls).toEqual([
    ["POST", "original-token"],
    ["POST", "rotated-token"],
    ["DELETE", "original-token"],
  ]);
  expect([...grant.rows.keys()]).toEqual(["rotated-token"]);
  expect(grant.rows.get("rotated-token")?.mutedKinds).toEqual(["companion.message"]);
  second.bridge.dispose();

  const third = await launch();
  third.token("rotated-token");
  await third.bridge.syncPreferences({ mutedKinds: ["companion.message"] });
  expect(calls.slice(3)).toEqual([["POST", "rotated-token"]]);
  third.bridge.dispose();
});

it.each(["same grant", "new grant"])("protects legacy A when B hangs across restart (%s)", async (restart) => {
  // Legacy builds left an unmuted Host row but no installation-scoped receipt.
  const original = pushGrant();
  const legacy = { platform: "ios", deviceLabel: "Ramulus iOS", token: "legacy-token" } satisfies PushTokenRegistration;
  await original.register(legacy);
  const receipt = gate();
  original.client.registerPushToken.mockImplementationOnce(async (input) => {
    const result = await original.register(input);
    await receipt.pending;
    return result;
  });
  const muted = { mutedKinds: ["companion.message"] } satisfies Partial<PushTokenRegistration>;
  const upgrade = await startBridge(directory(original.client, "live", pairedReference).getConnectedHosts);
  upgrade.token(legacy.token);
  upgrade.token("rotated-token");
  const pending = upgrade.bridge.syncPreferences(muted);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(original.client.registerPushToken).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ token: "rotated-token", ...muted }),
    expect.any(AbortSignal),
  );
  expect(original.rows.get("rotated-token")).toMatchObject(muted);
  expect(original.client.unregisterPushToken).not.toHaveBeenCalled();

  // Start with only the storage available at the interruption, before any teardown or late response.
  const same = restart === "same grant";
  const next = same ? original : pushGrant();
  const otherPhone = { ...legacy, token: "another-phone" };
  await next.register(otherPhone);
  const reference = same ? pairedReference : encodeURIComponent(JSON.stringify(["one", "epoch", "grant-two"]));
  const current = same ? "rotated-token" : "new-token";
  const resumed = await startBridge(directory({ ...next.client }, "live", reference).getConnectedHosts);
  resumed.token(current);
  await resumed.bridge.syncPreferences(muted);
  upgrade.bridge.dispose();
  receipt.release();
  await pending;
  expect(original.rows.get(legacy.token)).toEqual(legacy);
  expect(original.client.unregisterPushToken).not.toHaveBeenCalled();
  expect(next.client.registerPushToken.mock.calls.map(([input]) => input.token)).toEqual(
    same ? ["rotated-token", "rotated-token"] : ["new-token"],
  );
  expect(next.client.unregisterPushToken).not.toHaveBeenCalled();
  resumed.bridge.dispose();

  // A later rotation may retire the confirmed replacement alone.
  const last = await startBridge(directory({ ...next.client }, "live", reference).getConnectedHosts);
  last.token("final-token");
  await last.bridge.syncPreferences(muted);
  expect(next.client.unregisterPushToken).toHaveBeenCalledExactlyOnceWith(current, expect.any(AbortSignal));
  expect(original.rows.get(legacy.token)).toEqual(legacy);
  expect(next.rows.get(otherPhone.token)).toEqual(otherPhone);
  expect(next.rows.has(current)).toBe(false);
  expect(next.rows.get("final-token")).toMatchObject(muted);
  expect(vi.getTimerCount()).toBe(0);
  last.bridge.dispose();
});

it("resumes cleanup after offline restart", async () => {
  const { client, rows } = pushGrant();
  const first = await setupBridge(directory(client, "live", pairedReference).getConnectedHosts);
  first.bridge.dispose();
  const offline = directory({ ...client }, "reconnecting", pairedReference);
  const second = await startBridge(offline.getConnectedHosts);
  second.token("rotated-token");
  await second.bridge.syncPreferences({ mutedEvents: ["failed"] });
  expect(client.registerPushToken).toHaveBeenCalledTimes(1);
  client.registerPushToken.mockResolvedValueOnce({ ok: false });
  const deletion = gate();
  client.unregisterPushToken.mockImplementationOnce(async () => {
    await deletion.pending;
    return { ok: false };
  });
  offline.source.connection = "live";
  await second.bridge.syncHosts();
  await vi.advanceTimersByTimeAsync(999);
  expect(client.unregisterPushToken).not.toHaveBeenCalled();
  expect([...rows.keys()]).toEqual(["original-token"]);
  await vi.advanceTimersByTimeAsync(1);
  expect([...rows.keys()]).toEqual(["original-token", "rotated-token"]);
  second.bridge.dispose();
  expect(client.unregisterPushToken.mock.calls[0]?.[1]?.aborted).toBe(true);
  deletion.release();

  const third = await startBridge(directory({ ...client }, "live", pairedReference).getConnectedHosts);
  third.token("rotated-token");
  await third.bridge.syncPreferences({ mutedEvents: ["failed"] });
  expect([...rows.keys()]).toEqual(["rotated-token"]);
  expect(client.unregisterPushToken.mock.calls.map(([token]) => token)).toEqual(["original-token", "original-token"]);
  expect(vi.getTimerCount()).toBe(0);
  third.bridge.dispose();
});

it.each(["grant", "Host key", "Host identity", "installation", "revocation", "missing reference"])(
  "isolates receipts on %s",
  async (change) => {
    const original = pushGrant();
    const first = await setupBridge(directory(original.client, "live", pairedReference).getConnectedHosts);
    first.bridge.dispose();
    if (change === "installation") localStorage.clear();
    if (change === "revocation") {
      const revoked = await startBridge(directory(original.client, "unauthorized", pairedReference).getConnectedHosts);
      await revoked.bridge.syncHosts();
      revoked.bridge.dispose();
    }
    const next = pushGrant();
    const other = {
      platform: "ios",
      token: "original-token",
      mutedEvents: ["completed"],
    } satisfies PushTokenRegistration;
    await next.register(other);
    const { source, getConnectedHosts } = directory(next.client, "live", pairedReference);
    if (change === "grant") source.reference = encodeURIComponent(JSON.stringify(["one", "epoch", "grant-two"]));
    if (change === "Host key") source.key = "two";
    if (change === "Host identity") source.publicKey = "other-host-key";
    if (change === "missing reference") source.reference = null;
    const second = await startBridge(getConnectedHosts);
    second.token("original-token");
    second.token("rotated-token");
    await second.bridge.syncPreferences({});
    expect(next.client.registerPushToken).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ token: "rotated-token" }),
      expect.any(AbortSignal),
    );
    expect(next.client.unregisterPushToken).not.toHaveBeenCalled();
    expect(original.client.unregisterPushToken).not.toHaveBeenCalled();
    expect(next.rows.get("original-token")).toEqual(other);
    second.bridge.dispose();
  },
);

it("ignores receipts after revocation", async () => {
  const grant = pushGrant();
  const pending = gate();
  grant.client.registerPushToken.mockImplementationOnce(async (input) => {
    await pending.pending;
    return grant.register(input);
  });
  const { source, getConnectedHosts } = directory(grant.client, "live", pairedReference);
  const first = await setupBridge(getConnectedHosts);
  source.connection = "unauthorized";
  await first.bridge.syncHosts();
  expect(grant.client.registerPushToken.mock.calls[0]?.[1]?.aborted).toBe(true);
  first.token("rotated-token");
  source.connection = "live";
  await first.bridge.syncHosts();
  pending.release();
  await vi.advanceTimersByTimeAsync(0);
  first.bridge.dispose();
  const second = await startBridge(directory({ ...grant.client }, "live", pairedReference).getConnectedHosts);
  second.token("rotated-token");
  await second.bridge.syncPreferences({});
  expect(grant.client.unregisterPushToken).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  second.bridge.dispose();
});

it("retries when storage fails", async () => {
  const unavailable = vi.fn(() => {
    throw new Error("storage unavailable");
  });
  vi.stubGlobal("localStorage", { getItem: unavailable, setItem: unavailable });
  const { client, rows } = pushGrant();
  const { bridge, token } = await setupBridge(directory(client, "live", pairedReference).getConnectedHosts);
  expect(unavailable).toHaveBeenCalledTimes(2);
  for (let i = 0; i < 100; i++) await bridge.syncHosts();
  await bridge.syncPreferences({ mutedEvents: ["completed"] });
  expect(unavailable).toHaveBeenCalledTimes(2);
  client.unregisterPushToken.mockResolvedValueOnce({ ok: false });
  token("rotated-token");
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(1000);
  expect([...rows.keys()]).toEqual(["rotated-token"]);
  expect(rows.get("rotated-token")?.mutedEvents).toEqual(["completed"]);
  expect(vi.getTimerCount()).toBe(0);
  bridge.dispose();
});

it("drains only the newest token and preferences after an in-flight failure and cancels stale timers", async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const requests: PushTokenRegistration[] = [];
  const { bridge, token } = await setup({
    hostKey: "one",
    client: {
      async registerPushToken(input) {
        requests.push(input);
        if (requests.length === 1) await pending;
        return { ok: requests.length > 2 };
      },
    },
  });
  await bridge.syncPreferences({ locale: "en" });
  token("second-token");
  await bridge.syncPreferences({ locale: "zh-CN" });
  expect(requests).toHaveLength(1);
  finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({ token: "second-token", locale: "zh-CN" });
  expect(vi.getTimerCount()).toBe(1);
  token("newest-token");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(requests).toHaveLength(3);
  expect(requests[2]?.token).toBe("newest-token");
  bridge.dispose();
});

it("retires only this installation's old token after each Host accepts the replacement", async () => {
  const slow = pushGrant();
  const healthy = pushGrant();
  const other: PushTokenRegistration = { platform: "ios", token: "another-phone", mutedEvents: ["failed"] };
  await slow.register(other);
  const { bridge, token } = await setup(
    { hostKey: "one", client: slow.client },
    { hostKey: "two", client: healthy.client },
  );
  await bridge.syncPreferences({ mutedEvents: ["completed"] });
  expect(slow.client.unregisterPushToken).not.toHaveBeenCalled();
  slow.client.registerPushToken.mockResolvedValueOnce({ ok: false });
  token("second-token");
  await vi.advanceTimersByTimeAsync(0);
  expect(slow.rows.get("original-token")?.mutedEvents).toEqual(["completed"]);
  expect(slow.client.unregisterPushToken).not.toHaveBeenCalled();
  expect([...healthy.rows.keys()]).toEqual(["second-token"]);
  await vi.advanceTimersByTimeAsync(1000);
  await bridge.syncPreferences({ mutedEvents: [] });
  expect([...slow.rows.keys()]).toEqual(["another-phone", "second-token"]);
  expect(slow.rows.get("another-phone")).toEqual(other);
  expect(slow.rows.get("second-token")?.mutedEvents).toEqual([]);
  for (const { client } of [slow, healthy]) {
    expect(client.unregisterPushToken).toHaveBeenCalledExactlyOnceWith("original-token", expect.any(AbortSignal));
  }
  bridge.dispose();
});

it("retires a POST with a lost receipt only after the replacement is confirmed", async () => {
  const { rows, client, register, loseReceipt } = pushGrant();
  const other: PushTokenRegistration = { platform: "ios", token: "another-phone", mutedEvents: ["failed"] };
  await register(other);
  client.registerPushToken.mockImplementationOnce(loseReceipt);
  const { bridge, token } = await setup({ hostKey: "one", client });
  expect(vi.getTimerCount()).toBe(1);
  client.registerPushToken.mockResolvedValueOnce({ ok: false });
  token("second-token");
  await vi.advanceTimersByTimeAsync(999);
  expect(rows.has("original-token")).toBe(true);
  expect(client.unregisterPushToken).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect([...rows.keys()]).toEqual(["another-phone", "second-token"]);
  expect(rows.get("another-phone")).toEqual(other);
  expect(client.registerPushToken.mock.calls.map(([input]) => input.token)).toEqual([
    "original-token",
    "second-token",
    "second-token",
  ]);
  expect(client.unregisterPushToken).toHaveBeenCalledExactlyOnceWith("original-token", expect.any(AbortSignal));
  expect(vi.getTimerCount()).toBe(0);
  bridge.dispose();
});

it("reconciles an interrupted POST that loses its receipt after the replacement was confirmed", async () => {
  const { rows, client, loseReceipt } = pushGrant();
  const first = gate();
  client.registerPushToken.mockImplementationOnce(async (input) => {
    await first.pending;
    return loseReceipt(input);
  });
  const { source, getConnectedHosts } = directory(client);
  const { bridge, token } = await setupBridge(getConnectedHosts);
  source.connection = "reconnecting";
  await bridge.syncHosts();
  expect(client.registerPushToken.mock.calls[0]?.[1]?.aborted).toBe(true);
  token("second-token");
  source.connection = "live";
  await bridge.syncHosts();
  expect([...rows.keys()]).toEqual(["second-token"]);
  first.release();
  await vi.advanceTimersByTimeAsync(0);
  expect([...rows.keys()]).toEqual(["second-token"]);
  expect(client.registerPushToken).toHaveBeenCalledTimes(2);
  expect(client.unregisterPushToken).toHaveBeenCalledExactlyOnceWith("original-token", expect.any(AbortSignal));
  expect(vi.getTimerCount()).toBe(0);
  bridge.dispose();
});

it("backs off SDK 400 responses to an oversized token without revoking it on rotation", async () => {
  const calls: [string | undefined, string][] = [];
  const client = createHostClient({
    baseUrl: "https://host.example",
    requestTimeoutMs: 0,
    fetch: async (_, init) => {
      const input = JSON.parse(String(init?.body));
      calls.push([init?.method, input.token]);
      return PushTokenRegistration.safeParse(input).success
        ? Response.json({ ok: true })
        : Response.json({ error: { code: "bad_request", message: "Invalid push token" } }, { status: 400 });
    },
  });
  const { bridge, token } = await startBridge(directory(client).getConnectedHosts);
  const invalid = "x".repeat(513);
  token(invalid);
  await bridge.syncPreferences({});
  for (let i = 0; i < 100; i++) await bridge.syncHosts();
  await vi.advanceTimersByTimeAsync(999);
  expect(calls).toEqual([["POST", invalid]]);
  await vi.advanceTimersByTimeAsync(1);
  token("valid-token");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(calls).toEqual([
    ["POST", invalid],
    ["POST", invalid],
    ["POST", "valid-token"],
  ]);
  expect(vi.getTimerCount()).toBe(0);
  bridge.dispose();
});

it.each([
  { status: 408, code: "timeout" },
  { status: 504, code: "http_error" },
  { status: 409, code: "outcome_unknown" },
])("reconciles $status only for the original bridge and Host after a rejected retry", async ({ status, code }) => {
  const shared = pushGrant();
  const uncertain = pushGrant();
  const first = { hostKey: "one", client: shared.client };
  const owner = await setup(first);
  await owner.bridge.syncPreferences({ mutedEvents: ["failed"] });
  const denied = new HostRequestError(403, "agent_scope_forbidden", "Access denied");
  shared.client.registerPushToken.mockRejectedValueOnce(denied).mockRejectedValueOnce(denied);
  uncertain.client.registerPushToken
    .mockImplementationOnce(async (input) => {
      await uncertain.register(input);
      throw new HostRequestError(status, code, "No confirmation");
    })
    .mockRejectedValueOnce(denied);

  const { bridge, token } = await setup(first, { hostKey: "two", client: uncertain.client });
  await vi.advanceTimersByTimeAsync(1000);
  expect(uncertain.client.registerPushToken).toHaveBeenCalledTimes(2);
  expect(uncertain.client.unregisterPushToken).not.toHaveBeenCalled();
  token("second-token");
  await vi.advanceTimersByTimeAsync(0);
  expect(shared.client.unregisterPushToken).not.toHaveBeenCalled();
  expect(shared.rows.get("original-token")?.mutedEvents).toEqual(["failed"]);
  expect(uncertain.client.unregisterPushToken).toHaveBeenCalledExactlyOnceWith(
    "original-token",
    expect.any(AbortSignal),
  );
  expect([...uncertain.rows.keys()]).toEqual(["second-token"]);
  owner.token("owner-token");
  await vi.advanceTimersByTimeAsync(0);
  expect(shared.client.unregisterPushToken).toHaveBeenCalledExactlyOnceWith("original-token", expect.any(AbortSignal));
  expect([...shared.rows.keys()]).toEqual(["second-token", "owner-token"]);
  bridge.dispose();
  owner.bridge.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("isolates an unconfirmed token by Host key and grant and excludes rejected registrations", async () => {
  const old = pushGrant();
  const next = pushGrant();
  old.client.registerPushToken.mockImplementationOnce(old.loseReceipt);
  const { source, getConnectedHosts } = directory(old.client);
  const { bridge, token } = await setupBridge(getConnectedHosts);
  source.enabled = false;
  await bridge.syncHosts();
  token("second-token");
  source.enabled = true;
  source.key = "two";
  await bridge.syncHosts();
  expect(old.client.unregisterPushToken).not.toHaveBeenCalled();
  source.key = "one";
  source.client = next.client;
  await next.register({ platform: "ios", token: "original-token", mutedEvents: ["failed"] });
  next.client.registerPushToken.mockRejectedValueOnce(new HostRequestError(403, "forbidden", "Access denied"));
  await bridge.syncHosts();
  token("third-token");
  await vi.advanceTimersByTimeAsync(0);
  expect(next.client.unregisterPushToken).not.toHaveBeenCalled();
  expect(next.rows.get("original-token")?.mutedEvents).toEqual(["failed"]);
  source.client = old.client;
  await bridge.syncHosts();
  expect(old.client.unregisterPushToken).toHaveBeenCalledExactlyOnceWith("original-token", expect.any(AbortSignal));
  expect(vi.getTimerCount()).toBe(0);
  bridge.dispose();
});

it.each([false, true])("reconciles a late successful POST when interrupted=%s", async (interrupted) => {
  const grant = pushGrant();
  const first = gate();
  grant.client.registerPushToken.mockImplementationOnce(async (input) => {
    await first.pending;
    return grant.register(input);
  });
  const { source, getConnectedHosts } = directory(grant.client);
  const { bridge, token } = await setupBridge(getConnectedHosts);
  if (interrupted) {
    source.connection = "reconnecting";
    await bridge.syncHosts();
  }
  token("second-token");
  await bridge.syncPreferences({ mutedEvents: ["failed"] });
  source.connection = "live";
  await bridge.syncHosts();
  expect(grant.rows.has("second-token")).toBe(interrupted);
  first.release();
  await vi.advanceTimersByTimeAsync(0);
  expect([...grant.rows.keys()]).toEqual(["second-token"]);
  expect(grant.rows.get("second-token")?.mutedEvents).toEqual(["failed"]);
  expect(grant.client.registerPushToken).toHaveBeenCalledTimes(2);
  expect(grant.client.unregisterPushToken).toHaveBeenCalledExactlyOnceWith("original-token", expect.any(AbortSignal));
  expect(vi.getTimerCount()).toBe(0);
  bridge.dispose();
});

it("backs off failed deletes without repeating a confirmed POST and drains older tokens on rotation", async () => {
  const { rows, client } = pushGrant();
  const { bridge, token } = await setup({ hostKey: "one", client });
  client.unregisterPushToken.mockResolvedValueOnce({ ok: false }).mockRejectedValueOnce(new Error("offline"));
  token("second-token");
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 100; i++) await bridge.syncHosts();
  await vi.advanceTimersByTimeAsync(999);
  expect(client.unregisterPushToken).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2000);
  expect(client.unregisterPushToken).toHaveBeenCalledTimes(2);
  expect(client.registerPushToken).toHaveBeenCalledTimes(2);
  expect([...rows.keys()]).toEqual(["original-token", "second-token"]);
  token("third-token");
  await vi.advanceTimersByTimeAsync(60_000);
  expect([...rows.keys()]).toEqual(["third-token"]);
  expect(client.registerPushToken).toHaveBeenCalledTimes(3);
  expect(client.unregisterPushToken).toHaveBeenCalledTimes(4);
  expect(vi.getTimerCount()).toBe(0);
  bridge.dispose();
});

it.each(["serialized", "before receipt", "after receipt"])("preserves A → B → A with DELETE %s", async (order) => {
  const interrupted = order !== "serialized";
  const grant = pushGrant();
  const deletion = gate();
  grant.client.unregisterPushToken.mockImplementationOnce(async (value) => {
    await deletion.pending;
    return grant.unregister(value);
  });
  const { source, getConnectedHosts } = directory(grant.client);
  const { bridge, token } = await setupBridge(getConnectedHosts);
  token("second-token");
  await vi.advanceTimersByTimeAsync(0);
  if (interrupted) {
    source.connection = "reconnecting";
    await bridge.syncHosts();
  }
  expect(grant.client.unregisterPushToken.mock.calls[0]?.[1]?.aborted).toBe(interrupted);
  token("original-token");
  await bridge.syncPreferences({ mutedEvents: ["completed"] });
  const receipt = gate();
  if (order === "before receipt") {
    grant.client.registerPushToken.mockImplementationOnce(async (input) => {
      const result = await grant.register(input);
      await receipt.pending;
      return result;
    });
  }
  source.connection = "live";
  const sync = bridge.syncHosts();
  if (order !== "before receipt") await sync;
  deletion.release();
  await vi.advanceTimersByTimeAsync(0);
  if (order === "before receipt") expect(grant.rows.has("original-token")).toBe(false);
  receipt.release();
  await sync;
  await vi.advanceTimersByTimeAsync(60_000);
  expect([...grant.rows.keys()]).toEqual(["original-token"]);
  expect(grant.rows.get("original-token")?.mutedEvents).toEqual(["completed"]);
  expect(grant.client.unregisterPushToken.mock.calls.map(([value]) => value)).toEqual([
    "original-token",
    "second-token",
  ]);
  expect(vi.getTimerCount()).toBe(0);
  bridge.dispose();
});

it.each(["unauthorized", "disabled", "disposed"])("cancels in-flight token cleanup when %s", async (reason) => {
  const { client } = pushGrant();
  const deletion = gate();
  client.unregisterPushToken.mockImplementationOnce(async () => {
    await deletion.pending;
    return { ok: false };
  });
  const { source, getConnectedHosts } = directory(client);
  const { bridge, token } = await setupBridge(getConnectedHosts);
  token("second-token");
  await vi.advanceTimersByTimeAsync(0);
  if (reason === "unauthorized") source.connection = "unauthorized";
  if (reason === "disabled") source.enabled = false;
  if (reason === "disposed") bridge.dispose();
  await bridge.syncHosts();
  expect(client.unregisterPushToken.mock.calls[0]?.[1]?.aborted).toBe(true);
  deletion.release();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(client.unregisterPushToken).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  bridge.dispose();
});

it("suspends cleanup on disable and never carries token ownership or retries across grants", async () => {
  const old = pushGrant();
  const next = pushGrant();
  await next.register({ platform: "ios", token: "original-token", mutedEvents: ["failed"] });
  const { source, getConnectedHosts } = directory(old.client);
  const { bridge, token } = await setupBridge(getConnectedHosts);
  source.enabled = false;
  await bridge.syncHosts();
  token("second-token");
  await vi.advanceTimersByTimeAsync(60_000);
  expect([...old.rows.keys()]).toEqual(["original-token"]);
  old.client.unregisterPushToken.mockResolvedValueOnce({ ok: false });
  source.enabled = true;
  await bridge.syncHosts();
  expect(vi.getTimerCount()).toBe(1);
  source.client = next.client;
  await bridge.syncHosts();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(old.client.unregisterPushToken).toHaveBeenCalledTimes(1);
  expect(next.client.unregisterPushToken).not.toHaveBeenCalled();
  expect(next.rows.get("original-token")?.mutedEvents).toEqual(["failed"]);
  expect(next.rows.has("second-token")).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  bridge.dispose();
});

it("isolates a relogin under the same key and stops all retries on logout or disposal", async () => {
  let signal: AbortSignal | undefined;
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const { bridge, targets } = await setup({
    hostKey: "one",
    client: {
      async registerPushToken(_, abort) {
        signal = abort;
        await pending;
      },
    },
  });
  const registerPushToken = vi.fn(async () => {
    throw new Error("offline");
  });
  const current = { hostKey: "one", client: { registerPushToken } };
  targets.splice(0, 1, current);
  await bridge.syncHosts();
  expect(signal?.aborted).toBe(true);
  finish();
  await vi.advanceTimersByTimeAsync(1000);
  expect(registerPushToken).toHaveBeenCalledTimes(2);
  targets.pop();
  await bridge.syncHosts();
  expect(vi.getTimerCount()).toBe(0);
  targets.push(current);
  await bridge.syncHosts();
  expect(registerPushToken).toHaveBeenCalledTimes(3);
  bridge.dispose();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(registerPushToken).toHaveBeenCalledTimes(3);
});
