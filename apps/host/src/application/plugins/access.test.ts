import { expect, it } from "vitest";
import { checkCapability, combinePluginData, type PluginAccess, PluginBroker, type PluginIntent } from "./access.ts";
import type { PluginContext } from "./context.ts";
import { type ModelApproval, ModelReviews } from "./model-review.ts";

const capability = "workspace.patch.apply" as const;
function permit(): PluginAccess {
  const entry = { kind: "script" as const, id: "script", path: "plugin.ts", export: "edit", requires: [capability] };
  const caps = new Set([capability]);
  return {
    scope: {
      host: "h",
      dataEpoch: "d",
      workspace: "w",
      principal: "p",
      session: "s",
      installation: "i",
      generation: 1,
      digest: "digest",
      policyEpoch: 1,
      action: "edit",
      run: "r",
    },
    enabled: true,
    readOnly: false,
    entry,
    action: {
      id: "edit",
      input: { kind: "boolean" },
      output: { kind: "boolean" },
      effects: ["workspaceWrite"],
      uses: [capability],
      optionalUses: [],
      slots: [],
      entries: [entry],
      examples: [],
    },
    channel: caps,
    host: caps,
    principal: caps,
    delegated: caps,
    granted: caps,
  };
}
const intent: PluginIntent = {
  capability,
  purpose: "edit",
  resource: "a.ts",
  version: "v",
  payloadDigest: "a",
  dataClass: "workspace",
};
const human = { kind: "human", authorized: true, session: "s" } as const;

function modelAccess(): PluginAccess {
  const live = permit();
  const caps = new Set(["workspace.diff.read", "model.request"] as const);
  live.action.uses = ["workspace.diff.read"];
  live.entry.requires = ["workspace.diff.read"];
  live.action.optionalUses = ["model.request"];
  live.action.effects = ["read", "external"];
  return { ...live, host: caps, principal: caps, delegated: caps, granted: caps, channel: caps };
}
const outbound: PluginIntent = {
  ...intent,
  capability: "model.request",
  account: "local-profile",
  recipient: "review.example",
};

it("bounds usage deliveries across reviews without queuing payloads or reusing expired access", async () => {
  const live = modelAccess();
  const account = {
    id: "account",
    label: "Local",
    revision: "a".repeat(64),
    recipient: "http://127.0.0.1:8888/v1/chat/completions",
  };
  let active = true;
  const reviews = new ModelReviews(
    {
      options: {
        models: {
          checkAccount: () => {
            if (!active) throw Error("account revoked");
          },
        },
      },
    } as unknown as PluginContext,
    new PluginBroker(),
  );
  const binding = { principal: "p", binding: "b".repeat(64) };
  let release!: (value: boolean) => void;
  const gate = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  const delivered: unknown[] = [];
  const scope = {
    access: () => live,
    hookIdentity: () => binding,
    usageHooks: ["meter"],
    eventHooks: [],
    responseHooks: [],
    callback: async (_stage: string, _action: string, payload: unknown) => {
      delivered.push(payload);
      return gate;
    },
  } as unknown as Parameters<ModelReviews["deliverUsage"]>[0];
  const send = (id: number, signal = new AbortController().signal) => {
    const requestDigest = String(id).padStart(64, "0");
    const approval = {
      kind: "review",
      account,
      requestDigest,
      content: "private",
      calls: 1,
      outputTokens: 1024,
      model: "review",
      from: 1,
      to: 1,
      version: account.revision,
      expiresAt: Date.now() + 60000,
      handle: `handle-${id}`,
      callbacks: { ...binding, onUsage: "meter" },
    } satisfies ModelApproval;
    return reviews.deliverUsage(
      scope,
      approval,
      {
        status: "received",
        requestDigest,
        version: approval.version,
        path: "private.ts",
        from: 1,
        to: 1,
        model: "review",
        usageHook: "pending",
        usage: { outputTokens: id },
        answer: "private",
      },
      signal,
    );
  };
  const first = [1, 2, 3, 4].map((id) => send(id));
  await expect(send(5)).resolves.toBe("dropped");
  release(true);
  expect(await Promise.all(first)).toEqual(Array(4).fill("delivered"));
  await expect(send(6, AbortSignal.abort())).resolves.toBe("dropped");
  live.enabled = false;
  await expect(send(7)).resolves.toBe("dropped");
  live.enabled = true;
  active = false;
  await expect(send(8)).resolves.toBe("dropped");
  active = true;
  await expect(send(9)).resolves.toBe("delivered");
  expect(delivered).toEqual([1, 2, 3, 4, 9].map((outputTokens) => ({ status: "completed", outputTokens })));
});

