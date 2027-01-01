import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  AccountVaultRoutes,
  accountWriteReceiptPayload,
  type InviteRequest,
  RECEIPT_MATCH_HEADER,
  type Receipt,
  UsageRoutes,
  VOICE_ACCEPT_HEADER,
  VOICE_CATALOG_ACCEPT,
  VOICE_CLOUD_STT_ACCEPT,
  VOICE_KOKORO_ACCEPT,
  VOICE_VOCABULARY_ACCEPT,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AccountReviewReference,
  accountReviewDigest,
  CommandOutcomeUnknownError,
  captureAssetCreation,
  createHostClient,
  HostRequestError,
  type LoginActionReference,
  LoginNotAppliedError,
  newAccountCommandId,
  newCommandId,
  observeAssetCreation,
  type PoolCreateReference,
  trackLibraryImport,
} from "./host-client.ts";
import { createHostStore } from "./store.ts";

const receipt: Receipt = { commandId: "c-original", status: "accepted", result: null, error: null, at: 1 };
const input = { name: "Example" };
const clientFor = (fetch: typeof globalThis.fetch) => createHostClient({ baseUrl: "http://host", fetch });
const expectedWriteDigest = (path: string, body: string) =>
  bytesToHex(sha256(new TextEncoder().encode(accountWriteReceiptPayload("POST", path, undefined, body))));

afterEach(() => vi.unstubAllGlobals());

it("never drops the base refresh requirement on an older Host", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response("not found", { status: 404 }));
  const client = clientFor(fetch);
  await expect(
    client.command("worktree.create", {
      sourceWorkspaceId: "w-1",
      branch: "topic",
      createBranch: true,
      baseRef: "origin/main",
      refreshBase: true,
      path: null,
      name: null,
      projectId: null,
      grantToCaller: true,
      sparsePaths: ["apps/web"],
    }),
  ).rejects.toMatchObject({ code: "worktree_refresh_unavailable", status: 404 });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(String(fetch.mock.calls[0]?.[0])).toBe("http://host/api/commands/worktree-refresh");
});

it("never drops a reviewed expansion on an older Host", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response("not found", { status: 404 }))
    .mockResolvedValueOnce(Response.json(receipt));
  const client = clientFor(fetch);
  const add = { workspaceId: "w-1", paths: ["scripts"] };
  await expect(
    client.command("worktree.sparse.add", {
      ...add,
      review: { commit: "a".repeat(40), currentPaths: ["packages/web"] },
    }),
  ).rejects.toMatchObject({ code: "sparse_checkout_unavailable", status: 404 });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(String(fetch.mock.calls[0]?.[0])).toBe("http://host/api/commands/worktree-expand");
  await expect(client.command("worktree.sparse.add", add, receipt.commandId)).resolves.toEqual(receipt);
  expect(String(fetch.mock.calls[1]?.[0])).toBe("http://host/api/commands");
});

it("keeps a file review separate from directory expansion on an older Host", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response("not found", { status: 404 }));
  const client = clientFor(fetch);
  await expect(
    client.command("worktree.sparse.add", {
      workspaceId: "w-1",
      paths: [],
      review: { commit: "a".repeat(40), currentPaths: ["apps/web"], file: "assets/logo.svg" },
    }),
  ).rejects.toMatchObject({ code: "sparse_checkout_unavailable", status: 404 });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(String(fetch.mock.calls[0]?.[0])).toBe("http://host/api/commands/worktree-expand-file");
});

it("never retries sparse creation as a full checkout on an older Host", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response("not found", { status: 404 }))
    .mockResolvedValueOnce(Response.json(receipt));
  const client = clientFor(fetch);
  const create = {
    sourceWorkspaceId: "w-1",
    branch: "topic",
    createBranch: true,
    baseRef: null,
    path: null,
    name: null,
    projectId: null,
    grantToCaller: true,
  };
  await expect(client.command("worktree.create", { ...create, sparsePackages: ["@test/web"] })).rejects.toMatchObject({
    code: "sparse_checkout_unavailable",
    status: 404,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(String(fetch.mock.calls[0]?.[0])).toBe("http://host/api/commands/worktree-sparse");
  await expect(client.command("worktree.create", create, receipt.commandId)).resolves.toEqual(receipt);
  expect(String(fetch.mock.calls[1]?.[0])).toBe("http://host/api/commands");
});

it("keeps the Skills array API and accepts page metadata or legacy Host arrays in one request", async () => {
  const item = { id: "skill-1", name: "one", description: "One", source: "skills_sh", repo: "owner/repo", ref: "main" };
  const fetchPage = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json([item]))
    .mockResolvedValueOnce(Response.json({ items: [], nextPage: 42 }))
    .mockResolvedValueOnce(Response.json([item]))
    .mockResolvedValueOnce(Response.json([item]))
    .mockResolvedValueOnce(Response.json([{ ...item, source: "featured" }]));
  const client = clientFor(fetchPage);
  expect(await client.librarySkillsMarket!()).toEqual([item]);
  expect(String(fetchPage.mock.calls[0]?.[0])).not.toContain("paged");
  expect(await client.librarySkillsMarketPage!("", undefined, { tab: "official", page: 41 })).toEqual({
    items: [],
    nextPage: 42,
  });
  expect(String(fetchPage.mock.calls[1]?.[0])).toContain("tab=official&page=41&paged=1");
  expect((await client.librarySkillsMarketPage!()).nextPage).toBe(1);
  expect((await client.librarySkillsMarketPage!("", undefined, { page: 20 })).nextPage).toBeNull();
  expect((await client.librarySkillsMarketPage!()).offline).toBe(true);
  expect(fetchPage).toHaveBeenCalledTimes(5);
});

it("opts into the Apple inventory while accepting an older Host response", async () => {
  const legacy = { instance: "old", devices: [], issues: [] };
  const current = {
    ...legacy,
    apple: { discovery: "available", runtimes: [] },
    devices: [
      {
        kind: "apple",
        id: "apple:test",
        name: "Test",
        detail: "iOS",
        state: "ready",
        apple: { family: "iPhone", capture: false },
      },
    ],
  };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(legacy))
    .mockResolvedValueOnce(Response.json(current));
  const devices = clientFor(fetch).nativeDevices!;
  expect(await devices.list()).toEqual(legacy);
  expect(await devices.list()).toEqual(current);
  expect(String(fetch.mock.calls[0]?.[0])).toContain("/native/devices?apple=1");
});

it("recovers attribution from the original receipt and records only new workspaces and imported entries", async () => {
  const request = vi.fn(async () => Response.json({ ...receipt, result: { entryId: "lib-example" } }));
  request.mockRejectedValueOnce(new Error("lost response"));
  const client = clientFor(request);
  const commit = vi.fn(async (_kind: string, _id: string) => {});
  const stop = observeAssetCreation(client, () => commit);
  const body = { resource: { kind: "instruction" as const, name: "Example", text: "Test", order: 0 } };
  await expect(client.command("library.add", body, receipt.commandId)).rejects.toThrow();
  expect(commit).not.toHaveBeenCalled();
  await client.getReceipt!(receipt.commandId);
  await client.getReceipt!(receipt.commandId);
  await captureAssetCreation(client, "workspace.addBatch")!({
    ...receipt,
    result: { createdWorkspaceIds: "workspace-a,workspace-b", skippedAlreadyRegistered: "workspace-c" },
  });
  await trackLibraryImport(client, "host", async () => ({ imported: [{ entryId: "entry" }], skipped: ["existing"] }));
  await trackLibraryImport(client, "host", async () => ({ installed: [{ entryId: "skill" }], skipped: ["existing"] }));
  expect(commit.mock.calls.map(([kind, id]) => [kind, id])).toEqual([
    ["library.add", "lib-example"],
    ["workspace.create", "workspace-a"],
    ["workspace.create", "workspace-b"],
    ["library.add", "entry"],
    ["library.add", "skill"],
  ]);
  stop();
});

it("attributes a new asset only to its initiating client and a matching accepted receipt", async () => {
  const body = { resource: { kind: "instruction" as const, name: "Test", text: "Example", order: 0 } };
  const accepted = { ...receipt, result: { entryId: "lib-example" } };
  const request = vi.fn(async () => Response.json(accepted));
  const client = clientFor(request);
  const commit = vi.fn(async () => {});
  const stop = observeAssetCreation(client, () => commit);
  await clientFor(request).command("library.add", body, receipt.commandId);
  expect(commit).not.toHaveBeenCalled();
  request.mockResolvedValueOnce(Response.json({ ...accepted, commandId: "other" }));
  await expect(client.command("library.add", body, receipt.commandId)).rejects.toThrow();
  expect(commit).not.toHaveBeenCalled();
  commit.mockRejectedValueOnce(new Error("local storage unavailable"));
  expect(await client.command("library.add", body, receipt.commandId)).toEqual(accepted);
  expect(commit).toHaveBeenCalledWith("library.add", "lib-example");
  stop();
  await client.command("library.add", body, receipt.commandId);
  expect(commit).toHaveBeenCalledTimes(1);
});

it.each(["generic", "dedicated", "default"] as const)(
  "retains the exact %s review command ID for dispatch, unknown outcomes and receipt-only recovery",
  async (kind) => {
    const id = kind === "generic" ? newCommandId() : kind === "dedicated" ? newAccountCommandId() : undefined;
    const input = { action: "unbind" as const, id: "binding", version: "a".repeat(64), expectedRevision: 42 };
    const writes: URL[] = [];
    const reads: string[] = [];
    const bodies: unknown[] = [];
    const bindings = createHostClient({
      baseUrl: "http://127.0.0.1:4321",
      token: "test",
      fetch: async (url, init) => {
        const request = new URL(String(url));
        if (init?.method === "POST") {
          writes.push(request);
          bodies.push(JSON.parse(String(init.body)));
          throw new TypeError("lost");
        }
        reads.push(request.pathname);
        return Response.json({ error: { code: "receipt_not_found", message: "Missing" } }, { status: 404 });
      },
    }).bindings!;
    const error = await bindings.review!(input, undefined, id).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(CommandOutcomeUnknownError);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.pathname).toBe(AccountVaultRoutes.accountChange);
    const sent = writes[0]!.searchParams.get("commandId")!;
    expect(sent).toEqual(id ?? expect.stringMatching(/^account-c-[\da-f-]{32,36}$/));
    expect(error).toMatchObject({ commandId: sent });
    expect(bodies).toEqual([{ ...input, reviewProtocol: 1 }]);
    await expect(bindings.recoverReview!(sent, input)).rejects.toMatchObject({ commandId: sent });
    expect(reads).toEqual([`/api/receipts/${sent}`, `/api/receipts/${sent}`]);
    expect(writes).toHaveLength(1);
  },
);

it.each(["bind", "updatePool", "removePool"] as const)(
  "checks a redacted %s receipt after reopening using GET alone",
  async (action) => {
    const commandId = newAccountCommandId();
    const scope = { kind: "executor_default" } as const;
    const version = "a".repeat(64);
    const input =
      action === "bind"
        ? {
            action,
            version,
            input: {
              executor: "codex",
              scope,
              target: { kind: "native_account" as const, accountId: "native-private" },
            },
          }
        : action === "removePool"
          ? { action, version, id: "pool" }
          : { action, version, id: "pool", input: { name: "Private name" } };
    const digest = await accountReviewDigest(input);
    const authority = { hostId: "host-a", dataEpoch: "epoch-1" };
    const reference: AccountReviewReference = {
      ...authority,
      executor: "codex",
      version,
      digest,
      ...(action === "bind" ? { action, scope } : { action, poolId: "pool" }),
    };
    const impact = {
      action,
      executor: "codex",
      reviewProtocol: 1,
      status: "applied",
      version,
      poolId: action === "bind" ? null : "pool",
      binding: action === "bind" ? { scope } : null,
    };
    let change: Record<string, unknown> = {};
    const calls: string[] = [];
    const bindings = clientFor(async (url, init) => {
      calls.push(`${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);
      return Response.json({
        ...receipt,
        commandId,
        requestMatched: true,
        result: { ...authority, reviewDigest: digest, accountImpact: JSON.stringify({ ...impact, ...change }) },
      });
    }).bindings!;
    await expect(bindings.confirmReview!(commandId, reference)).resolves.toBeUndefined();
    for (const mismatch of [
      { hostId: "host-b" },
      { dataEpoch: "epoch-2" },
      { digest: "b".repeat(64) },
      { version: "f".repeat(64) },
      { executor: "other" },
    ]) {
      await expect(bindings.confirmReview!(commandId, { ...reference, ...mismatch })).rejects.toMatchObject({
        commandId,
      });
    }
    for (const overrides of [
      { status: "preview" },
      { action: "unbind" },
      { reviewProtocol: 0 },
      action === "bind" ? { binding: { scope: { kind: "project", projectId: "other" } } } : { poolId: "other" },
    ]) {
      change = overrides;
      await expect(bindings.confirmReview!(commandId, reference)).rejects.toMatchObject({ commandId });
    }
    expect(calls).toEqual(Array(10).fill(`GET /api/receipts/${commandId}`));
  },
);

it("recovers an interrupted launch-only patch with the original account receipt and revision", async () => {
  const patch = {
    executor: "codex",
    scope: { kind: "executor_default" as const },
    expectedRevision: 17,
    envPatch: { HTTP_PROXY: null, HTTPS_PROXY: "next" },
  };
  const saved = {
    executor: patch.executor,
    scope: patch.scope,
    id: "bind",
    updatedAt: 18,
    target: { kind: "native_default" },
    inheritAuth: true,
    customBinary: "/synthetic/bin",
    envOverrides: { EXTRA: "keep", HTTPS_PROXY: "next" },
  };
  const calls: string[] = [];
  const bodies: unknown[] = [];
  let commandId = "";
  const bindings = createHostClient({
    baseUrl: "http://127.0.0.1:4321",
    token: "test",
    fetch: async (url, init) => {
      const request = new URL(String(url));
      calls.push(request.pathname);
      if (init?.method === "POST") {
        commandId = request.searchParams.get("commandId")!;
        bodies.push(JSON.parse(String(init.body)));
        throw new TypeError("lost");
      }
      return request.pathname === AccountVaultRoutes.bindings
        ? Response.json([saved])
        : Response.json({
            ...receipt,
            commandId,
            requestMatched: true,
            result: { bindingId: saved.id, revision: String(saved.updatedAt) },
          });
    },
  }).bindings!;
  await expect(bindings.updateLaunch!(patch)).resolves.toEqual(saved);
  expect(bodies).toEqual([patch]);
  expect(commandId).toMatch(/^account-c-/);
  expect(calls).toEqual([AccountVaultRoutes.bindingLaunch, `/api/receipts/${commandId}`, AccountVaultRoutes.bindings]);
});

it("joins concurrent ordinary quota reads without sharing grants, refreshes or cancellation", async () => {
  const fetcher = vi.fn(async () => Response.json([]));
  const one = clientFor(fetcher);
  const two = clientFor(fetcher);
  const signal = new AbortController().signal;
  await Promise.all([one.getUsageQuotas!(), one.getUsageQuotas!(), one.getUsageQuotas!(signal), two.getUsageQuotas!()]);
  expect(fetcher).toHaveBeenCalledTimes(2);
  await Promise.all([one.getUsageQuotas!(), one.getUsageQuotas!(undefined, true), one.getUsageQuotas!()]);
  expect(fetcher).toHaveBeenCalledTimes(5);
  const before = one.getUsageQuotas!();
  one.clearConditionalCaches!();
  await Promise.all([before, one.getUsageQuotas!()]);
  expect(fetcher).toHaveBeenCalledTimes(7);
});

it("accepts only bounded redacted binding review differences and never resends a rejection", async () => {
  const row = { field: "httpProxy", before: "unset", current: "set" };
  const detail = { kind: "binding_review_conflict", reason: "version", baseline: "preview", changes: [row] };
  for (const candidate of [
    detail,
    { ...detail, changes: [{ ...row, current: "synthetic-value" }] },
    { ...detail, changes: [row, row] },
    { ...detail, changes: [{ ...row, extra: "synthetic-value" }] },
    { ...detail, baseline: "unknown" },
    { ...detail, baseline: "revision" },
    { ...detail, extra: "synthetic-value" },
  ]) {
    const send = vi.fn(async () =>
      Response.json(
        {
          error: {
            code: "command_conflict",
            message: "synthetic-value",
            detail: candidate,
            nextAction: "synthetic-value",
          },
        },
        { status: 409 },
      ),
    );
    const client = createHostClient({ baseUrl: "http://127.0.0.1:4321", token: "test", fetch: send });
    const review = client.bindings!.review!;
    const failure = await review({ action: "unbind", id: "binding", version: "b".repeat(64) }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(HostRequestError);
    expect(failure).toMatchObject({
      status: 409,
      code: "command_conflict",
      detail: candidate === detail ? detail : undefined,
    });
    expect(JSON.stringify(failure)).not.toContain("synthetic-value");
    expect(String(failure)).not.toContain("synthetic-value");
    expect(send).toHaveBeenCalledOnce();
  }
});

it("shares quota reads across binding resolution and preview, then detaches them on apply", async () => {
  const pending: ((response: Response) => void)[] = [];
  const version = "a".repeat(64);
  const client = createHostClient({
    baseUrl: "http://127.0.0.1:4321",
    token: "test",
    fetch: async (url, init) => {
      const { pathname, searchParams } = new URL(String(url));
      if (pathname === UsageRoutes.quotas && (init?.method ?? "GET") === "GET")
        return new Promise<Response>((resolve) => pending.push(resolve));
      if (pathname !== AccountVaultRoutes.accountChange || init?.method !== "POST")
        throw new Error("Unexpected request");
      const { action } = JSON.parse(String(init.body));
      return Response.json({
        reviewProtocol: 1,
        action,
        executor: "codex",
        status: action === "resolve" ? "resolved" : searchParams.has("commandId") ? "applied" : "preview",
        version: action === "resolve" ? null : version,
        binding: null,
        inherited: null,
        poolId: null,
        affectedBindings: [],
        affectedWorkspaces: [],
        affectedSessions: [],
        leasedSessions: [],
      });
    },
  });
  const signal = new AbortController().signal;
  const get = client.getUsageQuotas!;
  const review = client.bindings!.review!;
  const first = get(signal);
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  const resolution = await review({ action: "resolve", executor: "codex", workspaceId: "w1" }, signal);
  expect(resolution.status).toBe("resolved");
  const joined = get(signal);
  expect(pending).toHaveLength(1);
  expect(joined).toBe(first);

  const change = { action: "unbind" as const, id: "binding", expectedRevision: 42 };
  const preview = await review(change, signal);
  expect(get(signal)).toBe(first);
  await review({ ...change, version: preview.version! }, signal);
  const current = get(signal);
  expect(current).not.toBe(first);
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  pending[0]!(Response.json([]));
  await first;
  expect(get(signal)).toBe(current);
  expect(pending).toHaveLength(2);
  pending[1]!(Response.json([]));
  await current;
});

it("keeps quota reads across profile discovery and rejected previews until access is lost", async () => {
  const pending: ((response: Response) => void)[] = [];
  let status = 409;
  const client = clientFor(async (url) => {
    const { pathname } = new URL(String(url));
    if (pathname === UsageRoutes.quotas) return new Promise<Response>((resolve) => pending.push(resolve));
    if (pathname === AccountVaultRoutes.profileDiscover) return Response.json({ candidates: [], scannedAt: 1 });
    if (pathname === AccountVaultRoutes.profileImportPreview) return Response.json({}, { status });
    throw new Error("Unexpected request");
  });
  const signal = new AbortController().signal;
  const first = client.getUsageQuotas!(signal);
  await client.profiles!.discover(signal);
  const preview = () => client.profiles!.previewImport({ kind: "discovered", candidateId: "source" }, signal);
  await expect(preview()).rejects.toMatchObject({ status: 409 });
  expect(client.getUsageQuotas!(signal)).toBe(first);
  status = 401;
  await expect(preview()).rejects.toMatchObject({ status: 401 });
  const next = client.getUsageQuotas!(signal);
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  for (const finish of pending) finish(Response.json([]));
  await Promise.all([first, next]);
});

it("keeps ordinary quota reads joined until settlement and retires only the matching flight", async () => {
  const pending: ((response: Response) => void)[] = [];
  const get = clientFor(() => new Promise<Response>((resolve) => pending.push(resolve))).getUsageQuotas!;
  const signal = new AbortController().signal;
  const first = get();
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  const joined = get(signal);
  expect(get()).toBe(first);
  expect(get(signal)).toBe(joined);
  expect(pending).toHaveLength(1);
  const refresh = get(undefined, true);
  const later = get();
  await vi.waitFor(() => expect(pending).toHaveLength(3));
  for (const finish of pending.slice(0, 2)) finish(Response.json([]));
  await Promise.all([first, joined, refresh]);
  expect(get()).toBe(later);
  expect(pending).toHaveLength(3);
  pending[2]!(Response.json({}, { status: 403 }));
  await expect(later).rejects.toMatchObject({ status: 403 });
  const retry = get();
  await vi.waitFor(() => expect(pending).toHaveLength(4));
  pending[3]!(Response.json([]));
  await expect(retry).resolves.toEqual([]);
});

it.each(["quota", "summary"] as const)(
  "joins ordinary %s reads and cancels only after the last observer leaves",
  async (kind) => {
    const calls: { signal: AbortSignal | null | undefined; done: (response: Response) => void }[] = [];
    const client = clientFor(
      (_url, init) => new Promise<Response>((done) => calls.push({ signal: init?.signal, done })),
    );
    const get = (signal?: AbortSignal) =>
      kind === "quota" ? client.getUsageQuotas!(signal) : client.getUsageSummary!("30d", signal);
    const a = new AbortController();
    const b = new AbortController();
    const one = get(a.signal);
    const two = get(b.signal);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    a.abort();
    await expect(one).rejects.toMatchObject({ name: "AbortError" });
    expect(calls[0]?.signal?.aborted).toBe(false);
    expect(get(b.signal)).toBe(two);
    await expect(get(a.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toHaveLength(1);
    b.abort();
    await expect(two).rejects.toMatchObject({ name: "AbortError" });
    expect(calls[0]?.signal?.aborted).toBe(true);
    calls[0]!.done(Response.json([]));
    const retry = get();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    if (kind === "quota") {
      calls[1]!.done(Response.json([]));
      await expect(retry).resolves.toEqual([]);
    } else {
      const distinct = client.getUsageSummary!({ range: "30d", includeQuotas: false });
      await vi.waitFor(() => expect(calls).toHaveLength(3));
      for (const call of calls.slice(1)) call.done(Response.json({}, { status: 403 }));
      const results = await Promise.allSettled([retry, distinct]);
      expect(results.map((value) => value.status)).toEqual(["rejected", "rejected"]);
    }
  },
);

it("requires the operation-specific login capability before sending a secret or native mutation", async () => {
  let available: boolean | undefined;
  const writes: unknown[] = [];
  const client = createHostClient({
    baseUrl: "http://127.0.0.1:4321",
    token: "test",
    fetch: async (_url, init) => {
      if (init?.method === "POST") {
        writes.push(JSON.parse(String(init.body)));
        return Response.json({ ok: true });
      }
      return Response.json({
        executors: [
          {
            id: "codex",
            accountRoutingVersion: 1,
            ...(available !== undefined ? { accountLifecycle: { targetedLogin: available } } : {}),
          },
        ],
      });
    },
  });
  const auth = client.agentAuth!;
  for (const value of [undefined, false]) {
    available = value;
    await expect(
      auth.start({ executor: "codex", methodId: "api_key", inputs: { apiKey: "synthetic" } }),
    ).rejects.toMatchObject({ code: "unsupported" });
    await expect(auth.switchAccount("codex", { accountId: "second" })).rejects.toMatchObject({ code: "unsupported" });
    await expect(auth.logout("codex", "openai", "first", "work")).rejects.toMatchObject({ code: "unsupported" });
  }
  expect(writes).toHaveLength(0);
  available = true;
  const review = {
    activeAccountId: "first",
    activeProvider: "openai",
    expectedBindingRevision: 12,
    expectedProfileRevision: "config",
    organizationId: null,
    workspaceAccountId: "team",
  };
  await expect(auth.logout("codex", "openai", "first", "work", review)).resolves.toMatchObject({
    ok: false,
    readback: "unknown",
  });
  expect(writes).toEqual([{ provider: "openai", accountId: "first", profileId: "work", review }]);
});

it("guards profile overwrites on the target executor and forwards only the reviewed version", async () => {
  const profile = {
    id: "work",
    executor: "codex",
    mode: "managed",
    name: "Work",
    directory: "/work",
    clonedFromDefault: false,
    createdAt: 1,
    updatedAt: 2,
    configRevision: "r1",
  };
  const writes: unknown[] = [];
  let supported = false;
  let reads = 0;
  const profiles = createHostClient({
    baseUrl: "http://127.0.0.1:4321",
    token: "test",
    fetch: async (_url, init) => {
      if (init?.method === "POST") {
        writes.push(JSON.parse(String(init.body)));
        return Response.json({ profile, probe: { state: "unknown", account: null }, updatedExisting: true });
      }
      reads++;
      return Response.json({
        executors: [
          { id: "codex", accountLifecycle: { targetedLogin: supported } },
          { id: "claude", accountLifecycle: { targetedLogin: true } },
        ],
        agentProfiles: [profile],
      });
    },
  }).profiles!;
  const fresh = {
    kind: "payload",
    executor: "codex",
    format: "auto",
    rawPayload: "synthetic",
    forceOverwrite: false,
    cloneBaseConfig: true,
    skipProbe: true,
  } as const;
  await profiles.import(fresh);
  expect(reads).toBe(0);
  const overwriteVersion = "a".repeat(64);
  const payload = { ...fresh, targetProfileId: "work", overwriteVersion };
  const discovered = {
    kind: "discovered",
    candidateId: "source",
    targetProfileId: "work",
    overwriteVersion,
    allowKeychainRead: false,
    forceOverwrite: true,
    cloneBaseConfig: false,
    skipProbe: true,
  } as const;
  await expect(profiles.previewImport(payload)).rejects.toMatchObject({ code: "unsupported" });
  await expect(profiles.import(payload)).rejects.toMatchObject({ code: "unsupported" });
  await expect(profiles.import(discovered)).rejects.toMatchObject({ code: "unsupported" });
  supported = true;
  await expect(profiles.import({ ...fresh, overwriteVersion })).rejects.toMatchObject({ status: 400 });
  await expect(profiles.import({ ...fresh, targetProfileId: "work", forceOverwrite: true })).rejects.toMatchObject({
    code: "profile_changed",
  });
  await expect(profiles.import({ ...payload, executor: "claude" })).rejects.toMatchObject({ code: "profile_changed" });
  await expect(profiles.import({ ...payload, targetProfileId: "removed" })).rejects.toMatchObject({ status: 409 });
  expect(writes).toEqual([fresh]);
  await profiles.import(payload);
  await profiles.import(discovered);
  expect(writes).toEqual([fresh, payload, discovered]);
});

describe("recovering a registered pool creation", () => {
  const headers = { "x-ramulus-host-id": "owner", "x-ramulus-data-epoch": "one" };
  const snapshot = (supported = true) =>
    Response.json({ executors: [{ id: "codex", accountLifecycle: { poolCreateReceipt: supported } }] }, { headers });
  const input = () => ({
    name: "PRIVATE-name",
    executor: "codex",
    members: [{ target: { kind: "isolated_profile" as const, profileId: "PRIVATE-profile" } }],
  });
  const result = { poolId: "created", revision: "initial" };

  it.each(["lost", "outcome_unknown"])("registers before POST and confirms %s by GET only", async (failure) => {
    const data = input();
    const commandId = newAccountCommandId();
    const steps: string[] = [];
    const writes: { path: string; body: unknown }[] = [];
    let saved: PoolCreateReference | undefined;
    const body = JSON.stringify(data);
    const client = clientFor(async (url, init) => {
      if (init?.method !== "POST") {
        steps.push("snapshot");
        return snapshot();
      }
      const path = new URL(String(url));
      steps.push(path.searchParams.get("commandId")!);
      writes.push({ path: path.pathname, body: init.body });
      if (failure === "lost") throw new TypeError("lost");
      return Response.json({ error: { code: failure, message: "pending" } }, { status: 409, headers });
    });
    const write = client.pools!.create(data, commandId, {
      register: async (ref) => {
        saved = structuredClone(ref);
        steps.push("registered");
        data.name = "edited";
      },
    });
    await expect(write).rejects.toBeInstanceOf(CommandOutcomeUnknownError);
    expect(steps).toEqual(["snapshot", "registered", commandId]);
    expect(writes).toEqual([{ path: AccountVaultRoutes.pools, body }]);
    const digest = expectedWriteDigest(AccountVaultRoutes.pools, body);
    expect(saved).toEqual({ commandId, hostId: "owner", dataEpoch: "one", grantId: null, executor: "codex", digest });
    const reopened = clientFor(async (url, init) => {
      steps.push(init?.method ?? "GET");
      expect(String(url)).toContain(`/receipts/${commandId}`);
      expect(new Headers(init?.headers).get(RECEIPT_MATCH_HEADER)).toBe(`v1.${digest}`);
      return Response.json({ ...receipt, commandId, result, requestMatched: true }, { headers });
    });
    await expect(reopened.pools!.confirmCreate!(saved!)).resolves.toEqual(result);
    expect(steps).toEqual(["snapshot", "registered", commandId, "GET"]);
  });

  it.each(["legacy", "storage", "retired"])("prevents dispatch on %s without downgrading", async (kind) => {
    const methods: string[] = [];
    const client = clientFor(async (_url, init) => {
      methods.push(init?.method ?? "GET");
      return snapshot(kind !== "legacy");
    });
    let current = true;
    const register = vi.fn(async () => {
      if (kind === "storage") throw new Error("unavailable");
      current = false;
    });
    await expect(
      client.pools!.create(input(), newAccountCommandId(), { register, isCurrent: () => current }),
    ).rejects.toThrow();
    expect(register).toHaveBeenCalledTimes(kind === "legacy" ? 0 : 1);
    expect(methods).toEqual(["GET"]);
  });

  it.each(["unmatched", "id", "host", "epoch", "grant", "pending", "pool", "revision", "executor"])(
    "never confirms a creation on missing or conflicting proof (%s)",
    async (kind) => {
      const commandId = newAccountCommandId();
      const grant = { id: "original" };
      const reads: string[] = [];
      const client = createHostClient({
        baseUrl: "http://host",
        device: { token: "synthetic", hostId: "owner", dataEpoch: "one", grant },
        fetch: async (_url, init) => {
          reads.push(init?.method ?? "GET");
          if (kind === "grant") grant.id = "different";
          return Response.json(
            {
              ...receipt,
              commandId: kind === "id" ? "other" : commandId,
              requestMatched: kind !== "unmatched",
              status: kind === "pending" ? "rejected" : "accepted",
              result: {
                poolId: kind === "pool" ? "" : result.poolId,
                revision: kind === "revision" ? "" : result.revision,
                ...(kind === "executor" && { executor: "different" }),
              },
            },
            {
              headers: {
                ...headers,
                ...(kind === "host" && { "x-ramulus-host-id": "another" }),
                ...(kind === "epoch" && { "x-ramulus-data-epoch": "two" }),
              },
            },
          );
        },
      });
      const ref = { commandId, hostId: "owner", dataEpoch: "one", executor: "codex", digest: "a".repeat(64) };
      await expect(client.pools!.confirmCreate!({ ...ref, grantId: "other" })).rejects.toBeInstanceOf(
        CommandOutcomeUnknownError,
      );
      expect(reads).toEqual([]);
      await expect(client.pools!.confirmCreate!({ ...ref, grantId: "original" })).rejects.toBeInstanceOf(
        CommandOutcomeUnknownError,
      );
      expect(reads).toEqual(["GET"]);
    },
  );
});

describe("recovering a targeted login after restart", () => {
  const headers = { "x-ramulus-host-id": "local", "x-ramulus-data-epoch": "original" };
  const snapshot = () =>
    Response.json(
      { executors: [{ id: "codex", accountLifecycle: { targetedLogin: true, loginReceipt: true } }] },
      { headers },
    );
  it.each([false, true])(
    "refuses legacy targeted login without receipt negotiation, explicit ID %s",
    async (explicit) => {
      const methods: string[] = [];
      const register = vi.fn();
      const client = clientFor(async (_url, init) => {
        methods.push(init?.method ?? "GET");
        return Response.json(
          {
            executors: [
              { id: "codex", accountLifecycle: { targetedLogin: true } },
              { id: "other", accountLifecycle: { targetedLogin: true, loginReceipt: true } },
            ],
          },
          { headers },
        );
      });
      await expect(
        client.agentAuth!.logout(
          "codex",
          "openai",
          null,
          null,
          undefined,
          explicit ? { commandId: newAccountCommandId() } : { register },
        ),
      ).rejects.toMatchObject({ code: "unsupported" });
      expect(register).not.toHaveBeenCalled();
      expect(methods).toEqual(["GET"]);
    },
  );
  it("does not dispatch with a retired browser partition after registration", async () => {
    const requests: string[] = [];
    const client = clientFor(async (_url, init) => {
      requests.push(init?.method ?? "GET");
      return snapshot();
    });
    let current = true;
    await expect(
      client.agentAuth!.logout("codex", "openai", null, null, undefined, {
        register: async () => {
          current = false;
        },
        isCurrent: () => current,
      }),
    ).rejects.toMatchObject({ code: "account_changed" });
    expect(requests).toEqual(["GET"]);
  });
  it("registers only a digest of frozen bytes before dispatch and confirms by GET alone", async () => {
    const commandId = newAccountCommandId();
    const payload = { accountId: "original-account", provider: "openai" };
    let saved: LoginActionReference | undefined;
    const requests: string[] = [];
    const client = clientFor(async (url, init) => {
      const path = new URL(String(url));
      if (init?.method === "POST") {
        requests.push("write");
        expect(path.searchParams.get("commandId")).toBe(commandId);
        expect(JSON.parse(String(init.body))).toEqual({ accountId: "original-account", provider: "openai" });
        expect(saved?.digest).toBe(expectedWriteDigest(path.pathname, String(init.body)));
        throw new TypeError("lost");
      }
      if (path.pathname.includes("/receipts/")) {
        requests.push("lost");
        return Response.json({ error: { code: "receipt_not_found", message: "missing" } }, { status: 404, headers });
      }
      return snapshot();
    });
    await expect(
      client.agentAuth!.switchAccount("codex", payload, {
        commandId,
        register: async (ref) => {
          saved = structuredClone(ref);
          payload.accountId = "edited";
          requests.push("registered");
        },
      }),
    ).rejects.toBeInstanceOf(CommandOutcomeUnknownError);
    expect(requests).toEqual(["registered", "write", "lost"]);
    expect(JSON.stringify(saved)).not.toContain("original-account");
    const reads: string[] = [];
    const next = clientFor(async (url, init) => {
      reads.push(init?.method ?? "GET");
      expect(String(url)).toContain(`/receipts/${commandId}`);
      expect(new Headers(init?.headers).get(RECEIPT_MATCH_HEADER)).toBe(`v1.${saved?.digest}`);
      return Response.json(
        { ...receipt, commandId, requestMatched: true, result: { executor: "codex", readback: "observed" } },
        { headers },
      );
    });
    await expect(next.agentAuth!.confirmLogin!(saved!)).resolves.toEqual({ ok: true, readback: "observed" });
    await expect(next.agentAuth!.confirmLogin!({ ...saved!, grantId: "other" })).rejects.toBeInstanceOf(
      CommandOutcomeUnknownError,
    );
    expect(reads).toEqual(["GET"]);
  });
  const loginReference = (): LoginActionReference => ({
    commandId: newAccountCommandId(),
    hostId: "local",
    dataEpoch: "original",
    executor: "codex",
    digest: "a".repeat(64),
  });
  const rejection = (commandId: string, code: string) => ({
    ...receipt,
    commandId,
    requestMatched: true,
    status: "rejected",
    error: { code, message: "PRIVATE-host-message" },
  });
  it.each([
    "account_changed",
    "binding_changed",
    "profile_changed",
    "bad_request",
    "not_found",
    "unsupported",
    "forbidden",
  ])("confirms a matched pre-dispatch rejection for %s by GET alone", async (reason) => {
    const ref = loginReference();
    const reads: string[] = [];
    const client = clientFor(async (url, init) => {
      reads.push(init?.method ?? "GET");
      expect(String(url)).toContain(`/receipts/${ref.commandId}`);
      expect(new Headers(init?.headers).get(RECEIPT_MATCH_HEADER)).toBe(`v1.${ref.digest}`);
      return Response.json(rejection(ref.commandId, reason), { headers });
    });
    const read = client.agentAuth!.confirmLogin!(ref);
    await expect(read).rejects.toBeInstanceOf(LoginNotAppliedError);
    await expect(read).rejects.toBeInstanceOf(HostRequestError);
    await expect(read).rejects.toMatchObject({
      status: 409,
      code: "login_not_applied",
      commandId: ref.commandId,
      reason,
    });
    await expect(read).rejects.not.toThrow("PRIVATE");
    expect(reads).toEqual(["GET"]);
  });
  it.each([
    { requestMatched: false },
    { commandId: "other" },
    { result: { executor: "other" } },
    { error: null },
    { error: { code: "outcome_unknown", message: "pending" } },
    { error: { code: "login_not_applied", message: "unrecognized" } },
  ])("keeps an unverified or inconclusive rejection unknown for %j", async (patch) => {
    const ref = loginReference();
    const client = clientFor(async () =>
      Response.json({ ...rejection(ref.commandId, "account_changed"), ...patch }, { headers }),
    );
    await expect(client.agentAuth!.confirmLogin!(ref)).rejects.toBeInstanceOf(CommandOutcomeUnknownError);
  });
  it("rechecks the device grant before confirming a rejection", async () => {
    const ref = { ...loginReference(), grantId: "original-grant" };
    const grant = { id: ref.grantId };
    const client = createHostClient({
      baseUrl: "http://host",
      device: { token: "synthetic", hostId: ref.hostId, dataEpoch: ref.dataEpoch, grant },
      fetch: async () => {
        grant.id = "replacement-grant";
        return Response.json(rejection(ref.commandId, "forbidden"), { headers });
      },
    });
    await expect(client.agentAuth!.confirmLogin!(ref)).rejects.toBeInstanceOf(CommandOutcomeUnknownError);
    expect(grant.id).toBe("replacement-grant");
  });
  it.each(["account_changed", "login_not_applied", "thrown instance"])(
    "keeps a lookup failure unknown even when the transport returns %s",
    async (code) => {
      const ref = loginReference();
      const client = clientFor(async () => {
        if (code === "thrown instance") throw new LoginNotAppliedError(ref.commandId, "account_changed");
        return Response.json(rejection(ref.commandId, code), { status: 409, headers });
      });
      await expect(client.agentAuth!.confirmLogin!(ref)).rejects.toBeInstanceOf(CommandOutcomeUnknownError);
    },
  );
  it("does not dispatch after registration fails or a different epoch takes over", async () => {
    const writes: string[] = [];
    let replaced = false;
    const client = clientFor(async (url, init) => {
      if (init?.method === "POST") writes.push(String(url));
      return replaced
        ? Response.json({ executors: [] }, { headers: { ...headers, "x-ramulus-data-epoch": "new" } })
        : snapshot();
    });
    const run = (register: () => Promise<void>) =>
      client.agentAuth!.logout("codex", "openai", "user", null, undefined, { register });
    await expect(
      run(async () => {
        throw Error("storage failed");
      }),
    ).rejects.toThrow("storage failed");
    await expect(
      run(async () => {
        replaced = true;
        await client.snapshot().catch(() => null);
      }),
    ).rejects.toMatchObject({ code: "account_changed" });
    expect(writes).toEqual([]);
  });
  it.each(["unmatched", "wrong executor", "missing identity", "wrong id", "unknown", "mismatch", "local"] as const)(
    "keeps receipt semantics for %s",
    async (kind) => {
      const commandId = newAccountCommandId();
      const client = clientFor(async () =>
        Response.json(
          {
            ...receipt,
            commandId: kind === "wrong id" ? newAccountCommandId() : commandId,
            requestMatched: kind !== "unmatched",
            result: {
              executor: kind === "wrong executor" ? "other" : "codex",
              readback: kind === "local" ? "observed" : kind === "mismatch" ? "mismatch" : "unknown",
              localOnly: String(kind === "local"),
            },
          },
          { headers: kind === "missing identity" ? {} : headers },
        ),
      );
      const read = client.agentAuth!.confirmLogin!({
        commandId,
        hostId: "local",
        dataEpoch: "original",
        executor: "codex",
        digest: "a".repeat(64),
      });
      if (kind === "unknown" || kind === "mismatch") await expect(read).resolves.toEqual({ ok: false, readback: kind });
      else if (kind === "local")
        await expect(read).resolves.toEqual({ ok: true, readback: "observed", localOnly: true });
      else await expect(read).rejects.toBeInstanceOf(CommandOutcomeUnknownError);
    },
  );
});

it.each(["missing confirmation", "different Host", "different epoch"] as const)(
  "keeps a lost native action unconfirmed on %s and never resubmits",
  async (change) => {
    let commandId = "";
    let writes = 0;
    let lookups = 0;
    const client = createHostClient({
      baseUrl: "",
      fetch: async (path, init) => {
        const headers = { "x-ramulus-host-id": "local", "x-ramulus-data-epoch": "original" };
        if (init?.method === "POST") {
          commandId = new URL(String(path), "https://host.invalid").searchParams.get("commandId")!;
          writes++;
          throw new TypeError("lost");
        }
        if (String(path).includes("/receipts/")) {
          lookups++;
          if (change === "different Host") headers["x-ramulus-host-id"] = "other";
          if (change === "different epoch") headers["x-ramulus-data-epoch"] = "new";
          return Response.json(
            {
              ...receipt,
              commandId,
              result: { executor: "codex", readback: "observed" },
              ...(change === "missing confirmation" ? {} : { requestMatched: true }),
            },
            { headers },
          );
        }
        return Response.json({ executors: [{ id: "codex", accountLifecycle: { targetedLogin: true } }] }, { headers });
      },
    });
    await expect(client.agentAuth!.logout("codex", "openai", "original")).rejects.toBeInstanceOf(
      CommandOutcomeUnknownError,
    );
    expect({ writes, lookups }).toEqual({ writes: 1, lookups: 1 });
  },
);

it.each(["legacy", "hidden", "other Host", "other epoch"] as const)(
  "keeps a pending submission unresolved on %s",
  async (kind) => {
    const reads: string[] = [];
    const original = { hostId: "source", dataEpoch: "original", grantId: null };
    const client = clientFor(async (path, init) => {
      reads.push(String(path));
      expect(init?.method ?? "GET").toBe("GET");
      const match = new Headers(init?.headers).get(RECEIPT_MATCH_HEADER);
      expect(match).toMatch(/^v1\.[a-f0-9]{64}$/);
      const headers = {
        "x-ramulus-host-id": kind === "other Host" ? "other" : original.hostId,
        "x-ramulus-data-epoch": kind === "other epoch" ? "new" : original.dataEpoch,
      };
      if (kind === "hidden")
        return Response.json({ error: { code: "receipt_not_found", message: "Missing" } }, { status: 404, headers });
      return Response.json(
        { ...receipt, result: { agentId: "a", turnId: "t" }, ...(kind !== "legacy" ? { requestMatched: true } : {}) },
        { headers },
      );
    });
    const store = createHostStore(client, { treeCacheKey: null, initialScope: original });
    try {
      const command = {
        type: "agent.send" as const,
        commandId: receipt.commandId,
        agentId: "a",
        text: "private-draft",
        mentions: [],
        mode: "queue" as const,
      };
      await expect(client.recoverSubmission!(command)).rejects.toBeInstanceOf(CommandOutcomeUnknownError);
      expect(reads).toHaveLength(0);
      for (let i = 0; i < 2; i++) {
        const lookup = store.recoverReceipt!(command, undefined, original);
        if (kind === "legacy")
          await expect(lookup).rejects.toMatchObject({ cause: { code: "receipt_verification_unsupported" } });
        else await expect(lookup).rejects.toBeInstanceOf(CommandOutcomeUnknownError);
      }
      expect(reads).toEqual(Array(kind.startsWith("other") ? 1 : 2).fill("http://host/api/receipts/c-original"));
    } finally {
      store.dispose?.();
    }
  },
);

it.each(["host", "epoch"] as const)(
  "rejects a first submission acknowledgement from a replacement %s",
  async (kind) => {
    const initial = { hostId: "original", dataEpoch: "first" };
    const command = {
      type: "agent.send" as const,
      commandId: receipt.commandId,
      agentId: "agent",
      text: "test",
      mentions: [],
      mode: "queue" as const,
    };
    const calls: string[] = [];
    const client = clientFor(async (url, init) => {
      const post = init?.method === "POST";
      calls.push(post ? "POST" : "GET");
      const moved = calls.length > 1;
      expect(String(url)).toContain(post ? "/api/commands" : "/api/receipts/");
      return Response.json(
        { ...receipt, ...(post ? {} : { requestMatched: true }) },
        {
          headers: {
            "x-ramulus-host-id": moved && kind === "host" ? "replacement" : initial.hostId,
            "x-ramulus-data-epoch": moved && kind === "epoch" ? "second" : initial.dataEpoch,
          },
        },
      );
    });
    await client.getReceipt!(receipt.commandId);
    const { type, commandId, ...body } = command;
    await expect(client.command(type, body, commandId)).rejects.toBeInstanceOf(CommandOutcomeUnknownError);
    const store = createHostStore(client, {
      treeCacheKey: null,
      initialScope: { hostId: "replacement", dataEpoch: "second" },
    });
    try {
      await expect(store.recoverReceipt!(command, undefined, initial)).rejects.toBeInstanceOf(
        CommandOutcomeUnknownError,
      );
      await expect(store.recoverReceipt!(command)).rejects.toBeInstanceOf(CommandOutcomeUnknownError);
      expect(calls).toEqual(["GET", "POST"]);
    } finally {
      store.dispose?.();
    }
  },
);

it.each(["host", "epoch"] as const)(
  "does not dispatch from a stale Store after the transport observes another %s",
  async (kind) => {
    const initial = { hostId: "original", dataEpoch: "first" };
    const calls: string[] = [];
    const client = clientFor(async (_url, init) => {
      calls.push(init?.method ?? "GET");
      return Response.json(receipt, {
        headers: {
          "x-ramulus-host-id": kind === "host" ? "replacement" : initial.hostId,
          "x-ramulus-data-epoch": kind === "epoch" ? "second" : initial.dataEpoch,
        },
      });
    });
    const store = createHostStore(client, { treeCacheKey: null, initialScope: initial });
    try {
      await client.getReceipt!(receipt.commandId);
      await expect(
        store.command("agent.send", { agentId: "agent", text: "test", mentions: [], mode: "queue" }, receipt.commandId),
      ).rejects.toMatchObject({ code: "host_resource_missing" });
      expect(calls).toEqual(["GET"]);
    } finally {
      store.dispose?.();
    }
  },
);
it("accepts an explicit submission scope without enabling unverified inspection", async () => {
  const scope = { hostId: "local", dataEpoch: "first" };
  const client = clientFor(async () =>
    Response.json(
      { ...receipt, requestMatched: true },
      {
        headers: {
          "x-ramulus-host-id": scope.hostId,
          "x-ramulus-data-epoch": scope.dataEpoch,
        },
      },
    ),
  );
  delete client.getReceipt;
  const store = createHostStore(client, { treeCacheKey: null, initialScope: scope });
  try {
    await expect(
      store.recoverReceipt!(
        {
          type: "agent.send",
          agentId: "a",
          text: "draft",
          mode: "queue",
          mentions: [],
          commandId: receipt.commandId,
        },
        undefined,
        scope,
      ),
    ).resolves.toEqual(receipt);
  } finally {
    store.dispose?.();
  }
});

it("recovers native readback and local scope from a receipt without repeating the action", async () => {
  let commandId = "";
  let writes = 0;
  let result: Record<string, string> = {};
  const auth = createHostClient({
    baseUrl: "http://127.0.0.1:4321",
    token: "test",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === "POST") {
        commandId = url.searchParams.get("commandId")!;
        writes++;
        throw new Error("lost response");
      }
      if (url.pathname === `/api/receipts/${commandId}`) {
        expect(new Headers(init?.headers).get(RECEIPT_MATCH_HEADER)).toMatch(/^v1\.[a-f0-9]{64}$/);
        return Response.json({ ...receipt, commandId, requestMatched: true, result });
      }
      return Response.json({ executors: [{ id: "codex", accountLifecycle: { targetedLogin: true } }] });
    },
  }).agentAuth!;
  result = { executor: "codex", readback: "observed", localOnly: "true" };
  await expect(auth.logout("codex", "magpie", "gw")).resolves.toEqual({
    ok: true,
    readback: "observed",
    localOnly: true,
  });
  for (const readback of ["observed", "mismatch", "unknown"]) {
    result = { executor: "codex", readback };
    await expect(auth.switchAccount("codex", { accountId: "second" })).resolves.toEqual({
      ok: readback === "observed",
      readback,
    });
  }
  result = { executor: "codex" };
  await expect(auth.logout("codex", "openai", "first")).resolves.toEqual({ ok: false, readback: "unknown" });
  result = { executor: "other", readback: "observed" };
  await expect(auth.logout("codex", "openai", "first")).rejects.toBeInstanceOf(CommandOutcomeUnknownError);
  expect(writes).toBe(6);
});

it("reuses the displayed native frame only for the same target and never retries input", async () => {
  const digest = "a".repeat(64);
  const frame = () =>
    new Response(new Uint8Array([1, 2]), { headers: { "content-type": "image/png", etag: `"${digest}"` } });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(frame())
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(frame())
    .mockRejectedValueOnce(new Error("lost"));
  const devices = clientFor(fetch).nativeDevices!;
  const first = await devices.screen("a");
  expect(await devices.screen("a", undefined, first)).toBe(first);
  expect(await devices.screen("b", undefined, first)).not.toBe(first);
  expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ kind: "screen", id: "a", previous: digest });
  expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toEqual({ kind: "screen", id: "b" });
  await expect(
    devices.perform({
      instance: crypto.randomUUID(),
      commandId: `c-${crypto.randomUUID()}`,
      action: { kind: "key", id: "a", key: "home" },
    }),
  ).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("checks native file exports and binds upload and cancellation to a single receipt", async () => {
  const digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  const key = { instance: crypto.randomUUID(), commandId: `c-${crypto.randomUUID()}` };
  const response = (hash: string) =>
    new Response("abc", { headers: { "content-type": "application/octet-stream", etag: `"${hash}"` } });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response(digest))
    .mockResolvedValueOnce(response("0".repeat(64)))
    .mockResolvedValueOnce(Response.json({ ...key, state: "running" }))
    .mockResolvedValueOnce(Response.json({ ...key, state: "failed", transfer: "cancelled" }));
  const devices = clientFor(fetch).nativeDevices!;
  const signal = new AbortController().signal;
  const blob = await devices.download!("a", "Demo", "sample.txt", signal);
  expect(await blob.text()).toBe("abc");
  await expect(devices.download!("a", "Demo", "sample.txt", signal)).rejects.toThrow();
  const input = { ...key, id: "android:4:emulator-5556", avd: "Demo", name: "sample.txt" };
  await devices.upload!(input, blob, signal);
  const data = fetch.mock.calls[2]?.[1]?.body as FormData;
  expect(JSON.parse(String(data.get("request")))).toEqual({ ...input, digest });
  expect((await devices.cancelUpload!(key)).transfer).toBe("cancelled");
  expect(JSON.parse(String(fetch.mock.calls[3]?.[1]?.body))).toEqual(key);
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("loads native artwork on demand and tolerates absent bitmaps without replaying the read", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(new Uint8Array([1, 2]), { headers: { "content-type": "image/png" } }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response("unexpected"));
  const artwork = clientFor(fetch).nativeDevices!.artwork!;
  const signal = new AbortController().signal;
  const snapshot = { kind: "snapshotImage", id: "a", avd: "Demo", name: "First", savedAt: 123 } as const;
  expect((await artwork(snapshot, signal))?.size).toBe(2);
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual(snapshot);
  expect(await artwork({ kind: "appIcon", id: "a", appId: "dev.test" }, signal)).toBeNull();
  await expect(artwork(snapshot, signal)).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("binds snapshot reads to both transport and AVD and rejects malformed responses", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ snapshots: [{ name: "Baseline" }] }))
    .mockResolvedValueOnce(Response.json({ snapshots: [{ name: "../bad" }] }));
  const devices = clientFor(fetch).nativeDevices!;
  expect(await devices.snapshots!("android:3:emulator-5554", "Demo")).toEqual({ snapshots: [{ name: "Baseline" }] });
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
    kind: "snapshots",
    id: "android:3:emulator-5554",
    avd: "Demo",
  });
  await expect(devices.snapshots!("android:3:emulator-5554", "Demo")).rejects.toThrow();
});

it("keeps APK bytes out of control JSON, binds the receipt and never replays a lost upload", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ apps: ["dev.test"] }))
    .mockRejectedValueOnce(new Error("lost"));
  const devices = clientFor(fetch).nativeDevices!;
  const key = {
    instance: crypto.randomUUID(),
    commandId: `c-${crypto.randomUUID()}`,
    id: "android:3:a",
    open: true as const,
  };
  expect(await devices.apps!(key.id)).toEqual({ apps: ["dev.test"] });
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ id: key.id, kind: "apps" });
  await expect(devices.installApk!(key, new Blob(["data"]))).rejects.toThrow();
  const body = fetch.mock.calls[1]?.[1]?.body as FormData;
  expect(JSON.parse(String(body.get("request")))).toEqual(key);
  expect(await (body.get("apk") as Blob).text()).toBe("data");
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("negotiates the high-rate Studio timeline on project and camera responses", async () => {
  const capabilities = {
    fps120: true,
    recording: true,
    camera: true,
    microphone: false,
    systemAudio: false,
    region: false,
  };
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ projects: [], capabilities }));
  const client = clientFor(fetch);
  expect((await client.studio("ws", { action: "list" })).capabilities.fps120).toBe(true);
  await client.studioCamera("ws", "p", "take", new Blob(["video"]), 10);
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [path] of fetch.mock.calls) {
    const url = new URL(String(path));
    expect(url.searchParams.get("cursorEffects")).toBe("1");
    expect(url.searchParams.get("fps120")).toBe("1");
    expect(url.searchParams.get("timelineV2")).toBe("1");
    expect(url.searchParams.get("shortcutHints")).toBe("1");
  }
});

it("requests only the first playback part before a seek and pins the file version and consent", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json({ size: 300_000_000, duration: 123, partSeconds: 3.2, etag: "v/1", hasAudio: true }),
    )
    .mockResolvedValueOnce(
      new Response(new Uint8Array([7]), {
        headers: { "content-type": "application/octet-stream", "content-length": "1" },
      }),
    )
    .mockResolvedValueOnce(
      new Response(new Uint8Array([8]), {
        headers: { "content-type": "application/octet-stream", "content-length": "2" },
      }),
    );
  const signal = new AbortController().signal;
  const playback = await clientFor(fetch).openFilePlayback!("ws", "video & 1.mov", {
    signal,
    largeOnly: true,
    allowLarge: true,
  });
  expect(new Uint8Array(await playback!.readPart(0, signal))).toEqual(new Uint8Array([7]));
  expect(fetch).toHaveBeenCalledTimes(2);
  await expect(playback!.readPart(25, signal)).rejects.toMatchObject({ code: "invalid_preview" });
  await expect(playback!.readPart(55, signal)).rejects.toThrow(RangeError);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(String(fetch.mock.calls[2]?.[0])).toContain("path=video%20%26%201.mov&allowLarge=1&part=25&etag=v%2F1");
});

it("downloads archived media by its owner, using the original ranges on Relay", async () => {
  const assetKey = `${"a".repeat(64)}.webm`;
  const headers = { "content-type": "video/webm", "content-length": "3", etag: "asset-v1" };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(null, { headers }))
    .mockResolvedValueOnce(
      new Response(new Uint8Array([5, 6, 7]), { status: 206, headers: { ...headers, "content-range": "bytes 0-2/3" } }),
    );
  const relay = createHostClient({ baseUrl: "http://host", fetch, getRouteKind: () => "relay" });
  const opts = { agentId: "fork-2" };
  expect(await relay.createGenuiAssetDownloadTicket!("gen-1", assetKey, "Movie.webm", opts)).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  const original = await relay.openGenuiAssetDownload!("gen-1", assetKey, opts);
  expect(new Uint8Array(await new Response(original.body).arrayBuffer())).toEqual(new Uint8Array([5, 6, 7]));
  expect(fetch.mock.calls.map((call) => String(call[0]))).toEqual(
    Array(2).fill(`http://host/api/genui/gen-1/assets/${assetKey}?agentId=fork-2`),
  );
  expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get("range")).toBe("bytes=0-2");
});

it("opens segmented playback for an archived GenUI video asset", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json({ size: 300_000_000, duration: 123, partSeconds: 3.2, etag: "asset-v1", hasAudio: false }),
    )
    .mockResolvedValueOnce(
      new Response(new Uint8Array([7, 8]), {
        headers: { "content-type": "application/octet-stream", "content-length": "2" },
      }),
    );
  const signal = new AbortController().signal;
  const playback = await clientFor(fetch).openGenuiAssetPlayback!("gen-1", `${"a".repeat(64)}.mp4`, {
    signal,
    largeOnly: false,
    allowLarge: true,
    companionId: "comp-1",
  });
  expect(new Uint8Array(await playback!.readPart(0, signal))).toEqual(new Uint8Array([7, 8]));
  expect(String(fetch.mock.calls[0]?.[0])).toContain("playback=1");
  expect(String(fetch.mock.calls[0]?.[0])).toContain("companionId=comp-1");
  expect(String(fetch.mock.calls[1]?.[0])).toContain("part=0&etag=asset-v1");
});