it.each([99, 110, Number.NaN])("rechecks the deadline after resolving live authority at %s", (time) => {
  let now = 100;
  const broker = new PluginBroker(() => now);
  const live = modelAccess();
  const { handle, requestDigest } = broker.issue(live, outbound, 10);
  broker.decide(handle, requestDigest!, human, true);
  let count = 0;
  expect(() =>
    broker.consume(
      handle,
      () => {
        now = time;
        return live;
      },
      outbound,
      () => count++,
    ),
  ).toThrow();
  now = 105;
  expect(() =>
    broker.consume(
      handle,
      () => live,
      outbound,
      () => count++,
    ),
  ).toThrow();
  expect(count).toBe(0);
  expect(broker.outstanding).toBe(0);
});

it("keeps concurrent reviews distinct even for the same action, input and millisecond", () => {
  const live = modelAccess();
  const broker = new PluginBroker(() => 1000);
  const first = broker.issue(live, outbound);
  const second = broker.issue(live, outbound);
  expect(first.handle).not.toBe(second.handle);
  expect(() => broker.decide(second.handle, first.requestDigest!, human, true)).toThrow();
  broker.decide(first.handle, first.requestDigest!, human, true);
  expect(
    broker.consume(
      first.handle,
      () => live,
      outbound,
      () => true,
    ),
  ).toBe(true);
  expect(broker.revoke((scope) => scope.run === live.scope.run)).toBe(1);
  expect(() => broker.decide(second.handle, second.requestDigest!, human, true)).toThrow();
  expect(broker.outstanding).toBe(0);
});

it("refuses invalid deadlines at issuance without keeping a handle", () => {
  for (const now of [Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER]) {
    const broker = new PluginBroker(() => now);
    expect(() => broker.issue(modelAccess(), outbound)).toThrow();
    expect(broker.outstanding).toBe(0);
  }
});

it("invalidates an outbound approval when any party, scope, destination or payload changes", () => {
  const live = modelAccess();
  const broker = new PluginBroker();
  let count = 0;
  function attempt(current: PluginAccess, next: PluginIntent) {
    const { handle, requestDigest } = broker.issue(live, outbound);
    broker.decide(handle, requestDigest!, human, true);
    expect(() =>
      broker.consume(
        handle,
        () => current,
        next,
        () => count++,
      ),
    ).toThrow();
    expect(broker.outstanding).toBe(0);
  }
  for (const [name, value] of Object.entries(live.scope)) {
    const scope = { ...live.scope, [name]: typeof value === "number" ? value + 1 : `${value}-other` };
    attempt({ ...live, scope }, outbound);
  }
  for (const changes of [
    { purpose: "different" },
    { resource: "different" },
    { version: "v2" },
    { recipient: "different" },
    { account: "another" },
    { payloadDigest: "changed" },
    { dataClass: "public" as const },
  ]) {
    attempt(live, { ...outbound, ...changes });
  }
  for (const kind of ["agent", "plugin"] as const) {
    const { handle, requestDigest } = broker.issue(live, outbound);
    expect(() => broker.decide(handle, requestDigest!, { ...human, kind }, true)).toThrow();
    broker.decide(handle, requestDigest!, human, false);
    expect(() =>
      broker.consume(
        handle,
        () => live,
        outbound,
        () => count++,
      ),
    ).toThrow();
  }
  expect(count).toBe(0);
  expect(broker.outstanding).toBe(0);
});

it("requires a known data label and a bound destination for an account-based operation", () => {
  const broker = new PluginBroker();
  const live = modelAccess();
  for (const changes of [
    { account: "" },
    { recipient: "" },
    { payloadDigest: "" },
    { dataClass: "credential" as const },
    { dataClass: "unrecognized" as PluginIntent["dataClass"] },
  ]) {
    expect(() => broker.issue(live, { ...outbound, ...changes })).toThrow();
  }
  expect(combinePluginData("public", "workspace", "restricted", "sample")).toBe("restricted");
  expect(combinePluginData("credential", "public")).toBe("credential");
  expect(() => combinePluginData("public", "unrecognized" as PluginIntent["dataClass"])).toThrow();
  expect(broker.outstanding).toBe(0);
});