it.each([204, 404, 405, 403, 413])("only falls back for unavailable playback (%i)", async (status) => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response(null, { status }));
  const result = clientFor(fetch).openFilePlayback!("ws", "video.mov", {
    signal: new AbortController().signal,
    largeOnly: true,
    allowLarge: false,
  });
  if (status === 403 || status === 413) await expect(result).rejects.toMatchObject({ status });
  else expect(await result).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([401, 403])("honors an early same-origin %i without repeating the anonymous request", async (status) => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("__ramulusEarlySnapshot", {
    path: "/api/snapshot?compact=1&archivedLimit=200",
    promise: Promise.resolve(
      Response.json({ error: { code: "unavailable", message: "Host requires access" } }, { status }),
    ),
  });
  const client = createHostClient({ baseUrl: "", fetch });
  await expect(client.snapshot(undefined, { compact: true, archivedLimit: 200 })).rejects.toMatchObject({ status });
  expect(fetch).not.toHaveBeenCalled();
});

it("never replays a maintenance write and recovers only by the original ID on the selected Host", async () => {
  const id = "292e9a4a-0347-48ac-9a77-b9639f1f22e4";
  const fetch = vi.fn<typeof globalThis.fetch>();
  const baseUrl = "http://127.0.0.1:13517";
  const client = createHostClient({ baseUrl, token: "local", fetch, retryDelaysMs: [0, 0] });
  expect(createHostClient({ baseUrl, agentToken: "agent", fetch }).maintenance).toBeUndefined();
  fetch.mockRejectedValueOnce(new TypeError("lost reply"));
  await expect(client.maintenance?.({ type: "apply", id })).rejects.toThrow();
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({
    method: "POST",
    redirect: "error",
    body: JSON.stringify({ type: "apply", id }),
  });
  fetch.mockResolvedValueOnce(
    Response.json({
      protocol: 1,
      version: "1.0.0",
      source: "npm",
      state: "running",
      activity: null,
      issue: null,
      checkedAt: null,
      update: null,
      previousVersion: null,
      operation: null,
      privateHome: "/private",
    }),
  );
  const recovered = await client.maintenance?.({ type: "status", id });
  expect(recovered).not.toHaveProperty("privateHome");
  expect(fetch.mock.calls[1]?.[0]).toBe(`${baseUrl}/api/host/maintenance?id=${id}`);
  expect(fetch).toHaveBeenCalledTimes(2);
});

describe("command receipts", () => {
  it("does not replay POST on operator token rotation or accelerate a server cooldown", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ error: { code: "unauthorized", message: "Expired" } }, { status: 401 }),
    );
    const client = createHostClient({
      baseUrl: "http://host",
      fetch,
      getToken: vi.fn().mockResolvedValueOnce("old").mockResolvedValue("new"),
    });
    await expect(client.command("project.create", input, receipt.commandId)).rejects.toMatchObject({ status: 401 });
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValue(new Response(null, { status: 503, headers: { "Retry-After": "20" } }));
    await expect(client.getReceipt?.(receipt.commandId)).rejects.toMatchObject({ status: 503 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get("authorization")).toBe("Bearer new");
  });
  it("retains the generated ID after a lost response and supports an explicit same-ID request", async () => {
    const sent: unknown[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) => {
      const body = JSON.parse(String(init?.body));
      sent.push(body);
      if (sent.length === 1) throw new TypeError("response lost");
      return Response.json({ ...receipt, commandId: body.commandId });
    });
    const store = createHostStore(clientFor(fetch));

    const outcome = await store.command("project.create", input).catch((err: unknown) => err);
    expect(outcome).toBeInstanceOf(CommandOutcomeUnknownError);
    if (!(outcome instanceof CommandOutcomeUnknownError)) throw new Error("Expected an unknown command outcome");
    expect(outcome.cause).toEqual(new TypeError("response lost"));
    expect(sent).toEqual([{ commandId: outcome.commandId, type: "project.create", ...input }]);

    const retry = await store.command("project.create", input, outcome.commandId);
    expect(sent).toEqual([sent[0], sent[0]]);
    expect(retry.commandId).toBe(outcome.commandId);
  });

  it.each([
    ["wrong receipt ID", () => Response.json({ ...receipt, commandId: "c-unrelated" })],
    ["unreadable receipt", () => new Response("{")],
    ["HTTP 500", () => new Response(null, { status: 500 })],
  ])("reports an unknown outcome after %s", async (_, response) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => response());
    await expect(clientFor(fetch).command("project.create", input, receipt.commandId)).rejects.toMatchObject({
      name: "CommandOutcomeUnknownError",
      commandId: receipt.commandId,
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [400, "invalid_command", "Invalid command"],
    [409, "conflict", "Conflict"],
    [413, "body_too_large", "请求内容过大"],
    [422, "unprocessable", "Invalid state"],
    [429, "rate_limited", "Too many requests"],
  ])("preserves an HTTP %s error from before command execution", async (status, code, message) => {
    const client = clientFor(async () => Response.json({ error: { code, message } }, { status }));
    await expect(client.command("project.create", input, receipt.commandId)).rejects.toMatchObject(
      new HostRequestError(status, code, message),
    );
  });

  it.each(["forbidden", "outcome_unknown"])("returns a matched rejected receipt with code %s", async (code) => {
    const rejected: Receipt = { ...receipt, status: "rejected", error: { code, message: "Command status" } };
    const client = clientFor(async () => Response.json(rejected));
    await expect(client.command("project.create", input, receipt.commandId)).resolves.toEqual(rejected);
  });

  it("can send commands when LAN HTTP exposes getRandomValues without randomUUID", async () => {
    vi.stubGlobal("crypto", {
      getRandomValues(bytes: Uint8Array) {
        return bytes.fill(0x2f);
      },
    });
    const fetch: typeof globalThis.fetch = async (_, init) =>
      Response.json({ ...receipt, commandId: JSON.parse(String(init?.body)).commandId });
    await expect(clientFor(fetch).command("project.create", input)).resolves.toMatchObject({
      commandId: `c-${"2f".repeat(16)}`,
    });
  });
});

describe("typed reads", () => {
  it("rejects a conversation for a different Agent", async () => {
    const client = clientFor(async () => Response.json({ agentId: "other", turns: [], items: [] }));
    await expect(client.conversation("a1")).rejects.toThrow("agentId does not match");
  });

  it("marks speculative conversation reads so interactive requests can pass them on weak links", async () => {
    const seen = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      expect(new Headers(init?.headers).get("x-ramulus-prefetch")).toBe("1");
      return Response.json({ agentId: "a1", turns: [], items: [] });
    });
    const client = clientFor(seen);
    await client.conversation("a1", { compact: true, prefetch: true });
    expect(seen).toHaveBeenCalledOnce();
  });

  it("rejects a successful non-SSE response when opening an event stream", async () => {
    const client = clientFor(async () => new Response("<html></html>", { headers: { "content-type": "text/html" } }));
    const events = client.observe(0, new AbortController().signal);
    await expect(events.next()).rejects.toMatchObject({ code: "invalid_stream" });
  });

  it("validates terminal event payloads before yielding them", async () => {
    const client = clientFor(
      async () =>
        new Response('event: data\ndata: "output"\n\nevent: exit\ndata: "0"\n\n', {
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        }),
    );
    let opened = 0;
    const events = client.streamTerminal("term", new AbortController().signal, { onOpen: () => opened++ });
    expect(opened).toBe(0);
    await expect(events.next()).resolves.toEqual({ done: false, value: { type: "data", data: "output" } });
    expect(opened).toBe(1);
    await expect(events.next()).rejects.toThrow();
  });

  it("reads CarriedContextBundle from /api/agents/:id/context-bundle with optional query parameters", async () => {
    const requestedUrls: string[] = [];
    const sampleBundle = {
      sourceAgentId: "a/1",
      sourceTitle: "Debug session",
      sourceExecutor: "codex",
      sourceModel: "gpt-5",
      sourceWorkspaceId: "w-1",
      sourceWorkspaceName: "Repo",
      sourceBranch: "main",
      upToTurnId: "t-2",
      upToTurnIndex: 2,
      turnCount: 2,
      preset: "compact" as const,
      estimatedTokens: 320,
      truncated: false,
      omittedChars: 0,
      modifiedFiles: ["src/a.ts"],
      referencedFiles: ["src/b.ts"],
      previewLines: ["Fixed race condition"],
      markdown: "# Carried Context\n\nFixed race condition",
      createdAt: 1000,
    };
    const client = clientFor(async (input) => {
      requestedUrls.push(String(input));
      return Response.json(sampleBundle);
    });

    const plain = await client.readAgentContextBundle!("a/1");
    expect(plain).toEqual(sampleBundle);
    expect(requestedUrls[0]).toBe("http://host/api/agents/a%2F1/context-bundle");

    const filtered = await client.readAgentContextBundle!("a/1", {
      upToTurnId: "t-2",
      preset: "compact",
      targetExecutor: "claude",
      targetModel: "claude-sonnet-4-5",
    });
    expect(filtered.markdown).toBe(sampleBundle.markdown);
    const parsedUrl = new URL(requestedUrls[1]!);
    expect(parsedUrl.pathname).toBe("/api/agents/a%2F1/context-bundle");
    expect(parsedUrl.searchParams.get("upToTurnId")).toBe("t-2");
    expect(parsedUrl.searchParams.get("preset")).toBe("compact");
    expect(parsedUrl.searchParams.get("targetExecutor")).toBe("claude");
    expect(parsedUrl.searchParams.get("targetModel")).toBe("claude-sonnet-4-5");

    // Null optional query fields are omitted cleanly.
    await client.readAgentContextBundle!("a/1", { upToTurnId: null, targetModel: null });
    expect(requestedUrls[2]).toBe("http://host/api/agents/a%2F1/context-bundle");
  });
});

it("sends a JSON mutation when prewarming an Agent from a paired browser", async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ status: "warming" }, { status: 202 }));
  await clientFor(fetcher).warmAgent?.("a/1");
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    "http://host/api/agents/a%2F1/warm",
    expect.objectContaining({ method: "POST", body: "{}", credentials: "same-origin" }),
  );
  expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("content-type")).toBe("application/json");
});

describe("Computer V2 client", () => {
  it("exposes client.computer across loopback, remote, and agent-token clients", () => {
    expect(createHostClient({ baseUrl: "" }).computer).toBeDefined();
    expect(createHostClient({ baseUrl: "https://somewhere.example", token: "fixture" }).computer).toBeDefined();
    expect(createHostClient({ baseUrl: "http://127.0.0.1:4317", agentToken: "a".repeat(32) }).computer).toBeDefined();
  });

  it("forwards Authorization headers for computer status requests", async () => {
    const fetcher = vi.fn<typeof fetch>(async (_path, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture");
      return Response.json({
        ready: true,
        status: "ready",
        version: "0.2.0",
        message: null,
        connected: true,
        platform: "darwin",
        arch: "arm64",
        encoders: ["videotoolbox"],
        capabilities: { pointerShape: true, backgroundInput: true },
        activeSessions: 0,
      });
    });
    const client = createHostClient({ baseUrl: "http://127.0.0.1:4317", token: "fixture", fetch: fetcher });
    const status = await client.computer.status();
    expect(status.ready).toBe(true);
    expect(status.encoders).toEqual(["videotoolbox"]);
  });
});

it("allows cold plugin discovery to finish without changing ordinary, device or explicit deadlines", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const fetch: typeof globalThis.fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/plugins/capabilities")
      return Response.json({
        protocol: 1,
        sdkMajor: 1,
        sdkMinor: 0,
        hostApi: 1,
        views: [],
        features: [],
        entries: ["builtin"],
        capabilities: [],
      });
    if (path === "/api/plugins/installations")
      return Response.json({ items: [], canManage: true, seq: 1, cursor: null });
    if (path === "/api/plugins/tools") return Response.json([]);
    return new Response(null, { status: 404 });
  };
  const options = { baseUrl: "http://host", fetch };
  try {
    const api = createHostClient(options).plugins!;
    await Promise.all([api.capabilities(), api.capabilities()]);
    await api.list("w");
    await api.tools("w");
    expect(timeout.mock.calls).toEqual([[60_000], [60_000], [60_000]]);
    timeout.mockClear();
    await expect(api.run("w", "prun-missing")).rejects.toMatchObject({ status: 404 });
    const device = { token: "synthetic", hostId: "owner", dataEpoch: "one", grant: { id: "reader" } };
    await createHostClient({ ...options, device }).plugins!.capabilities();
    await createHostClient({ ...options, requestTimeoutMs: 500 }).plugins!.capabilities();
    expect(timeout.mock.calls).toEqual([[30_000], [30_000], [500]]);
  } finally {
    timeout.mockRestore();
  }
});

describe("plugin authorization loss", () => {
  it.each(["response", "transport"] as const)(
    "bounds catalog remounts after a rejected %s and recovers",
    async (failure) => {
      let paired = false;
      const page = { items: [], canManage: true, seq: 3, cursor: null };
      const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/pair") {
          paired = true;
          return Response.json({ ok: true });
        }
        if (paired) return Response.json(page);
        if (failure === "transport") throw new HostRequestError(401, "unauthorized", "Expired");
        return new Response(null, { status: 401 });
      });
      const client = createHostClient({ baseUrl: "http://127.0.0.1:4317", fetch, retryDelaysMs: [] });
      const api = client.plugins!;
      // A mounted catalog subscribes to session changes and reads once on each
      // mount. Cap this loop so a regression cannot flood a development Host.
      const mount = async () => {
        for (let i = 0; i < 6; i++) {
          const session = api.session;
          await api.list("w1").catch(() => {});
          if (!session.aborted) break;
        }
      };
      const old = api.session;
      const editing = api.editingSession;
      await mount();
      expect(old.aborted).toBe(true);
      expect(editing.aborted).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(2);
      const denied = api.session;
      await expect(api.list("w1")).rejects.toMatchObject({ status: 401 });
      expect(api.session).toBe(denied);
      await client.pair("test-code");
      expect(denied.aborted).toBe(true);
      expect(await api.list("w1")).toEqual(page);
      const active = api.session;
      paired = false;
      fetch.mockClear();
      await mount();
      expect(active.aborted).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(2);
      // A refreshed token or a new cookie in another tab can also restore access.
      paired = true;
      expect(await api.list("w1")).toEqual(page);
      const restored = api.session;
      paired = false;
      await mount();
      expect(restored.aborted).toBe(true);
    },
  );

  it("ignores a late 401 from a retired authority after browser pairing", async () => {
    let finish!: (response: Response) => void;
    let begin!: () => void;
    const late = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const started = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async (url) => {
        if (new URL(String(url)).pathname === "/api/pair") return Response.json({ ok: true });
        begin();
        return late;
      },
      retryDelaysMs: [],
    });
    const stale = client.listFiles("w1", "");
    await started;
    await client.pair("test-code");
    const session = client.plugins!.session;
    finish(new Response(null, { status: 401 }));
    await expect(stale).rejects.toMatchObject({ status: 401 });
    expect(session.aborted).toBe(false);
  });
});