it("lets a read-only caller skip an optional outbound step but denies a read whose chosen entry requires it", () => {
  const live = { ...modelAccess(), readOnly: true };
  expect(checkCapability(live, "workspace.diff.read")).toBe("read");
  expect(() => checkCapability(live, "model.request")).toThrow();
  live.entry.requires.push("model.request");
  expect(() => checkCapability(live, "workspace.diff.read")).toThrow();
});

it.each(["channel", "host", "principal", "delegated", "granted"] as const)(
  "an optional step can lose %s permission without invalidating a local read",
  (dimension) => {
    const live = permit();
    live.action.uses = ["workspace.files.read"];
    live.action.optionalUses = ["task.run"];
    live.action.effects = ["read", "native"];
    live.entry.requires = ["workspace.files.read"];
    const full = new Set(["workspace.files.read", "task.run"] as const);
    const approved = { ...live, channel: full, host: full, principal: full, delegated: full, granted: full };
    const broker = new PluginBroker();
    const task = { ...intent, capability: "task.run" as const };
    const lease = broker.issue(approved, task);
    broker.decide(lease.handle, lease.requestDigest!, human, true);
    const narrowed = { ...approved, [dimension]: new Set(["workspace.files.read"] as const) };
    expect(checkCapability(narrowed, "workspace.files.read")).toBe("read");
    expect(() =>
      broker.consume(
        lease.handle,
        () => narrowed,
        task,
        () => true,
      ),
    ).toThrow();
    expect(() => broker.issue(narrowed, task)).toThrow();
    expect(broker.outstanding).toBe(0);
    expect(() =>
      broker.consume(
        lease.handle,
        () => approved,
        task,
        () => true,
      ),
    ).toThrow();
  },
);

it.each([99, 110])("permanently retires expired approval handles at clock %i, even after time recovers", (time) => {
  let now = 100;
  const broker = new PluginBroker(() => now);
  const live = permit();
  const pending = broker.issue(live, intent, 10);
  const ready = broker.issue(live, intent, 10);
  broker.decide(ready.handle, ready.requestDigest!, human, true);
  for (now of [time, 102]) {
    expect(() => broker.decide(pending.handle, pending.requestDigest!, human, true)).toThrow();
    expect(() =>
      broker.consume(
        ready.handle,
        () => live,
        intent,
        () => true,
      ),
    ).toThrow();
  }
});
it("checks every grant at dispatch and binds consent to the exact payload and principal", () => {
  const broker = new PluginBroker();
  const live = permit();
  const approve = () => {
    const { handle, requestDigest } = broker.issue(live, intent);
    expect(() => broker.decide(handle, requestDigest!, { ...human, session: "other" }, true)).toThrow();
    broker.decide(handle, requestDigest!, human, true);
    return handle;
  };
  const run = (changes: Partial<PluginAccess>, payload = intent) =>
    broker.consume(
      approve(),
      () => ({ ...live, ...changes }),
      payload,
      () => true,
    );
  for (const key of ["host", "principal", "delegated", "granted", "channel"])
    expect(() => run({ [key]: new Set() })).toThrow();
  expect(() => run({ readOnly: true })).toThrow();
  expect(() => run({}, { ...intent, payloadDigest: "b" })).toThrow();
  expect(broker.outstanding).toBe(0);
  const handle = approve();
  const dispatch = () =>
    broker.consume(
      handle,
      () => live,
      intent,
      () => true,
    );
  expect(dispatch()).toBe(true);
  expect(dispatch).toThrow();
});

it("binds the chosen entry point and discards a confirmed decision when authority cannot be resolved", () => {
  const broker = new PluginBroker();
  const live = permit();
  if (live.entry.kind !== "script") throw Error();
  const replacement = { ...live.entry, export: "other" };
  expect(() => broker.issue({ ...live, entry: replacement }, intent)).toThrow();
  const changed = { ...live, entry: replacement, action: { ...live.action, entries: [replacement] } };
  for (const resolve of [
    () => changed,
    () => {
      throw Error("unavailable");
    },
  ]) {
    const { handle, requestDigest } = broker.issue(live, intent);
    broker.decide(handle, requestDigest!, human, true);
    expect(() => broker.consume(handle, resolve, intent, () => true)).toThrow();
    expect(() =>
      broker.consume(
        handle,
        () => live,
        intent,
        () => true,
      ),
    ).toThrow();
  }
  expect(broker.outstanding).toBe(0);
});