describe("getToken caching, 401 refresh retry, and workspaceTree ETag", () => {
  it("caches getToken() with single-flight dedupe, retries once on 401, and invalidates on instance change", async () => {
    let tokenSeq = 0;
    const getToken = vi.fn(async () => `tok-${++tokenSeq}`);
    let validToken = "tok-1";
    let instanceId = "inst-1";
    const seenAuth: (string | null)[] = [];

    const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
      const auth = new Headers(init?.headers).get("authorization");
      seenAuth.push(auth);
      if (auth !== `Bearer ${validToken}`) {
        return Response.json(
          { error: { code: "unauthorized", message: "expired" } },
          { status: 401, headers: { "x-ramulus-instance-id": instanceId } },
        );
      }
      return Response.json([], { headers: { "x-ramulus-instance-id": instanceId } });
    });

    const client = createHostClient({ baseUrl: "http://127.0.0.1:4317", getToken, fetch: fetcher });

    // Concurrent calls share a single getToken() flight.
    await Promise.all([client.listFiles("w1", ""), client.listFiles("w1", "src")]);
    expect(getToken).toHaveBeenCalledTimes(1);

    // Subsequent call reuses cached token.
    await client.listFiles("w1", "docs");
    expect(getToken).toHaveBeenCalledTimes(1);

    // Token rotates on Host -> 401 invalidates cache, refreshes token once, and retries transparently!
    validToken = "tok-2";
    await client.listFiles("w1", "app");
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(seenAuth.slice(-2)).toEqual(["Bearer tok-1", "Bearer tok-2"]);

    // x-ramulus-instance-id change invalidates cached token for subsequent calls.
    instanceId = "inst-2";
    await client.listFiles("w1", "after-restart");
    validToken = "tok-3";
    await client.listFiles("w1", "post-invalidation");
    expect(getToken).toHaveBeenCalledTimes(3);
    expect(seenAuth.at(-1)).toBe("Bearer tok-3");
  });

  it("refreshes the operator token once on an SSE handshake without losing the cursor", async () => {
    const getToken = vi.fn().mockResolvedValueOnce("old").mockResolvedValue("new");
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers);
      if (headers.get("authorization") !== "Bearer new") return new Response(null, { status: 401 });
      return new Response(": connected\n\n", { headers: { "content-type": "text/event-stream" } });
    });
    const client = createHostClient({ baseUrl: "http://127.0.0.1:4317", getToken, fetch });
    const onOpen = vi.fn();
    const stream = client.observe(42, new AbortController().signal, onOpen, { lastEventId: "42" });
    await expect(stream.next()).resolves.toMatchObject({ done: true });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetch.mock.calls) {
      expect(new URL(String(url)).searchParams.get("since")).toBe("42");
      expect(new Headers(init?.headers).get("last-event-id")).toBe("42");
    }
  });

  it("does not permanently cache null/empty getToken() results", async () => {
    let call = 0;
    const getToken = vi.fn(async () => (++call === 1 ? null : "tok-ready"));
    const auths: (string | null)[] = [];
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      getToken,
      fetch: async (_input, init) => {
        auths.push(new Headers(init?.headers).get("authorization"));
        return Response.json([]);
      },
    });
    await client.listFiles("w1", "");
    await client.listFiles("w1", "");
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(auths).toEqual([null, "Bearer tok-ready"]);
  });

  it("caches workspaceTree() by ETag and handles 304 Not Modified", async () => {
    const etagsSeen: (string | null)[] = [];
    let calls = 0;
    const client = createHostClient({
      baseUrl: "http://host",
      fetch: async (_input, init) => {
        etagsSeen.push(new Headers(init?.headers).get("if-none-match"));
        calls++;
        if (calls === 1) {
          return Response.json(
            { files: ["src/index.ts"], truncated: false, scannedAt: 123 },
            { headers: { etag: '"tree-v1"' } },
          );
        }
        return new Response(null, { status: 304, headers: { etag: '"tree-v1"' } });
      },
    });
    const first = await client.workspaceTree!("w1");
    const second = await client.workspaceTree!("w1");
    expect(first).toEqual({ files: ["src/index.ts"], truncated: false, scannedAt: 123 });
    expect(second).toEqual(first);
    expect(etagsSeen).toEqual([null, '"tree-v1"']);
  });

  it("caches ETag/304 across snapshot, readFile, workspaceChanges, and workspaceDiff, and evicts on writeFile", async () => {
    const ifNoneMatches = new Map<string, (string | null)[]>();
    const counts = new Map<string, number>();
    const client = createHostClient({
      baseUrl: "http://host",
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const key = `${init?.method ?? "GET"} ${url.pathname}${url.search}`;
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        const list = ifNoneMatches.get(key) ?? [];
        list.push(new Headers(init?.headers).get("if-none-match"));
        ifNoneMatches.set(key, list);

        if ((init?.method ?? "GET") === "PUT" && url.pathname === "/api/workspaces/w1/file") {
          return Response.json({ path: "a.ts", size: 2, text: "v2", truncated: false, version: "v2" });
        }
        if (url.pathname === "/api/snapshot") {
          if (n === 2) return new Response(null, { status: 304, headers: { etag: '"snap-1"' } });
          return Response.json(
            {
              seq: 1,
              host: { id: "h1", name: "H", kind: "local", status: "online", version: "1" },
              executors: [],
              projects: [],
              workspaces: [],
              agents: [],
              library: [],
            },
            { headers: { etag: '"snap-1"' } },
          );
        }
        if (url.pathname === "/api/workspaces/w1/file") {
          if (n === 2) return new Response(null, { status: 304, headers: { etag: '"file-1"' } });
          return Response.json(
            { path: "a.ts", size: 2, text: n === 1 ? "v1" : "v2", truncated: false, version: `v${n}` },
            { headers: { etag: `"file-${n}"` } },
          );
        }
        if (url.pathname === "/api/workspaces/w1/changes") {
          if (n === 2) return new Response(null, { status: 304, headers: { etag: '"chg-1"' } });
          return Response.json({ branch: "main", files: [] }, { headers: { etag: '"chg-1"' } });
        }
        if (url.pathname === "/api/workspaces/w1/diff") {
          if (n === 2) return new Response(null, { status: 304, headers: { etag: '"diff-1"' } });
          return Response.json({ patch: "@@ -1 +1 @@" }, { headers: { etag: '"diff-1"' } });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const snap1 = await client.snapshot();
    const snap2 = await client.snapshot();
    expect(snap2).toEqual(snap1);
    expect(ifNoneMatches.get("GET /api/snapshot")).toEqual([null, '"snap-1"']);

    const f1 = await client.readFile("w1", "a.ts");
    const f2 = await client.readFile("w1", "a.ts");
    expect(f2).toEqual(f1);
    expect(ifNoneMatches.get("GET /api/workspaces/w1/file?path=a.ts")).toEqual([null, '"file-1"']);

    // Local write evicts cached file ETag so next read fetches fresh without stale If-None-Match.
    await client.writeFile("w1", "a.ts", "v2");
    const f3 = await client.readFile("w1", "a.ts");
    expect(f3.text).toBe("v2");
    expect(ifNoneMatches.get("GET /api/workspaces/w1/file?path=a.ts")).toEqual([null, '"file-1"', null]);

    const c1 = await client.workspaceChanges("w1");
    const c2 = await client.workspaceChanges("w1");
    expect(c2).toEqual(c1);
    expect(ifNoneMatches.get("GET /api/workspaces/w1/changes")).toEqual([null, '"chg-1"']);

    const d1 = await client.workspaceDiff("w1", "a.ts", "unstaged");
    const d2 = await client.workspaceDiff("w1", "a.ts", "unstaged");
    expect(d2).toEqual(d1);
    expect(ifNoneMatches.get("GET /api/workspaces/w1/diff?path=a.ts&area=unstaged")).toEqual([null, '"diff-1"']);
    expect(client.observedRttMs?.()).toBeGreaterThanOrEqual(0);
  });

  it("resumes bounded chunks at the requested byte of the original revision", async () => {
    const chunk = 1024 * 1024;
    const size = chunk + 3;
    const meta = { "content-type": "application/octet-stream", "content-length": String(size), etag: "v1" };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { headers: meta }))
      .mockResolvedValueOnce(
        new Response(new Uint8Array(chunk), {
          status: 206,
          headers: { ...meta, "content-length": String(chunk), "content-range": `bytes 0-${chunk - 1}/${size}` },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3]), {
          status: 206,
          headers: { ...meta, "content-length": "3", "content-range": `bytes ${chunk}-${size - 1}/${size}` },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([4, 5, 6]), {
          status: 206,
          headers: {
            ...meta,
            etag: "v2",
            "content-length": "3",
            "content-range": `bytes ${chunk}-${size - 1}/${size}`,
          },
        }),
      );
    const download = await clientFor(fetch).openFileDownload!("ws", "demo.mp4");
    const signal = new AbortController().signal;
    await expect(download.readChunk!(-1, signal)).rejects.toThrow(RangeError);
    expect((await download.readChunk!(0, signal)).byteLength).toBe(chunk);
    expect(await download.readChunk!(chunk, signal)).toEqual(new Uint8Array([1, 2, 3]));
    expect(new Headers(fetch.mock.calls[2]?.[1]?.headers).get("range")).toBe(`bytes=${chunk}-${size - 1}`);
    await expect(download.readChunk!(chunk, signal)).rejects.toMatchObject({ code: "file_changed" });
  });

  it("pulls large downloads one bounded range at a time and refuses to combine file versions", async () => {
    const block = 4 * 1024 * 1024;
    const size = block * 250;
    const headers = { "content-type": "application/octet-stream", "content-length": String(size), etag: "v1" };
    const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) => {
      if (init?.method === "HEAD") return new Response(null, { headers });
      const range = new Headers(init?.headers).get("range");
      const first = range === `bytes=0-${block - 1}`;
      return new Response(new Uint8Array(block), {
        status: 206,
        headers: {
          ...headers,
          "content-length": String(block),
          "content-range": `bytes ${range?.slice(6)}/${size}`,
          etag: first ? "v1" : "v2",
        },
      });
    });
    const download = await clientFor(fetch).openFileDownload!("ws", "project.zip");
    expect(download.size).toBe(size);
    expect(fetch).toHaveBeenCalledTimes(1);
    const reader = download.body.getReader();
    expect((await reader.read()).value?.byteLength).toBe(block);
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(reader.read()).rejects.toMatchObject({ code: "file_changed" });
    expect(new Headers(fetch.mock.calls[2]?.[1]?.headers).get("range")).toBe(`bytes=${block}-${2 * block - 1}`);
  });

  it("isolates preview ETags from editor prefixes and clears both after a write", async () => {
    const validators: (string | null)[] = [];
    const file = { path: "a.json", size: 2, text: "{", truncated: true, version: "one" };
    const client = clientFor(async (input, init) => {
      if (init?.method === "PUT") return Response.json({ ...file, text: "{}", truncated: false, version: "two" });
      const preview = new URL(String(input)).searchParams.get("preview") === "text";
      const etag = preview ? '"one:preview"' : '"one"';
      const validator = new Headers(init?.headers).get("if-none-match");
      validators.push(validator);
      return validator === etag
        ? new Response(null, { status: 304, headers: { etag } })
        : Response.json(preview ? { ...file, previewTail: "}" } : file, { headers: { etag } });
    });
    const read = (textPreview: boolean) => client.readFile("w1", "a.json", undefined, { textPreview });
    for (let i = 0; i < 2; i++) {
      expect((await read(false)).previewTail).toBeUndefined();
      expect((await read(true)).previewTail).toBe("}");
    }
    await client.writeFile("w1", "a.json", "{}");
    await read(false);
    await read(true);
    expect(validators).toEqual([null, null, '"one"', '"one:preview"', null, null]);
  });

  it("rejects partial full-asset reads while accepting a decoded compressed body", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("part", { status: 206 }))
      .mockResolvedValueOnce(new Response("part", { headers: { "content-range": "bytes 0-3/8" } }))
      .mockResolvedValueOnce(new Response("part", { headers: { "content-length": "12" } }))
      .mockResolvedValueOnce(
        new Response("decoded", { headers: { "content-length": "12", "content-encoding": "gzip" } }),
      );
    const client = clientFor(fetch);
    await expect(client.readAttachment!("att")).rejects.toMatchObject({ code: "invalid_preview" });
    await expect(client.readFileThumbnail!("w1", "a.png")).rejects.toMatchObject({ code: "invalid_preview" });
    await expect(client.getGenuiAsset!("g1", "image.png")).rejects.toMatchObject({ code: "invalid_preview" });
    expect(await (await client.readAttachment!("att")).text()).toBe("decoded");
  });

  it("rejects a changed original size before buffering the response", async () => {
    const response = new Response("changed", {
      headers: { "content-type": "application/octet-stream", "content-length": "7" },
    });
    const read = vi.spyOn(response, "blob");
    const client = clientFor(async () => response);
    await expect(
      client.readFilePreview("w1", "a.md", undefined, undefined, { download: true, expectedSize: 2 }),
    ).rejects.toMatchObject({ code: "file_changed" });
    expect(read).not.toHaveBeenCalled();
  });

  it("requests original archive bytes only for explicit downloads and rejects partial results", async () => {
    const bytes = new Uint8Array([80, 75, 0, 255]);
    const headers = { "content-type": "application/octet-stream", "content-length": "4" };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(bytes, { headers }))
      .mockResolvedValueOnce(new Response(bytes, { headers, status: 206 }))
      .mockResolvedValueOnce(new Response(bytes.slice(0, 3), { headers }));
    const client = clientFor(fetch);
    await expect(client.readFilePreview("w1", "a&b.zip")).rejects.toMatchObject({ code: "invalid_preview" });
    expect(fetch).not.toHaveBeenCalled();
    const download = () =>
      client.readFilePreview("w1", "a&b.zip", undefined, undefined, { download: true, allowLarge: true });
    expect(new Uint8Array(await (await download()).arrayBuffer())).toEqual(bytes);
    expect(String(fetch.mock.calls[0]?.[0])).toContain("file-preview?path=a%26b.zip&download=1&allowLarge=1");
    await expect(download()).rejects.toMatchObject({ code: "invalid_preview" });
    await expect(download()).rejects.toMatchObject({ code: "invalid_preview" });
  });

  it("reuses a validated file preview on 304 and replaces it when the file changes", async () => {
    let contents = "one";
    let etag = '"v1"';
    const validators: (string | null)[] = [];
    const client = clientFor(async (_, init) => {
      const validator = new Headers(init?.headers).get("if-none-match");
      validators.push(validator);
      if (validator === etag) return new Response(null, { status: 304, headers: { etag } });
      return new Response(contents, {
        headers: { etag, "content-type": "application/octet-stream", "content-length": String(contents.length) },
      });
    });

    const first = await client.readFilePreview("w1", "clip.mp4");
    expect(first.type).toBe("video/mp4");
    expect(await client.readFilePreview("w1", "clip.mp4", undefined, first)).toBe(first);
    expect(await client.readFilePreview("w1", "other.mp4", undefined, first)).not.toBe(first);
    contents = "two";
    etag = '"v2"';
    const changed = await client.readFilePreview("w1", "clip.mp4", undefined, first);
    expect(changed).not.toBe(first);
    expect(await changed.text()).toBe("two");
    expect(await client.readFilePreview("w1", "clip.mp4", undefined, changed)).toBe(changed);
    expect(validators).toEqual([null, '"v1"', null, '"v1"', '"v2"']);
  });

  it("retries idempotent GET requests (including getReceipt) up to 2 times on transient errors and respects AbortSignal", async () => {
    let attempts = 0;
    const client = createHostClient({
      baseUrl: "http://host",
      retryDelaysMs: [5, 10],
      fetch: async () => {
        attempts++;
        if (attempts === 1) return new Response(null, { status: 503 });
        if (attempts === 2) throw new Error("Relay channel disconnected");
        return Response.json({ ...receipt, commandId: "c-12345678" });
      },
    });
    const got = await client.getReceipt!("c-12345678");
    expect(got?.commandId).toBe("c-12345678");
    expect(attempts).toBe(3);

    // Exhausted retries (3 total attempts) reject cleanly.
    let failAttempts = 0;
    const failing = createHostClient({
      baseUrl: "http://host",
      retryDelaysMs: [1, 1],
      fetch: async () => {
        failAttempts++;
        return new Response(null, { status: 502 });
      },
    });
    await expect(failing.listFiles("w1", "")).rejects.toMatchObject({ status: 502 });
    expect(failAttempts).toBe(3);

    // Aborting during retry backoff rejects immediately without extra attempts.
    let abortAttempts = 0;
    const ac = new AbortController();
    const slowRetry = createHostClient({
      baseUrl: "http://host",
      retryDelaysMs: [500, 500],
      fetch: async () => {
        abortAttempts++;
        setTimeout(() => ac.abort(new DOMException("Cancelled", "AbortError")), 10);
        return new Response(null, { status: 504 });
      },
    });
    await expect(slowRetry.listFiles("w1", "", ac.signal)).rejects.toThrow();
    expect(abortAttempts).toBe(1);
  });

  it.each([
    [30_000, 5_000],
    [800, 800],
  ])(
    "bounds the focus acknowledgement with a %i ms request budget and releases its body",
    async (requestTimeoutMs, expectedMs) => {
      const timeout = vi.spyOn(AbortSignal, "timeout");
      const response = Response.json({ ok: true });
      const client = createHostClient({ baseUrl: "http://host", fetch: async () => response, requestTimeoutMs });
      try {
        await client.updateEventFocus?.("s", ["a"], "lan");
        expect(timeout).toHaveBeenCalledExactlyOnceWith(expectedMs);
        expect(response.bodyUsed).toBe(true);
      } finally {
        timeout.mockRestore();
      }
    },
  );

  it("sends initial ?focus=<csv> on observe() and forwards SSE : ping comments to onHeartbeat", async () => {
    let observedUrl = "";
    const onHeartbeat = vi.fn();
    const client = createHostClient({
      baseUrl: "http://host",
      fetch: async (input) => {
        observedUrl = String(input);
        return new Response(': connected\n\n: ping\n\nevent: host\ndata: {"seq":1,"type":"host.cursor"}\n\n', {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const ac = new AbortController();
    const received = [];
    for await (const ev of client.observe(0, ac.signal, undefined, {
      streamId: "s-1",
      focus: ["a1", "a2"],
      onHeartbeat,
    })) {
      received.push(ev);
    }
    expect(new URL(observedUrl).searchParams.get("focus")).toBe("a1,a2");
    expect(onHeartbeat).toHaveBeenCalledTimes(2);
    expect(received).toEqual([{ seq: 1, type: "host.cursor" }]);
  });
});

describe("System Environment Doctor client", () => {
  const sampleReport = {
    checkedAt: 1_700_000_000_000,
    platform: "darwin",
    arch: "arm64",
    nodeVersion: "v22.14.0",
    electronAsNode: true,
    vaultSecurityLevel: "os_keychain" as const,
    managedBinDir: "/Users/test/.ramulus/runtimes/bin",
    bundledRuntimesDir: "/Applications/Ramulus.app/Contents/Resources/runtimes",
    diskFreeBytes: 85_899_345_920,
    runtimes: [
      {
        id: "bun" as const,
        command: "bun",
        aliases: ["bunx", "npx"],
        required: true,
        status: "ready" as const,
        source: "bundled" as const,
        path: "/Users/test/.ramulus/runtimes/bin/bun",
        version: "1.2.4",
        bundledAvailable: true,
        installable: true,
        sizeHintMb: 36,
        error: null,
      },
      {
        id: "ffmpeg" as const,
        command: "ffmpeg",
        aliases: ["ffprobe"],
        required: false,
        status: "missing" as const,
        source: "missing" as const,
        path: null,
        version: null,
        bundledAvailable: false,
        installable: true,
        sizeHintMb: 38,
        error: null,
      },
    ],
    checks: [
      {
        id: "runtime:bun",
        category: "runtime" as const,
        status: "ok" as const,
        code: "runtime_ready",
        detail: "1.2.4",
        action: null,
        runtimeId: "bun" as const,
      },
      {
        id: "runtime:ffmpeg",
        category: "runtime" as const,
        status: "warn" as const,
        code: "runtime_missing",
        detail: null,
        action: "install_runtime" as const,
        runtimeId: "ffmpeg" as const,
      },
    ],
  };

  it("fetches and parses SystemDoctorReport using operator authorization on loopback", async () => {
    let seenUrl = "";
    let seenMethod = "";
    let seenAuth = "";
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op-secret",
      fetch: async (input, init) => {
        seenUrl = String(input);
        seenMethod = init?.method ?? "GET";
        seenAuth = new Headers(init?.headers).get("authorization") ?? "";
        return Response.json(sampleReport);
      },
    });

    const report = await client.getSystemDoctor();
    expect(seenUrl).toBe("http://127.0.0.1:4317/api/system/doctor?catalog=2");
    expect(seenMethod).toBe("GET");
    expect(seenAuth).toBe("Ramulus-Host op-secret");
    expect(report).toEqual(sampleReport);

    await client.getSystemDoctor({ fresh: true });
    expect(seenUrl).toBe("http://127.0.0.1:4317/api/system/doctor?catalog=2&fresh=1");
  });

  it("posts RuntimeInstallInput and validates RuntimeInstallResult", async () => {
    let seenUrl = "";
    let seenMethod = "";
    let seenAuth = "";
    let seenBody: unknown = null;
    const ffmpegEntry = sampleReport.runtimes[1];
    if (!ffmpegEntry) throw new Error("Expected ffmpeg fixture entry");
    const installResponse = {
      ok: true,
      runtime: {
        ...ffmpegEntry,
        status: "ready" as const,
        source: "managed" as const,
        path: "/Users/test/.ramulus/runtimes/bin/ffmpeg",
        version: "7.1",
      },
      message: "Installed ffmpeg 7.1",
    };

    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op-secret",
      fetch: async (input, init) => {
        seenUrl = String(input);
        seenMethod = init?.method ?? "GET";
        seenAuth = new Headers(init?.headers).get("authorization") ?? "";
        seenBody = JSON.parse(String(init?.body));
        return Response.json(installResponse);
      },
    });

    const res = await client.installManagedRuntime({ runtimeId: "ffmpeg", mirror: "cn", force: true });
    expect(seenUrl).toBe("http://127.0.0.1:4317/api/system/runtime/install");
    expect(seenMethod).toBe("POST");
    expect(seenAuth).toBe("Ramulus-Host op-secret");
    expect(seenBody).toEqual({ runtimeId: "ffmpeg", mirror: "cn", force: true });
    expect(res).toEqual(installResponse);
  });

  it("propagates HTTP 403 as HostRequestError and rejects malformed doctor payloads", async () => {
    const forbiddenClient = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async () =>
        Response.json({ error: { code: "operator_required", message: "Operator required" } }, { status: 403 }),
    });
    await expect(forbiddenClient.getSystemDoctor()).rejects.toMatchObject({
      name: "HostRequestError",
      status: 403,
      code: "operator_required",
    });

    const malformedClient = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async () => Response.json({ invalid: true }),
    });
    await expect(malformedClient.getSystemDoctor()).rejects.toThrow();
  });
});

describe("Wave 4 connectivity, push, continuity, and step-up methods", () => {
  const sampleRemoteStatus = {
    config: {
      lanEnabled: true,
      lanOrigin: "https://192.168.1.42:4317",
      tailscaleOrigin: "https://mac.tail.ts.net:4317",
      relayMode: "official" as const,
      relayUrl: null,
      relayConfigured: true,
      pushGatewayUrl: "https://push.ramulus.app",
      pushEnabled: true,
    },
    envLocked: { lanOrigin: false, tailscaleOrigin: false, relay: false },
    tailscale: {
      installed: true,
      running: true,
      dnsName: "mac.tail.ts.net",
      suggestedOrigin: "https://mac.tail.ts.net:4317",
      httpsServeActive: true,
    },
    lan: {
      listenHost: "0.0.0.0",
      port: 4317,
      lanIps: ["192.168.1.42"],
      suggestedHttpUrls: ["http://192.168.1.42:4317"],
    },
  };

  it("reads and updates remote access config with operator auth on loopback", async () => {
    const calls: Array<{ url: string; method: string; auth: string; body: unknown }> = [];
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op-tok",
      fetch: async (input, init) => {
        calls.push({
          url: String(input),
          method: init?.method ?? "GET",
          auth: new Headers(init?.headers).get("authorization") ?? "",
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return Response.json(sampleRemoteStatus);
      },
    });

    const got = await client.getRemoteAccess!();
    expect(got).toEqual(sampleRemoteStatus);
    const updated = await client.updateRemoteAccess!({ lanEnabled: false, relayMode: "official" });
    expect(updated).toEqual(sampleRemoteStatus);
    expect(calls).toEqual([
      {
        url: "http://127.0.0.1:4317/api/host/remote-access",
        method: "GET",
        auth: "Ramulus-Host op-tok",
        body: null,
      },
      {
        url: "http://127.0.0.1:4317/api/host/remote-access",
        method: "PUT",
        auth: "Ramulus-Host op-tok",
        body: { lanEnabled: false, relayMode: "official" },
      },
    ]);
  });

  it("registers and unregisters push tokens", async () => {
    const seen: Array<{ url: string; method: string; body: unknown }> = [];
    const client = clientFor(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      seen.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
      return Response.json({ ok: true });
    });

    await expect(
      client.registerPushToken!({
        platform: "ios",
        token: "apns-token-12345678",
        deviceLabel: "iPhone 16",
        mutedEvents: ["completed"],
      }),
    ).resolves.toEqual({ ok: true });
    await expect(client.unregisterPushToken!("apns-token-12345678")).resolves.toEqual({ ok: true });

    expect(seen[0]).toMatchObject({
      url: "http://host/api/devices/push-token",
      method: "POST",
      body: {
        platform: "ios",
        token: "apns-token-12345678",
        deviceLabel: "iPhone 16",
        mutedEvents: ["completed"],
      },
    });
    expect(seen[1]).toMatchObject({
      url: "http://host/api/devices/push-token?token=apns-token-12345678",
      method: "DELETE",
      body: { token: "apns-token-12345678" },
    });
  });

  it("reads and writes read anchors and recent tabs", async () => {
    let anchorStatus = 404;
    const savedAnchor = { agentId: "a/1", lastReadTurnId: "t-9", updatedAt: 5678 };
    const sampleTabs = [
      {
        key: "agent:a/1",
        kind: "agent" as const,
        title: "Refactor auth",
        workspaceId: "ws-1",
        updatedAt: 9999,
        deviceName: "MacBook Pro",
      },
    ];

    const client = clientFor(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/api/continuity/read-anchor/")) {
        if (method === "GET") {
          return anchorStatus === 404
            ? Response.json({ error: { code: "not_found", message: "No anchor" } }, { status: 404 })
            : Response.json(savedAnchor);
        }
        return Response.json(savedAnchor);
      }
      if (url.endsWith("/api/continuity/recent-tabs")) {
        return Response.json(sampleTabs);
      }
      return new Response(null, { status: 404 });
    });

    await expect(client.getReadAnchor!("a/1")).resolves.toBeNull();
    anchorStatus = 200;
    await expect(client.getReadAnchor!("a/1")).resolves.toEqual(savedAnchor);
    await expect(client.saveReadAnchor!("a/1", "t-9")).resolves.toEqual(savedAnchor);

    await expect(client.getRecentTabs!()).resolves.toEqual(sampleTabs);
    await expect(client.saveRecentTabs!(sampleTabs)).resolves.toEqual(sampleTabs);
  });

  it("handles Web/H5 step-up status, start, and verify endpoints", async () => {
    const client = clientFor(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/auth/step-up/status")) {
        return Response.json({ elevated: false, expiresAt: null, loopback: false });
      }
      if (url.endsWith("/api/auth/step-up/start")) {
        expect(init?.method).toBe("POST");
        return Response.json({ challengeId: "ch-1", expiresAt: 1_700_000_300_000, code: "482910" });
      }
      if (url.endsWith("/api/auth/step-up/verify")) {
        expect(init?.method).toBe("POST");
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({ code: "482910" });
        return Response.json({ elevated: true, expiresAt: 1_700_000_900_000, loopback: false });
      }
      return new Response(null, { status: 404 });
    });

    await expect(client.getStepUpStatus!()).resolves.toEqual({
      elevated: false,
      expiresAt: null,
      loopback: false,
    });
    await expect(client.startStepUp!()).resolves.toEqual({
      challengeId: "ch-1",
      expiresAt: 1_700_000_300_000,
      code: "482910",
    });
    await expect(client.verifyStepUp!({ code: "482910" })).resolves.toEqual({
      elevated: true,
      expiresAt: 1_700_000_900_000,
      loopback: false,
    });
  });

  it("issues device invitations from a browser session using the Host cookie", async () => {
    const request: InviteRequest = { scope: "all_workspaces", capabilities: ["read"], relay: true };
    const invitation = {
      id: "invite-1",
      code: "a".repeat(43),
      hostId: "host-1",
      dataEpoch: "epoch-1",
      publicKey: "test-key",
      routes: [{ kind: "lan", origin: "http://192.168.1.42:4317" }],
      expiresAt: 1_700_000_900_000,
    };
    const client = createHostClient({
      baseUrl: "",
      fetch: async (url, init) => {
        expect(url).toBe("/api/host/invitations");
        expect(init).toMatchObject({ method: "POST", credentials: "same-origin", redirect: "error" });
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        expect(JSON.parse(String(init?.body))).toEqual(request);
        return Response.json(invitation);
      },
    });

    await expect(client.deviceAccess!.invite(request)).resolves.toEqual(invitation);
  });
});

describe("Wave 5 Voice, MCP Bundles, Usage, and Data Portability methods", () => {
  const sampleVoiceModel = {
    id: "sensevoice-small-int8" as const,
    engine: "sherpa_onnx" as const,
    modelKind: "sense_voice" as const,
    tier: "zh_en" as const,
    fileName: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
    dirName: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
    sizeMb: 158,
    languages: ["zh", "en", "yue", "ja", "ko"],
    officialUrl:
      "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
    cnMirrorUrl:
      "https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
    sha256: null,
    recommended: true,
    installed: true,
    active: true,
    downloading: false,
    progressPercent: 100,
    downloadedBytes: 165_675_008,
    totalBytes: 165_675_008,
    localPath: "/Users/test/.ramulus/models/stt/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
    error: null,
  };

  const sampleTtsModel = {
    id: "kokoro-int8-multi-lang-v1_1" as const,
    kind: "kokoro" as const,
    tier: "bilingual" as const,
    fileName: "kokoro-int8-multi-lang-v1_1.tar.bz2",
    dirName: "kokoro-int8-multi-lang-v1_1",
    sizeMb: 140,
    languages: ["zh", "en"],
    speakerCount: 103,
    defaultSpeakerId: 3,
    officialUrl:
      "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_1.tar.bz2",
    cnMirrorUrl:
      "https://gh-proxy.com/https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_1.tar.bz2",
    sha256: null,
    recommended: true,
    installed: true,
    active: true,
    downloading: false,
    progressPercent: 100,
    downloadedBytes: 146_800_640,
    totalBytes: 146_800_640,
    localPath: "/Users/test/.ramulus/models/stt/tts/kokoro-int8-multi-lang-v1_1",
    error: null,
  };

  const sampleSherpaRuntime = {
    installed: true,
    installing: false,
    managed: true,
    version: "2.0.3",
    asrPath: "/Users/test/.ramulus/models/stt/_runtime/sherpa-onnx/bin/sherpa-onnx-offline",
    ttsPath: "/Users/test/.ramulus/models/stt/_runtime/sherpa-onnx/bin/sherpa-onnx-offline-tts",
    progressPercent: 100,
    error: null,
  };

  const sampleVoiceConfig = {
    sttProvider: "auto" as const,
    activeModelId: "sensevoice-small-int8" as const,
    language: "auto",
    mirror: "official" as const,
    ttsEnabled: true,
    ttsProvider: "edge_neural" as const,
    ttsRate: 1.0,
    ttsEdgeVoice: "auto",
    ttsLocalModelId: "kokoro-int8-multi-lang-v1_1" as const,
    ttsLocalSpeakerId: 3,
    ttsVoice: null,
    cloudStt: {
      preset: "volcengine" as const,
      fallbackToLocal: true,
    },
  };

  const sampleVoiceStatus = {
    config: sampleVoiceConfig,
    models: [sampleVoiceModel],
    ttsModels: [sampleTtsModel],
    sherpaRuntime: sampleSherpaRuntime,
    whisperCliAvailable: false,
    whisperCliPath: null,
    sherpaAvailable: true,
    sherpaTtsAvailable: true,
    modelsDir: "/Users/test/.ramulus/models/stt",
  };

  it("negotiates streaming dictation and compact Relay speech using the operator client", async () => {
    const calls: RequestInit[] = [];
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op",
      getRouteKind: () => "relay",
      fetch: async (input, init) => {
        calls.push(init ?? {});
        if (String(input).endsWith("/preview")) return Response.json({ text: "preview" });
        return new Response("audio", { headers: { "content-type": "audio/mpeg" } });
      },
    });
    const session = crypto.randomUUID();
    expect(
      await client.previewVoiceDictation!(
        { session, index: 0, pcm: new Uint8Array([1, 2]), final: false },
        new AbortController().signal,
      ),
    ).toBe("preview");
    expect(JSON.parse(String(calls[0]?.body))).toEqual({ session, index: 0, pcm: "AQI=", final: false });
    expect(new Headers(calls[0]?.headers).get("authorization")).toBe("Ramulus-Host op");
    await client.synthesizeVoiceSpeech!({ text: "Hello", provider: "local_neural" }, undefined, {
      preferCompact: true,
    });
    expect(new Headers(calls[1]?.headers).get("accept")).toContain("audio/mpeg");
    await client.synthesizeVoiceSpeech!({ text: "Hello", provider: "local_neural" });
    expect(new Headers(calls[2]?.headers).get("accept")).not.toBe("audio/mpeg, audio/wav;q=0.8");
  });

  it("serializes a typed Cloud preview discard request with the operator headers", async () => {
    const session = crypto.randomUUID();
    const calls: Array<{ url: string; method: string; auth: string; accept: string; body: unknown }> = [];
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op",
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(input),
          method: init?.method ?? "GET",
          auth: headers.get("authorization") ?? "",
          accept: headers.get("accept") ?? "",
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return Response.json({ ok: true });
      },
    });

    await expect(client.discardVoicePreview!(session)).resolves.toEqual({ ok: true });
    expect(calls).toEqual([
      {
        url: "http://127.0.0.1:4317/api/voice/preview/discard",
        method: "POST",
        auth: "Ramulus-Host op",
        accept: VOICE_ACCEPT_HEADER,
        body: { session },
      },
    ]);
  });

  it("avoids lossy vocabulary writes to older Hosts and reuses advertised support", async () => {
    const terms = [{ term: "issue", aliases: ["衣袖"] }];
    const calls: string[] = [];
    let upgraded = false;
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op",
      fetch: async (_, init) => {
        expect(new Headers(init?.headers).get("accept")).toContain(VOICE_VOCABULARY_ACCEPT);
        calls.push(init?.method ?? "GET");
        if (init?.method === "PUT") return Response.json({ ...sampleVoiceConfig, terms });
        return Response.json(upgraded ? { ...sampleVoiceStatus, extendedVocabulary: true } : sampleVoiceStatus);
      },
    });
    await expect(client.updateVoiceConfig!({ terms })).rejects.toMatchObject({
      code: "voice_vocabulary_upgrade_required",
    });
    expect(calls).toEqual(["GET"]);
    upgraded = true;
    await client.getVoiceStatus!();
    await expect(client.updateVoiceConfig!({ terms })).resolves.toMatchObject({ terms });
    expect(calls).toEqual(["GET", "GET", "PUT"]);
  });

  it("calls VoiceRoutes with operator headers and parses voice schemas", async () => {
    const calls: Array<{ url: string; method: string; auth: string; body: unknown }> = [];
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op-secret",
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url, method, auth, body });

        if (url.endsWith("/api/voice/status")) {
          const accept = new Headers(init?.headers).get("accept");
          expect(accept).toBe(VOICE_ACCEPT_HEADER);
          expect(new TextEncoder().encode(accept ?? "").byteLength).toBeLessThanOrEqual(128);
          expect(accept).toContain(VOICE_CLOUD_STT_ACCEPT);
          expect(accept).toContain(VOICE_VOCABULARY_ACCEPT);
          expect(accept).toContain(VOICE_CATALOG_ACCEPT);
          expect(accept).toContain(VOICE_KOKORO_ACCEPT);
          return Response.json(sampleVoiceStatus);
        }
        if (url.endsWith("/api/voice/cloud/test")) {
          return Response.json({
            ok: true,
            latencyMs: 120,
            preset: "volcengine",
            model: "seed-asr-realtime-2.5-261225",
            message: "Connected (120 ms).",
          });
        }
        if (url.endsWith("/api/voice/prepare")) return Response.json({ ok: true });
        if (url.endsWith("/api/voice/config")) {
          return Response.json({ ...sampleVoiceConfig, mirror: "cn_mirror", ttsRate: 1.25 });
        }
        if (url.endsWith("/api/voice/runtime/install")) {
          return Response.json(sampleSherpaRuntime);
        }
        if (url.endsWith("/api/voice/models/sensevoice-small-int8/download")) {
          return Response.json({ model: sampleVoiceModel });
        }
        if (url.endsWith("/api/voice/models/sensevoice-small-int8") && method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        if (url.endsWith("/api/voice/tts-models/kokoro-int8-multi-lang-v1_1/download")) {
          return Response.json(sampleTtsModel);
        }
        if (url.endsWith("/api/voice/tts-models/kokoro-int8-multi-lang-v1_1") && method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        if (url.endsWith("/api/voice/transcribe")) {
          return Response.json({
            text: "Hello Ramulus",
            language: "en",
            durationMs: 420,
            engine: "sherpa_onnx",
            modelId: "sensevoice-small-int8",
          });
        }
        if (url.endsWith("/api/voice/synthesize")) {
          return new Response(new Uint8Array([0xff, 0xf3, 0x64, 0xc4]), {
            status: 200,
            headers: {
              "content-type": "audio/mpeg",
              "x-ramulus-tts-provider": "edge_neural",
              "x-ramulus-tts-voice": "zh-CN-XiaoxiaoNeural",
            },
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    await expect(client.getVoiceStatus!()).resolves.toEqual(sampleVoiceStatus);
    await expect(client.testCloudStt!({ preset: "volcengine" })).resolves.toEqual({
      ok: true,
      latencyMs: 120,
      preset: "volcengine",
      model: "seed-asr-realtime-2.5-261225",
      message: "Connected (120 ms).",
    });
    await expect(client.prepareVoiceDictation!()).resolves.toBe(true);
    await expect(client.updateVoiceConfig!({ mirror: "cn_mirror", ttsRate: 1.25 })).resolves.toEqual({
      ...sampleVoiceConfig,
      mirror: "cn_mirror",
      ttsRate: 1.25,
    });
    await expect(client.installVoiceRuntime!("cn_mirror")).resolves.toEqual(sampleSherpaRuntime);
    await expect(client.downloadVoiceModel!("sensevoice-small-int8", "cn_mirror")).resolves.toEqual(sampleVoiceModel);
    await expect(client.deleteVoiceModel!("sensevoice-small-int8")).resolves.toEqual({ ok: true });
    await expect(client.downloadTtsModel!("kokoro-int8-multi-lang-v1_1", "cn_mirror")).resolves.toEqual(sampleTtsModel);
    await expect(client.deleteTtsModel!("kokoro-int8-multi-lang-v1_1")).resolves.toEqual({ ok: true });
    await expect(
      client.transcribeVoiceAudio!({
        audioBase64: "UklGRg==",
        mime: "audio/wav",
        fileName: "clip.wav",
        language: "en",
      }),
    ).resolves.toEqual({
      text: "Hello Ramulus",
      language: "en",
      durationMs: 420,
      engine: "sherpa_onnx",
      modelId: "sensevoice-small-int8",
    });
    const synth = await client.synthesizeVoiceSpeech!({ text: "你好 Ramulus", provider: "edge_neural" });
    expect(synth.mime).toBe("audio/mpeg");
    expect(synth.provider).toBe("edge_neural");
    expect(synth.voice).toBe("zh-CN-XiaoxiaoNeural");
    expect(synth.blob.size).toBe(4);

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET http://127.0.0.1:4317/api/voice/status",
      "POST http://127.0.0.1:4317/api/voice/cloud/test",
      "POST http://127.0.0.1:4317/api/voice/prepare",
      "PUT http://127.0.0.1:4317/api/voice/config",
      "POST http://127.0.0.1:4317/api/voice/runtime/install",
      "POST http://127.0.0.1:4317/api/voice/models/sensevoice-small-int8/download",
      "DELETE http://127.0.0.1:4317/api/voice/models/sensevoice-small-int8",
      "POST http://127.0.0.1:4317/api/voice/tts-models/kokoro-int8-multi-lang-v1_1/download",
      "DELETE http://127.0.0.1:4317/api/voice/tts-models/kokoro-int8-multi-lang-v1_1",
      "POST http://127.0.0.1:4317/api/voice/transcribe",
      "POST http://127.0.0.1:4317/api/voice/synthesize",
    ]);
  });

  it("uploads binary multipart audioBlob in transcribeVoiceAudio and forwards background download flag", async () => {
    let sawFormData = false;
    let sawLanguage: string | null = null;
    let sawFileName: string | null = null;
    let sawBackgroundPayload: Record<string, unknown> | null = null;

    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "tok",
      fetch: async (url, init) => {
        const href = String(url);
        if (href.endsWith("/api/voice/transcribe")) {
          if (init?.body instanceof FormData) {
            sawFormData = true;
            const file = init.body.get("file");
            sawFileName = file instanceof File ? file.name : null;
            sawLanguage = typeof init.body.get("language") === "string" ? String(init.body.get("language")) : null;
          }
          return new Response(
            JSON.stringify({
              text: "Multipart hello",
              language: "zh",
              durationMs: 95,
              engine: "sherpa_onnx",
              modelId: "sensevoice-small-int8",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (href.endsWith("/api/voice/models/sensevoice-small-int8/download")) {
          sawBackgroundPayload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return new Response(
            JSON.stringify({
              id: "sensevoice-small-int8",
              engine: "sherpa_onnx",
              modelKind: "sense_voice",
              tier: "zh_en",
              fileName: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09.tar.bz2",
              dirName: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
              sizeMb: 158,
              languages: ["zh", "en"],
              officialUrl: "https://example.com/sensevoice.tar.bz2",
              cnMirrorUrl: "https://example.com/cn/sensevoice.tar.bz2",
              sha256: null,
              recommended: true,
              installed: false,
              active: false,
              downloading: true,
              progressPercent: 5,
              downloadedBytes: 1024,
              totalBytes: 158 * 1024 * 1024,
              localPath: null,
              error: null,
            }),
            { status: 202, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(null, { status: 404 });
      },
    });

    const result = await client.transcribeVoiceAudio!({
      audioBlob: new Blob([new Uint8Array(64)], { type: "audio/wav" }),
      mime: "audio/wav",
      fileName: "remote-clip.wav",
      language: "zh",
    });
    expect(sawFormData).toBe(true);
    expect(sawFileName).toBe("remote-clip.wav");
    expect(sawLanguage).toBe("zh");
    expect(result.text).toBe("Multipart hello");

    const dl = await client.downloadVoiceModel!("sensevoice-small-int8", "cn_mirror", undefined, {
      background: true,
    });
    expect(sawBackgroundPayload).toEqual({ mirror: "cn_mirror", background: true });
    expect(dl.downloading).toBe(true);
  });

  it("calls UsageRoutes and DataPortabilityRoutes with operator auth and strict schema validation", async () => {
    const calls: Array<{ url: string; method: string; auth: string }> = [];
    const sampleUsage = {
      range: "30d" as const,
      source: "all" as const,
      generatedAt: 1_700_000_000_000,
      totals: {
        turns: 42,
        sessions: 6,
        inputTokens: 120_000,
        outputTokens: 35_000,
        cacheReadTokens: 80_000,
        cacheWriteTokens: 12_000,
        reasoningTokens: 0,
        reportedCostUsd: 2.0,
        estimatedCostUsd: 4.82,
        estimatedCacheSavingsUsd: 1.15,
        costSource: "mixed" as const,
      },
      currentMonthCostUsd: 12.4,
      currentMonthTokens: 155_000,
      currentMonthProjectedUsd: 24.8,
      activeDays: 1,
      avgDailyCostUsd: 4.82,
      avgDailyTokens: 155_000,
      cacheHitRate: 0.6667,
      budget: { monthlyLimitUsd: 50, warnAtPercent: 80 },
      budgetAlert: "none" as const,
      sources: [],
      quotas: [],
      byDay: [
        {
          day: "2026-12-02",
          turns: 10,
          sessions: 2,
          inputTokens: 30_000,
          outputTokens: 8_000,
          cacheReadTokens: 20_000,
          cacheWriteTokens: 3_000,
          reasoningTokens: 0,
          reportedCostUsd: 0.5,
          estimatedCostUsd: 1.2,
          estimatedCacheSavingsUsd: 0.3,
          costSource: "mixed" as const,
        },
      ],
      byExecutor: [
        {
          key: "codex",
          label: "Codex",
          sublabel: null,
          executor: "codex",
          origin: "mixed" as const,
          turns: 42,
          sessions: 6,
          inputTokens: 120_000,
          outputTokens: 35_000,
          cacheReadTokens: 80_000,
          cacheWriteTokens: 12_000,
          reasoningTokens: 0,
          reportedCostUsd: 2.0,
          estimatedCostUsd: 4.82,
          estimatedCacheSavingsUsd: 1.15,
          costSource: "mixed" as const,
        },
      ],
      byModel: [],
      byProject: [],
      byWorkspace: [],
      topSessions: [],
    };
    const sampleImport = {
      source: "chatgpt" as const,
      importedCount: 3,
      skippedCount: 1,
      agentIds: ["a-1", "a-2", "a-3"],
      warnings: ["Skipped 1 empty thread"],
    };
    const sampleMeta = {
      formatVersion: 2 as const,
      createdAt: 1_700_000_000_000,
      hostId: "h-1",
      hostName: "Mac Studio",
      encrypted: true as const,
      counts: { agents: 10, preferences: 1 },
    };
    const sampleExport = {
      fileName: "ramulus-backup-2026-12-03.ramulus-backup",
      meta: sampleMeta,
      archiveBase64: "ZW5jcnlwdGVk",
      bytes: 9,
    };
    const sampleRestore = {
      restoredAt: 1_700_000_050_000,
      meta: sampleMeta,
      restored: { preferencesRestored: true, budgetRestored: true },
    };
    const sampleSchedule = {
      target: "local_dir" as const,
      interval: "daily" as const,
      localDir: "/Volumes/Backups/ramulus",
      webdavUrl: null,
      webdavUsername: null,
      webdavPasswordConfigured: false,
      passphraseConfigured: true,
      keepLast: 7,
      lastRunAt: 1_700_000_080_000,
      lastStatus: "ok" as const,
      lastError: null,
    };
    const sampleScheduleRun = {
      ok: true,
      ranAt: 1_700_000_090_000,
      target: "local_dir" as const,
      destination: "/Volumes/Backups/ramulus/ramulus-backup-2026-12-03.ramulus-backup",
      bytes: 4096,
      prunedCount: 1,
      error: null,
    };

    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op-secret",
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        calls.push({ url, method, auth });

        if (url.endsWith("/api/usage/summary?range=30d")) return Response.json(sampleUsage);
        if (url.endsWith("/api/usage/summary?range=7d&includeQuotas=0")) return Response.json(sampleUsage);
        if (url.endsWith("/api/usage/budget") && method === "PUT") {
          return Response.json({ monthlyLimitUsd: 75, warnAtPercent: 85 });
        }
        if (url.endsWith("/api/data/import")) return Response.json(sampleImport);
        if (url.endsWith("/api/data/backup/export")) return Response.json(sampleExport);
        if (url.endsWith("/api/data/backup/restore")) return Response.json(sampleRestore);
        if (url.endsWith("/api/data/backup/schedule") && method === "GET") return Response.json(sampleSchedule);
        if (url.endsWith("/api/data/backup/schedule") && method === "PUT") return Response.json(sampleSchedule);
        if (url.endsWith("/api/data/backup/schedule/run") && method === "POST") {
          return Response.json(sampleScheduleRun);
        }
        return new Response(null, { status: 404 });
      },
    });

    await expect(client.getUsageSummary!("30d")).resolves.toEqual(sampleUsage);
    await expect(client.getUsageSummary!({ range: "7d", includeQuotas: false })).resolves.toEqual(sampleUsage);
    await expect(client.updateUsageBudget!({ monthlyLimitUsd: 75, warnAtPercent: 85 })).resolves.toEqual({
      monthlyLimitUsd: 75,
      warnAtPercent: 85,
    });
    await expect(client.importChats!({ source: "chatgpt", jsonText: "[]" })).resolves.toEqual(sampleImport);
    await expect(client.exportBackup!({ passphrase: "long-secret-passphrase" })).resolves.toEqual(sampleExport);
    await expect(
      client.restoreBackup!({ passphrase: "long-secret-passphrase", archiveBase64: "ZW5jcnlwdGVk" }),
    ).resolves.toEqual(sampleRestore);
    await expect(client.getBackupSchedule!()).resolves.toEqual(sampleSchedule);
    await expect(
      client.updateBackupSchedule!({
        target: "local_dir",
        interval: "daily",
        localDir: "/Volumes/Backups/ramulus",
        passphrase: "long-secret-passphrase",
        keepLast: 7,
      }),
    ).resolves.toEqual(sampleSchedule);
    await expect(client.runBackupSchedule!()).resolves.toEqual(sampleScheduleRun);

    expect(calls.every((c) => c.auth === "Ramulus-Host op-secret")).toBe(true);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET http://127.0.0.1:4317/api/usage/summary?range=30d",
      "GET http://127.0.0.1:4317/api/usage/summary?range=7d&includeQuotas=0",
      "PUT http://127.0.0.1:4317/api/usage/budget",
      "POST http://127.0.0.1:4317/api/data/import",
      "POST http://127.0.0.1:4317/api/data/backup/export",
      "POST http://127.0.0.1:4317/api/data/backup/restore",
      "GET http://127.0.0.1:4317/api/data/backup/schedule",
      "PUT http://127.0.0.1:4317/api/data/backup/schedule",
      "POST http://127.0.0.1:4317/api/data/backup/schedule/run",
    ]);

    const malformed = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async () => Response.json({ invalid: true }),
    });
    await expect(malformed.getVoiceStatus!()).rejects.toThrow();
    await expect(malformed.getUsageSummary!()).rejects.toThrow();
    await expect(malformed.runBackupSchedule!()).rejects.toThrow();
  });

  it("hot-swaps baseUrl dynamically and invalidates cached token and ETag entries", async () => {
    const requestedUrls: string[] = [];
    let tokenCalls = 0;
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      getToken: async () => {
        tokenCalls += 1;
        return `tok-${tokenCalls}`;
      },
      fetch: async (input) => {
        requestedUrls.push(String(input));
        return Response.json([]);
      },
    });

    expect(client.baseUrl).toBe("http://127.0.0.1:4317");
    await client.listFiles("w1", "");
    expect(requestedUrls[0]).toBe("http://127.0.0.1:4317/api/workspaces/w1/files?path=");
    expect(tokenCalls).toBe(1);

    // Calling setBaseUrl with a new port updates client.baseUrl and clears cachedToken.
    client.setBaseUrl?.("http://127.0.0.1:4318/");
    expect(client.baseUrl).toBe("http://127.0.0.1:4318");
    await client.listFiles("w1", "");
    expect(requestedUrls[1]).toBe("http://127.0.0.1:4318/api/workspaces/w1/files?path=");
    expect(tokenCalls).toBe(2);
  });

  it("calls previewSuite with encoded suite name, optional query params, and validates SuitePreview", async () => {
    const requests: Array<{ url: string; method: string; signalAborted: boolean }> = [];
    const samplePreview = {
      suite: "coding",
      category: "delivery" as const,
      mode: "worktree-fanout" as const,
      entryProfile: "coordinator",
      workspaceId: "w-1",
      parentExecutor: "claude",
      readyExecutorCount: 2,
      roles: [
        {
          role: "coordinator",
          description: "Lead coordinator",
          access: "workspace" as const,
          archetype: "planner" as const,
          isEntry: true,
          resolvedExecutor: "claude",
          resolvedModel: null,
          resolvedEffort: null,
          routingSource: "inherited" as const,
          routingReason: "Inherited from parent (claude)",
          heterogeneousWith: null,
          degradedReason: null,
          ready: true,
          requiredHostTags: [],
        },
        {
          role: "reviewer",
          description: "Independent reviewer",
          access: "read-only" as const,
          archetype: "critic" as const,
          isEntry: false,
          resolvedExecutor: "codex",
          resolvedModel: null,
          resolvedEffort: null,
          routingSource: "heterogeneous-review" as const,
          routingReason: "Heterogeneous review avoiding worker (claude)",
          heterogeneousWith: "worker",
          degradedReason: null,
          ready: true,
          requiredHostTags: [],
        },
      ],
    };

    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op-secret",
      fetch: async (input, init) => {
        requests.push({
          url: String(input),
          method: init?.method ?? "GET",
          signalAborted: init?.signal?.aborted ?? false,
        });
        return Response.json(samplePreview);
      },
    });

    const ac = new AbortController();
    const plain = await client.previewSuite!("my suite", undefined, ac.signal);
    expect(plain).toEqual(samplePreview);
    expect(requests[0]).toEqual({
      url: "http://127.0.0.1:4317/api/suites/my%20suite/preview",
      method: "GET",
      signalAborted: false,
    });

    const filtered = await client.previewSuite!("coding", {
      workspaceId: "w-1",
      parentExecutor: "claude",
    });
    expect(filtered.roles).toHaveLength(2);
    const parsedUrl = new URL(requests[1]!.url);
    expect(parsedUrl.pathname).toBe("/api/suites/coding/preview");
    expect(parsedUrl.searchParams.get("workspaceId")).toBe("w-1");
    expect(parsedUrl.searchParams.get("parentExecutor")).toBe("claude");

    const malformed = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async () => Response.json({ invalid: true }),
    });
    await expect(malformed.previewSuite!("coding")).rejects.toThrow();
  });

  it("posts recommendCapabilityRouting with overwriteExisting flag and validates response", async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];
    const sampleRecommend = {
      readyExecutors: ["claude", "codex"],
      recommended: {
        enabled: true,
        preferHeterogeneousReview: true,
        slots: {
          builder: { executor: "codex", model: null, effort: null, fallback: "inherit" as const },
          critic: { executor: "claude", model: null, effort: null, fallback: "inherit" as const },
        },
        suiteOverrides: {},
      },
      rationale: {
        builder: "Codex ready for implementation",
        critic: "Claude paired for heterogeneous review",
      },
    };

    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: "op-secret",
      fetch: async (input, init) => {
        calls.push({
          url: String(input),
          method: init?.method ?? "GET",
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return Response.json(sampleRecommend);
      },
    });

    const defaultRec = await client.recommendCapabilityRouting!();
    expect(defaultRec).toEqual(sampleRecommend);
    const overwriteRec = await client.recommendCapabilityRouting!({ overwriteExisting: true });
    expect(overwriteRec.readyExecutors).toEqual(["claude", "codex"]);

    expect(calls).toEqual([
      {
        url: "http://127.0.0.1:4317/api/library/routing/recommend",
        method: "POST",
        body: { overwriteExisting: false },
      },
      {
        url: "http://127.0.0.1:4317/api/library/routing/recommend",
        method: "POST",
        body: { overwriteExisting: true },
      },
    ]);

    const malformed = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async () => Response.json({ readyExecutors: "bad" }),
    });
    await expect(malformed.recommendCapabilityRouting!()).rejects.toThrow();
  });
});

describe("media streaming tickets, range previews, and image thumbnails", () => {
  it("resolves direct media stream tickets, skips Relay/non-HTTP transports, and falls back on 404/405", async () => {
    const calls: { url: string; method: string; contentType: string | null; body: string | null }[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        contentType: headers.get("content-type"),
        body: init?.body ? String(init.body) : null,
      });
      const pathname = new URL(String(input)).pathname;
      if (pathname === "/api/workspaces/w1/file-preview/ticket") {
        return Response.json({
          ticket: "tkt-file-12345",
          path: "/media-stream/tkt-file-12345",
          size: 1024 * 1024,
          mime: "video/mp4",
          etag: 'W/"preview-1"',
          expiresAt: 1_900_000_000_000,
        });
      }
      if (pathname === "/api/attachments/att1/stream-ticket") {
        return Response.json({
          ticket: "tkt-att-67890",
          path: "/media-stream/tkt-att-67890",
          size: 4096,
          mime: "audio/mpeg",
          etag: '"sha-full"',
          expiresAt: 1_900_000_000_000,
        });
      }
      return new Response("not found", { status: 404 });
    };

    const direct = createHostClient({ baseUrl: "http://127.0.0.1:4317", fetch: mockFetch });
    const fileTicket = await direct.createFileStreamTicket!("w1", "videos/demo.mp4");
    expect(fileTicket).toEqual({
      url: "http://127.0.0.1:4317/media-stream/tkt-file-12345",
      size: 1024 * 1024,
      mime: "video/mp4",
      etag: 'W/"preview-1"',
      expiresAt: 1_900_000_000_000,
    });

    const attTicket = await direct.createAttachmentStreamTicket!("att1");
    expect(attTicket).toEqual({
      url: "http://127.0.0.1:4317/media-stream/tkt-att-67890",
      size: 4096,
      mime: "audio/mpeg",
      etag: '"sha-full"',
      expiresAt: 1_900_000_000_000,
    });
    expect(calls).toEqual([
      {
        url: "http://127.0.0.1:4317/api/workspaces/w1/file-preview/ticket",
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ path: "videos/demo.mp4" }),
      },
      {
        url: "http://127.0.0.1:4317/api/attachments/att1/stream-ticket",
        method: "POST",
        contentType: "application/json",
        body: "{}",
      },
    ]);

    const auxiliary = await direct.createFileStreamTicket!("w1", "videos/demo.mp4", { studioTrack: true });
    expect(auxiliary?.url).toBe("http://127.0.0.1:4317/media-stream/tkt-file-12345?studioTrack=1");
    expect(calls.at(-1)).toEqual(calls[0]);

    // Relay route or non-HTTP baseUrl returns null immediately without calling fetch.
    const relayFetch = vi.fn<typeof fetch>();
    const relayByRoute = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      getRouteKind: () => "relay",
      fetch: relayFetch,
    });
    expect(await relayByRoute.createFileStreamTicket!("w1", "demo.mp4")).toBeNull();
    expect(await relayByRoute.createAttachmentStreamTicket!("att1")).toBeNull();

    const relayByUrl = createHostClient({ baseUrl: "relay://remote-host", fetch: relayFetch });
    expect(await relayByUrl.createFileStreamTicket!("w1", "demo.mp4")).toBeNull();
    expect(await relayByUrl.createAttachmentStreamTicket!("att1")).toBeNull();

    // Virtual host origin (remote transport before routeKind settles) must never mint invalid ticket URLs.
    const virtualRemote = createHostClient({
      baseUrl: "https://ramulus-host.invalid",
      getRouteKind: () => null,
      fetch: relayFetch,
    });
    expect(await virtualRemote.createFileStreamTicket!("w1", "demo.mp4")).toBeNull();
    expect(await virtualRemote.createAttachmentStreamTicket!("att1")).toBeNull();
    expect(relayFetch).not.toHaveBeenCalled();

    // Older Host returning 404 or 405 resolves to null cleanly.
    const legacy404 = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async () =>
        Response.json({ error: { code: "not_found", message: "Endpoint not found" } }, { status: 404 }),
    });
    expect(await legacy404.createFileStreamTicket!("w1", "demo.mp4")).toBeNull();
    expect(await legacy404.createAttachmentStreamTicket!("att1")).toBeNull();

    const legacy405 = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async () => new Response(null, { status: 405 }),
    });
    expect(await legacy405.createFileStreamTicket!("w1", "demo.mp4")).toBeNull();
    expect(await legacy405.createAttachmentStreamTicket!("att1")).toBeNull();
  });

  it("reads byte ranges via readFilePreviewRange (206 and 200 fallback) and image thumbnails via readFileThumbnail", async () => {
    const requestedHeaders: Record<string, string | null>[] = [];
    const requestedUrls: string[] = [];
    const fullPayload = new TextEncoder().encode("0123456789ABCDEF");

    const rangeClient = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async (input, init) => {
        const url = new URL(String(input));
        requestedUrls.push(`${url.pathname}${url.search}`);
        const headers = new Headers(init?.headers);
        requestedHeaders.push({ range: headers.get("range") });
        if (url.searchParams.get("variant") === "thumb") {
          return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "x-ramulus-mime": "image/jpeg",
              "x-ramulus-variant": "thumb",
              "content-length": "4",
              etag: 'W/"thumb-1"',
            },
          });
        }
        return new Response(fullPayload.slice(4, 10), {
          status: 206,
          headers: {
            "content-type": "application/octet-stream",
            "content-range": "bytes 4-9/16",
            "content-length": "6",
            etag: 'W/"preview-pdf"',
          },
        });
      },
    });

    const chunk = await rangeClient.readFilePreviewRange!("w1", "docs/manual.pdf", { start: 4, end: 9 });
    expect(new TextDecoder().decode(chunk.bytes)).toBe("456789");
    expect(chunk.totalSize).toBe(16);
    expect(chunk.etag).toBe('W/"preview-pdf"');
    expect(requestedHeaders[0]?.range).toBe("bytes=4-9");

    const thumb = await rangeClient.readFileThumbnail!("w1", "images/photo.png", { maxEdge: 480 });
    expect(thumb.type).toBe("image/jpeg");
    expect(new Uint8Array(await thumb.arrayBuffer())).toEqual(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    expect(requestedUrls[1]).toBe("/api/workspaces/w1/file-preview?path=images%2Fphoto.png&variant=thumb&maxEdge=480");

    // 200 fallback slices requested range cleanly and preserves totalSize.
    const fallbackClient = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async () =>
        new Response(fullPayload, {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(fullPayload.byteLength),
            etag: 'W/"full-fallback"',
          },
        }),
    });
    const fallbackChunk = await fallbackClient.readFilePreviewRange!("w1", "docs/manual.pdf", { start: 2, end: 5 });
    expect(new TextDecoder().decode(fallbackChunk.bytes)).toBe("2345");
    expect(fallbackChunk.totalSize).toBe(16);
    expect(fallbackChunk.etag).toBe('W/"full-fallback"');

    // Thumbnail falls back to binaryFilePreview MIME when x-ramulus-mime header is absent.
    const fallbackThumb = await fallbackClient.readFileThumbnail!("w1", "images/photo.png");
    expect(fallbackThumb.type).toBe("image/png");
  });

  it("supports HEAD media probes, attachment Range 206 reads, and thumbnail ETag 304 + content-length validation", async () => {
    const seen: Array<{ method: string; url: string; ifNoneMatch: string | null; range: string | null }> = [];
    const pdfBytes = new TextEncoder().encode("%PDF-1.7\nBODYDATA");
    const thumbBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
    let truncatedThumb = false;

    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();
        const headers = new Headers(init?.headers);
        seen.push({
          method,
          url: `${url.pathname}${url.search}`,
          ifNoneMatch: headers.get("if-none-match"),
          range: headers.get("range"),
        });

        if (method === "HEAD" && url.pathname === "/api/workspaces/w1/file-preview") {
          return new Response(null, {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "x-ramulus-mime": "application/pdf",
              "content-length": String(pdfBytes.byteLength),
              "accept-ranges": "bytes",
              etag: 'W/"pdf-1"',
            },
          });
        }
        if (method === "HEAD" && url.pathname === "/api/attachments/att-pdf") {
          return new Response(null, {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(pdfBytes.byteLength),
              "accept-ranges": "bytes",
              etag: '"att-pdf-full"',
            },
          });
        }
        if (url.pathname === "/api/attachments/att-pdf" && headers.get("range") === "bytes=0-7") {
          return new Response(pdfBytes.slice(0, 8), {
            status: 206,
            headers: {
              "content-type": "application/octet-stream",
              "content-range": `bytes 0-7/${pdfBytes.byteLength}`,
              "content-length": "8",
              etag: '"att-pdf-full"',
            },
          });
        }
        if (url.searchParams.get("variant") === "thumb") {
          if (headers.get("if-none-match") === 'W/"thumb-etag-1"') {
            return new Response(null, { status: 304, headers: { etag: 'W/"thumb-etag-1"' } });
          }
          return new Response(truncatedThumb ? thumbBytes.slice(0, 2) : thumbBytes, {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "x-ramulus-mime": "image/png",
              "content-length": String(thumbBytes.byteLength),
              etag: 'W/"thumb-etag-1"',
            },
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    const probedFile = await client.probeFilePreview!("w1", "docs/manual.pdf");
    expect(probedFile).toEqual({
      size: pdfBytes.byteLength,
      mime: "application/pdf",
      etag: 'W/"pdf-1"',
      acceptRanges: true,
    });

    const probedAtt = await client.probeAttachment!("att-pdf");
    expect(probedAtt).toEqual({
      size: pdfBytes.byteLength,
      mime: "application/octet-stream",
      etag: '"att-pdf-full"',
      acceptRanges: true,
    });

    const attRange = await client.readAttachmentRange!("att-pdf", { start: 0, end: 7 });
    expect(new TextDecoder().decode(attRange.bytes)).toBe("%PDF-1.7");
    expect(attRange.totalSize).toBe(pdfBytes.byteLength);

    // Thumbnail ETag 304 returns the exact previous Blob reference.
    const firstThumb = await client.readFileThumbnail!("w1", "shot.png", { maxEdge: 640, allowLarge: true });
    expect(seen.at(-1)?.url).toBe(
      "/api/workspaces/w1/file-preview?path=shot.png&variant=thumb&maxEdge=640&allowLarge=1",
    );
    const reusedThumb = await client.readFileThumbnail!("w1", "shot.png", {
      maxEdge: 640,
      allowLarge: true,
      previous: firstThumb,
    });
    expect(reusedThumb).toBe(firstThumb);
    expect(seen.at(-1)?.ifNoneMatch).toBe('W/"thumb-etag-1"');

    // Truncated thumbnail response (size !== content-length) fails cleanly instead of returning corrupt image bytes.
    truncatedThumb = true;
    await expect(client.readFileThumbnail!("w1", "shot.png", { maxEdge: 320 })).rejects.toMatchObject({
      code: "invalid_preview",
    });
  });

  it("extends timeout budgets and sets x-ramulus-long-op for clone commands and library Git routes, and decodes git_clone SSE", async () => {
    const abortTimeouts: number[] = [];
    const cmdTimeouts: number[] = [];
    const seenHeaders: Array<{ url: string; longOp: string | null; body?: string }> = [];
    const abortTimeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      abortTimeouts.push(ms);
      return new AbortController().signal;
    });
    const origSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number) => {
      if (typeof ms === "number" && ms >= 10_000) cmdTimeouts.push(ms);
      return origSetTimeout(fn, ms);
    }) as typeof setTimeout);
    try {
      const client = createHostClient({
        baseUrl: "http://host",
        requestTimeoutMs: 30_000,
        fetch: async (input, init) => {
          const url = String(input);
          const headers = new Headers(init?.headers);
          seenHeaders.push({
            url,
            longOp: headers.get("x-ramulus-long-op"),
            ...(typeof init?.body === "string" ? { body: init.body } : {}),
          });
          if (url.endsWith("/api/commands")) {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as { commandId?: string };
            return Response.json({ ...receipt, commandId: parsed.commandId ?? receipt.commandId });
          }
          if (url.includes("/api/library/skills/probe")) {
            return Response.json({
              sourceKind: "github",
              label: "acme/skills",
              repo: "acme/skills",
              ref: "main",
              commit: null,
              candidates: [],
            });
          }
          if (url.includes("/api/git/clone/status")) {
            return Response.json({ operations: [] });
          }
          if (url.includes("/api/git/clone/cancel")) {
            return Response.json({ cancelled: true });
          }
          if (url.includes("/api/events")) {
            const payload = JSON.stringify({
              type: "git.clone.progress",
              operationId: "op-clone-1",
              commandId: "cmd-clone-1",
              scope: "workspace",
              label: "acme/web",
              targetPath: "/tmp/web",
              phase: "receiving",
              percent: 58,
              stagePercent: 50,
              current: 500,
              total: 1000,
              transferred: "12.40 MiB",
              speed: "4.20 MiB/s",
              detail: "Receiving objects",
              startedAt: 1000,
              updatedAt: 2000,
            });
            return new Response(`event: git_clone\ndata: ${payload}\n\n`, {
              headers: { "content-type": "text/event-stream" },
            });
          }
          return new Response(null, { status: 404 });
        },
      });

      // Normal command uses default 30s timeout and no x-ramulus-long-op header.
      await client.command("workspace.add", { projectId: null, path: "/tmp/a", name: "a" });
      expect(cmdTimeouts.at(-1)).toBe(30_000);
      expect(seenHeaders.at(-1)?.longOp).toBeNull();

      // workspace.create in clone mode uses 15-minute budget + x-ramulus-long-op: 1.
      await client.command("workspace.create", {
        projectId: null,
        path: "/tmp/web",
        name: "web",
        mode: { kind: "clone", url: "https://github.com/acme/web.git" },
      });
      expect(cmdTimeouts.at(-1)).toBe(15 * 60_000);
      expect(seenHeaders.at(-1)?.longOp).toBe("1");

      // agent.delegate and assignment.apply use 180s budget + x-ramulus-long-op: 1; agent.fork uses 60s (or 180s when worktree-backed).
      await client.command("agent.delegate", {
        targetWorkspaceId: "w1",
        title: "Subtask",
        model: null,
        effort: null,
        permissionMode: "auto",
        dependsOn: [],
        gate: "auto",
        context: {
          objective: "Do work",
          background: "",
          decisions: [],
          constraints: [],
          acceptanceCriteria: [],
          refs: [],
        },
        mentions: [],
      });
      expect(cmdTimeouts.at(-1)).toBe(180_000);
      expect(seenHeaders.at(-1)?.longOp).toBe("1");

      await client.command("assignment.apply", {
        nodes: [
          {
            key: "n1",
            title: "Node 1",
            targetWorkspaceId: "w1",
            model: null,
            effort: null,
            permissionMode: "auto",
            dependsOnKeys: [],
            gate: "auto",
            context: {
              objective: "Do node",
              background: "",
              decisions: [],
              constraints: [],
              acceptanceCriteria: [],
              refs: [],
            },
            mentions: [],
          },
        ],
      });
      expect(cmdTimeouts.at(-1)).toBe(180_000);
      expect(seenHeaders.at(-1)?.longOp).toBe("1");

      await client.command("agent.fork", { agentId: "a1" });
      expect(cmdTimeouts.at(-1)).toBe(60_000);
      expect(seenHeaders.at(-1)?.longOp).toBe("1");

      await client.command("agent.fork", { agentId: "a1", targetWorkspaceId: "w2" });
      expect(cmdTimeouts.at(-1)).toBe(180_000);
      expect(seenHeaders.at(-1)?.longOp).toBe("1");

      // Library Git probe uses 5-minute budget + x-ramulus-long-op: 1 + operationId in body.
      await client.librarySkillsProbe?.("acme/skills", { operationId: "op-skill-1" });
      expect(abortTimeouts.at(-1)).toBe(5 * 60_000);
      expect(seenHeaders.at(-1)?.longOp).toBe("1");
      expect(JSON.parse(seenHeaders.at(-1)?.body ?? "{}")).toMatchObject({
        source: "acme/skills",
        operationId: "op-skill-1",
      });

      // Status and cancel endpoints round-trip cleanly.
      expect(await client.gitCloneStatus?.()).toEqual({ operations: [] });
      expect(await client.cancelGitClone?.({ operationId: "op-clone-1" })).toEqual({ cancelled: true });

      // SSE event: git_clone decodes into GitCloneProgressEvent.
      const events = [];
      for await (const ev of client.observe(0, new AbortController().signal)) {
        events.push(ev);
      }
      expect(events).toEqual([
        expect.objectContaining({
          type: "git.clone.progress",
          operationId: "op-clone-1",
          commandId: "cmd-clone-1",
          phase: "receiving",
          percent: 58,
          transferred: "12.40 MiB",
          speed: "4.20 MiB/s",
        }),
      ]);
    } finally {
      abortTimeoutSpy.mockRestore();
      setTimeoutSpy.mockRestore();
    }
  });
});

describe("native preview", () => {
  const type = "application/x-ramulus-device-preview-v1";
  const jpg = [0, 0, 0, 8, 255, 216, 1, 2, 3, 4, 255, 217];
  const png = [0, 0, 0, 8, 137, 80, 78, 71, 13, 10, 26, 10];
  const stream = (...parts: number[][]) =>
    new Response(
      new ReadableStream({
        start(c) {
          for (const part of parts) c.enqueue(Uint8Array.from(part));
          c.close();
        },
      }),
      { headers: { "content-type": type } },
    );

  it("reassembles packet boundaries, reuses confirmed frames and renews only the read", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        stream(jpg.slice(0, 2), jpg.slice(2, 6), [...jpg.slice(6), 0, 0, 0, 0, 255, 255, 255, 255]),
      )
      .mockResolvedValueOnce(stream(png));
    const device = clientFor(fetch).nativeDevices!;
    const reader = device.preview!("android:5:demo", new AbortController().signal)[Symbol.asyncIterator]();
    const first = await reader.next();
    expect(first.value.type).toBe("image/jpeg");
    expect((await reader.next()).value).toBe(first.value);
    expect((await reader.next()).value.type).toBe("image/png");
    await expect(reader.next()).rejects.toThrow("Interrupted");
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of fetch.mock.calls) {
      expect(JSON.parse(String(init?.body))).toEqual({ id: "android:5:demo", kind: "preview" });
      expect(new Headers(init?.headers).get("accept")).toBe(type);
    }
  });

  it.each([
    [0, 0, 0, 0],
    [1, 255, 255, 255],
    [0, 0, 0, 10, 255, 216],
    [0, 0, 0, 2, 33, 44],
  ])("rejects malformed frames without reconnecting (%s)", async (...data) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(stream(data));
    const viewer = clientFor(fetch).nativeDevices!.preview!("android:5:demo", new AbortController().signal);
    await expect(viewer[Symbol.asyncIterator]().next()).rejects.toThrow();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("stops previews when data saver engages and does not probe while constrained", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(stream([...jpg, ...jpg]));
    let save = false;
    const devices = createHostClient({
      baseUrl: "http://host",
      fetch,
      getLowBandwidthMode: () => (save ? "on" : "auto"),
    }).nativeDevices!;
    const open = () => devices.preview!("android:5:demo", new AbortController().signal)[Symbol.asyncIterator]();
    const reader = open();
    expect((await reader.next()).done).toBe(false);
    save = true;
    expect((await reader.next()).done).toBe(true);
    expect((await open().next()).done).toBe(true);
    const video = devices.video!("android:5:emulator-5554", "Phone", new AbortController().signal);
    expect((await video[Symbol.asyncIterator]().next()).done).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("cancels a stalled frame read on pause", async () => {
    const cancel = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(Uint8Array.from(jpg));
          },
          cancel,
        }),
        { headers: { "content-type": type } },
      ),
    );
    const abort = new AbortController();
    const reader = clientFor(fetch).nativeDevices!.preview!("android:5:demo", abort.signal)[Symbol.asyncIterator]();
    await reader.next();
    const pending = reader.next();
    abort.abort();
    await expect(pending).rejects.toThrow();
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("terminal creation recovery", () => {
  it.each(["exact", "old host", "other workspace", "duplicate"])(
    "checks an uncertain POST once (%s)",
    async (scenario) => {
      let request: string | undefined;
      const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        if (init?.method === "POST") {
          request = JSON.parse(String(init.body)).createRequestId;
          throw new TypeError("connection reset");
        }
        const info = {
          id: "t",
          workspaceId: scenario === "other workspace" ? "elsewhere" : "w",
          title: "Shell",
          name: "work",
          running: true,
          exitCode: null,
          createRequestId: scenario === "old host" ? undefined : request,
        };
        return Response.json(scenario === "duplicate" ? [info, { ...info, id: "t2" }] : [info]);
      });
      const result = clientFor(fetch).createTerminal("w", { cols: 80, rows: 24, name: "work", command: "echo once" });
      if (scenario === "exact") await expect(result).resolves.toMatchObject({ id: "t" });
      else await expect(result).rejects.toThrow("connection reset");
      expect(request).toMatch(/^c-[a-f0-9-]{32,36}$/);
      expect(fetch.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["POST", "GET"]);
    },
  );
  it("never looks up a terminal after cancellation", async () => {
    const controller = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      controller.abort();
      throw new TypeError("cancelled");
    });
    await expect(clientFor(fetch).createTerminal("w", { cols: 80, rows: 24 }, controller.signal)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
