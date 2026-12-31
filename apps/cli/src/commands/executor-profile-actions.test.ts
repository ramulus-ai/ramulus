import { createHash } from "node:crypto";
import { CommandOutcomeUnknownError, createHostClient, HostRequestError } from "@ramulus/client/host-client";
import { AccountVaultRoutes, type ExecutorInfo, RECEIPT_MATCH_HEADER, Routes } from "@ramulus/core";
import { beforeEach, expect, it, vi } from "vitest";
import { runCli } from "../cli.ts";

const f = vi.hoisted(() => ({
  stdin: vi.fn(),
  snapshot: vi.fn(),
  agentAuth: { switchAccount: vi.fn(), logout: vi.fn(), confirmLogin: vi.fn() },
  profiles: { references: vi.fn(), previewImport: vi.fn(), import: vi.fn() },
  bindings: { list: vi.fn(), review: vi.fn() },
  pools: { list: vi.fn(), create: vi.fn() },
}));

vi.mock("../framework/client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../framework/client.ts")>()),
  resolveSingleTarget: async () => ({ client: f, local: true, close: () => {} }),
}));
vi.mock("../framework/args.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../framework/args.ts")>()),
  readJsonInput: f.stdin,
}));

const version = "1".repeat(64);
const payload = { kind: "payload", executor: "codex", rawPayload: "synthetic-private-input", targetProfileId: "work" };
const review = { version, bindings: 2, pools: 1, conversations: 3 };
const invoke = (...extra: string[]) => runCli(["executors", "profile-import", "--json", "--input", "-", ...extra], {});

beforeEach(() => {
  vi.resetAllMocks();
  f.stdin.mockReturnValue(payload);
  f.profiles.previewImport.mockResolvedValue({
    ok: true,
    executor: "codex",
    matchedProfileId: "work",
    overwriteReview: review,
  });
  f.profiles.import.mockResolvedValue({ updatedExisting: true });
});

const poolInput = { executor: "codex", name: "Team", members: [{ target: { kind: "native_default" } }] };
const createPool = (...flags: string[]) =>
  runCli(["executors", "pools", "create", "--input", "-", "--json", ...flags], {});

function stubPoolHost(executors: Pick<ExecutorInfo, "id" | "accountLifecycle">[]) {
  const requests: string[] = [];
  const headers = { "x-ramulus-host-id": "pool-host", "x-ramulus-data-epoch": "pool-epoch" };
  const sdk = createHostClient({
    baseUrl: "http://127.0.0.1:4321",
    token: "test",
    fetch: async (url, init) => {
      const { pathname, search } = new URL(String(url));
      const method = init?.method ?? "GET";
      requests.push(`${method} ${pathname}${search}`);
      if (method === "GET" && pathname === Routes.snapshot) return Response.json({ executors }, { headers });
      if (method !== "POST" || pathname !== AccountVaultRoutes.pools) return new Response(null, { status: 404 });
      // Legacy Hosts can accept the write while silently ignoring commandId.
      return Response.json(
        {
          ...poolInput,
          id: "pool-1",
          members: [{ id: "member-1", target: { kind: "native_default" } }],
          createdAt: 1,
          updatedAt: 1,
        },
        { headers },
      );
    },
  });
  f.pools.create.mockImplementation(sdk.pools!.create);
  return requests;
}

it.each([`account-c-${"a".repeat(32)}`, "account-c-0d3110ad-bf8a-465c-93af-04c350e87fae"])(
  "passes the original pool creation ID %s to the SDK on each invocation",
  async (id) => {
    f.stdin.mockReturnValue(poolInput);
    const requests = stubPoolHost([{ id: "claude" }, { id: "codex", accountLifecycle: { poolCreateReceipt: true } }]);
    for (let i = 0; i < 2; i++) {
      const result = await createPool("--command-id", id);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ command: "executors pools create", data: { id: "pool-1" } });
    }
    expect(f.pools.create).toHaveBeenCalledWith(expect.objectContaining({ name: poolInput.name }), id);
    const get = `GET ${Routes.snapshot}`;
    const post = `POST ${AccountVaultRoutes.pools}?commandId=${id}`;
    expect(requests).toEqual([get, post, get, post]);
  },
);

it.each([
  { reason: "a legacy Host", executors: [{ id: "codex" }] },
  { reason: "an unrelated capability", executors: [{ id: "codex", accountLifecycle: { poolModelPreview: true } }] },
  { reason: "disabled receipts", executors: [{ id: "codex", accountLifecycle: { poolCreateReceipt: false } }] },
  { reason: "a different executor", executors: [{ id: "claude", accountLifecycle: { poolCreateReceipt: true } }] },
])("rejects explicit pool creation IDs before POST for $reason", async ({ executors }) => {
  f.stdin.mockReturnValue(poolInput);
  const requests = stubPoolHost(executors);
  const result = await createPool("--command-id", `account-c-${"b".repeat(32)}`);
  expect(result.exitCode).toBe(5);
  expect(JSON.parse(result.stdout).error).toMatchObject({ code: "unsupported", retryable: false });
  expect(requests).toEqual([`GET ${Routes.snapshot}`]);
});

it("rejects invalid pool creation IDs before a write and preserves the no-ID and dry-run forms", async () => {
  f.stdin.mockReturnValue(poolInput);
  const requests = stubPoolHost([{ id: "codex" }]);
  for (const id of [`c-${"b".repeat(32)}`, `account-c-${"-".repeat(32)}`, "account-c-short"]) {
    const result = await createPool("--command-id", id);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout).error.code).toBe("invalid_argument");
  }
  const id = `account-c-${"a".repeat(32)}`;
  expect((await createPool("--command-id", id, "--command-id", `account-c-${"b".repeat(32)}`)).exitCode).toBe(2);
  expect((await createPool("--dry-run", "--command-id", id)).exitCode).toBe(2);
  expect((await createPool("--dry-run")).exitCode).toBe(0);
  expect(f.pools.create).not.toHaveBeenCalled();
  expect((await createPool()).exitCode).toBe(0);
  expect(f.pools.create).toHaveBeenCalledTimes(1);
  expect(f.pools.create).toHaveBeenCalledWith(expect.objectContaining({ name: poolInput.name }));
  expect(requests.map((request) => request.split("?")[0])).toEqual([`POST ${AccountVaultRoutes.pools}`]);
});

it("never retries without the caller's pool creation ID after a bad request", async () => {
  const id = `account-c-${"b".repeat(32)}`;
  f.stdin.mockReturnValue(poolInput);
  f.pools.create.mockRejectedValueOnce(new HostRequestError(400, "bad_request", "Invalid account command ID"));
  const result = await createPool("--command-id", id);
  expect(result.exitCode).toBe(2);
  expect(JSON.parse(result.stdout).error.code).toBe("bad_request");
  expect(f.pools.create).toHaveBeenCalledTimes(1);
  expect(f.pools.create).toHaveBeenCalledWith(expect.objectContaining({ name: poolInput.name }), id);
});

it.each([
  {
    action: "bind",
    args: ["bindings", "set", "--input", "-"],
    input: { executor: "codex", scope: { kind: "executor_default" }, target: { kind: "native_default" } },
  },
  { action: "unbind", args: ["bindings", "remove", "binding"] },
  { action: "updatePool", args: ["pools", "update", "team", "--input", "-"], input: { name: "new name" } },
  { action: "removePool", args: ["pools", "remove", "team"] },
])("recovers $action by the supplied review command ID after losing the response", async ({ action, args, input }) => {
  const id = (action === "bind" ? "c-" : "account-c-") + "a".repeat(32);
  if (input) f.stdin.mockReturnValue(input);
  const run = (...flags: string[]) => runCli(["executors", ...args, ...flags, "--json"], {});
  const impact = {
    executor: "codex",
    action,
    version,
    status: "applied",
    reviewProtocol: 1,
    binding: null,
    inherited: null,
    poolId: null,
    affectedBindings: [],
    affectedWorkspaces: [],
    affectedSessions: [],
    leasedSessions: [],
  };
  const sent: URL[] = [];
  const reads: string[] = [];
  let body = "";
  const sdk = createHostClient({
    baseUrl: "http://127.0.0.1:4321",
    token: "test",
    fetch: async (url, init) => {
      const request = new URL(String(url));
      if (init?.method === "POST") {
        sent.push(request);
        body = String(init.body);
        throw new TypeError("lost after commit");
      }
      reads.push(request.pathname);
      const reviewDigest = createHash("sha256").update(body).digest("hex");
      return Response.json({
        commandId: id,
        requestMatched: new Headers(init?.headers).get(RECEIPT_MATCH_HEADER) === `v1.${reviewDigest}`,
        status: "accepted",
        result: {
          accountImpact: JSON.stringify(impact),
          reviewDigest,
        },
        error: null,
        at: 1,
      });
    },
  });
  f.bindings.review.mockImplementation(sdk.bindings!.review!);
  expect((await run("--if-version", version, "--command-id", "incorrect")).exitCode).toBe(2);
  expect((await run("--command-id", id)).exitCode).toBe(2);
  expect(f.bindings.review).not.toHaveBeenCalled();
  const result = await run("--if-version", version, "--command-id", id);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).data).toMatchObject({ action, commandId: id, status: "applied" });
  expect(sent).toHaveLength(1);
  expect(sent[0]!.searchParams.get("commandId")).toBe(id);
  expect(JSON.parse(body)).toMatchObject({ action, version, reviewProtocol: 1 });
  expect(reads).toEqual([`/api/receipts/${id}`]);
});

it.each([
  ["en", "Original preview → current settings", "Custom executable · Set → Set (changed)"],
  ["zh-CN", "原预览 → 当前设置", "自定义执行文件 · 已设置 → 已设置（内容已更换）"],
] as const)("renders reviewed binding differences in %s and preserves machine output", async (locale, header, row) => {
  const detail = {
    kind: "binding_review_conflict",
    reason: "version",
    baseline: "preview",
    changes: [{ field: "customBinary", before: "set", current: "set" }],
  };
  f.bindings.review.mockRejectedValue(new HostRequestError(409, "command_conflict", "Review again", undefined, detail));
  const args = ["executors", "bindings", "remove", "binding", "--if-version", version];
  const env = { RAMULUS_LOCALE: locale };
  const human = await runCli(args, env);
  expect(human.exitCode).toBe(5);
  expect(human.stderr).toContain(header);
  expect(human.stderr).toContain(row);
  expect(human.stderr).toContain("--dry-run");
  expect(human.stdout).toBe("");
  const machine = await runCli([...args, "--json"], env);
  expect(machine.exitCode).toBe(5);
  expect(machine.stderr).toBe("");
  expect(JSON.parse(machine.stdout).error).toMatchObject({ code: "command_conflict", detail, retryable: false });
  expect(machine.stdout).not.toContain(header);
  expect(f.bindings.review).toHaveBeenCalledTimes(2);
});

it("explains the upgrade path when a legacy Host rejects a versioned review and never falls back", async () => {
  f.bindings.review.mockRejectedValueOnce(new HostRequestError(400, "bad_request", "Invalid account change"));
  const commandId = `c-${"b".repeat(32)}`;
  const result = await runCli(
    ["executors", "bindings", "remove", "binding", "--if-version", version, "--command-id", commandId, "--json"],
    {},
  );
  expect(result.exitCode).toBe(2);
  expect(JSON.parse(result.stdout).error).toMatchObject({
    code: "bad_request",
    hint: expect.stringMatching(/update the Host|升级 Host/i),
  });
  expect(f.bindings.review).toHaveBeenCalledTimes(1);
  expect(f.bindings.review).toHaveBeenCalledWith({ action: "unbind", id: "binding", version }, undefined, commandId);
});

it("rejects an older Host preview without the review protocol", async () => {
  f.bindings.review.mockResolvedValue({ action: "unbind", version, status: "preview" });
  const result = await runCli(["executors", "bindings", "remove", "binding", "--dry-run", "--json"], {});
  expect(result.exitCode).not.toBe(0);
  expect(JSON.parse(result.stdout).error.code).toBe("account_review_unsupported");
  expect(f.bindings.review).toHaveBeenCalledTimes(1);
});

it("reports a retained native session after rebinding and stops listing it after release", async () => {
  const inspect = () => runCli(["executors", "references", "work", "--kind", "profile", "--json"], {});
  const visibleSessions = [{ agentId: "previous", source: "retained", archived: false, leased: false }];
  const empty = { id: "work", kind: "profile", bindings: [], memberships: [], blocked: false, visibleSessions: [] };
  f.profiles.references
    .mockResolvedValueOnce({ ...empty, blocked: true, visibleSessions })
    .mockResolvedValueOnce(empty);
  expect(JSON.parse((await inspect()).stdout).data).toEqual({
    ...empty,
    complete: true,
    blocked: true,
    visibleSessions,
  });
  expect(JSON.parse((await inspect()).stdout).data).toEqual({ ...empty, complete: true });
  expect(f.profiles.references).toHaveBeenCalledWith("work");
  expect(f.snapshot).not.toHaveBeenCalled();

  f.profiles.references.mockRejectedValueOnce(new HostRequestError(403, "forbidden", "Not visible"));
  expect((await inspect()).exitCode).not.toBe(0);
  expect(f.snapshot).not.toHaveBeenCalled();

  f.profiles.references.mockRejectedValueOnce(new HostRequestError(404, "not_found", "Older Host"));
  f.bindings.list.mockResolvedValue([]);
  f.pools.list.mockResolvedValue([]);
  f.snapshot.mockResolvedValue({ workspaces: [], agents: [] });
  const partial = JSON.parse((await inspect()).stdout).data;
  expect(partial).toMatchObject({ complete: false, visibleSessions: [] });
  expect(partial).not.toHaveProperty("blocked");
});

it("previews the exact target and applies only the version supplied by the operator", async () => {
  const preview = await invoke("--dry-run");
  expect(preview.exitCode).toBe(0);
  expect(JSON.parse(preview.stdout).data.overwriteReview).toEqual(review);
  expect(preview.stdout).not.toContain(payload.rawPayload);
  expect(f.profiles.previewImport).toHaveBeenCalledWith({ ...payload, format: "auto" });
  expect(f.profiles.import).not.toHaveBeenCalled();
  const applied = await invoke("--if-version", version);
  expect(applied.exitCode).toBe(0);
  expect(f.profiles.import).toHaveBeenCalledWith(expect.objectContaining({ ...payload, overwriteVersion: version }));
  expect(f.stdin).toHaveBeenCalledTimes(2);
  expect(f.profiles.previewImport).toHaveBeenCalledTimes(1);

  const discovered = {
    kind: "discovered",
    candidateId: "local",
    targetProfileId: "work",
    overwriteVersion: version,
    forceOverwrite: true,
  };
  f.stdin.mockReturnValue(discovered);
  f.profiles.import.mockRejectedValueOnce(new HostRequestError(409, "profile_changed", "Review again"));
  const stale = await invoke();
  expect(stale.exitCode).toBe(5);
  expect(JSON.parse(stale.stdout).error.code).toBe("profile_changed");
  expect(f.profiles.import).toHaveBeenLastCalledWith(expect.objectContaining(discovered));
  expect(f.profiles.import).toHaveBeenCalledTimes(2);
  expect(f.profiles.previewImport).toHaveBeenCalledTimes(1);
});

it("refuses unreviewed, contradictory or untargeted overwrites even when forceOverwrite is set", async () => {
  f.stdin.mockReturnValue({ ...payload, forceOverwrite: true });
  const noVersion = await invoke();
  expect(noVersion.exitCode).toBe(5);
  expect(JSON.parse(noVersion.stdout).error.code).toBe("profile_review_required");
  expect(noVersion.stdout).not.toContain(payload.rawPayload);
  expect((await invoke("--dry-run", "--if-version", version)).exitCode).toBe(2);
  expect((await invoke("--if-version", "invalid")).exitCode).toBe(2);
  f.stdin.mockReturnValue({ ...payload, overwriteVersion: version });
  expect((await invoke("--if-version", "2".repeat(64))).exitCode).toBe(2);
  f.stdin.mockReturnValue({ ...payload, targetProfileId: null });
  expect((await invoke("--if-version", version)).exitCode).toBe(2);
  f.stdin.mockReturnValue(payload);
  f.profiles.previewImport
    .mockResolvedValueOnce({ ok: true, executor: "codex", matchedProfileId: "work" })
    .mockResolvedValueOnce({ ok: true, executor: "codex", matchedProfileId: "other", overwriteReview: review });
  for (let i = 0; i < 2; i++) expect((await invoke("--dry-run")).exitCode).toBe(5);
  expect(f.profiles.import).not.toHaveBeenCalled();
  f.stdin.mockReturnValue({ kind: "discovered", candidateId: "new" });
  expect((await invoke()).exitCode).toBe(0);
  expect(f.profiles.import).toHaveBeenCalledTimes(1);
  expect(f.profiles.import.mock.calls[0]?.[0]).not.toHaveProperty("overwriteVersion");
});

it("explains an unavailable Antigravity identity probe without echoing import data", async () => {
  f.stdin.mockReturnValue({ ...payload, executor: "agy" });
  f.profiles.previewImport.mockResolvedValueOnce({
    ok: false,
    executor: "agy",
    errorCode: "profile_identity_unsupported",
    errorMessage: payload.rawPayload,
  });
  const result = await invoke("--dry-run");
  expect(JSON.parse(result.stdout).error.code).toBe("profile_identity_unsupported");
  expect(result.stdout).toContain("Antigravity");
  expect(result.stdout).not.toContain(payload.rawPayload);
  expect(f.profiles.import).not.toHaveBeenCalled();
});

it("keeps both preview and apply payloads off an unsupported Host", async () => {
  const requests: string[] = [];
  const sdk = createHostClient({
    baseUrl: "http://127.0.0.1:4321",
    token: "fixture",
    fetch: async (input) => {
      requests.push(new URL(String(input)).pathname);
      return Response.json({ executors: [{ id: "codex", accountRoutingVersion: 1 }] });
    },
  });
  f.profiles.previewImport.mockImplementation(sdk.profiles!.previewImport);
  f.profiles.import.mockImplementation(sdk.profiles!.import);
  for (const flags of [["--dry-run"], ["--if-version", version]]) {
    const result = await invoke(...flags);
    expect(JSON.parse(result.stdout).error.code).toBe("unsupported");
    expect(result.stdout).not.toContain(payload.rawPayload);
  }
  expect(requests).not.toContain(AccountVaultRoutes.profileImport);
  expect(requests).not.toContain(AccountVaultRoutes.profileImportPreview);
});

it("preserves readback, scope and receipt guidance in the in-process CLI", async () => {
  const active = {
    id: "first",
    isActive: true,
    provider: "openai",
    source: "native_store",
    stableIdentity: true,
    organizationId: "org",
    workspaceAccountId: "team",
  };
  f.snapshot.mockResolvedValue({
    executors: [
      {
        id: "codex",
        accountLifecycle: { targetedLogin: true, loginReceipt: true },
        auth: {
          state: "authenticated",
          activeAccountId: "first",
          canLogout: true,
          canSwitchAccount: true,
          accounts: [active, { ...active, id: "second", isActive: false }],
        },
      },
    ],
    executorBindings: [],
  });
  const run = (...flags: string[]) => runCli(["executors", ...flags, "--json"], {});
  const respond =
    (value: unknown) =>
    async (...args: unknown[]) => {
      const { register, commandId } = args.at(-1) as import("@ramulus/client/host-client").LoginActionOptions;
      await register!({
        commandId: commandId!,
        hostId: "local",
        dataEpoch: "epoch",
        executor: "codex",
        digest: "a".repeat(64),
      });
      if (value === "lost") throw new CommandOutcomeUnknownError(commandId!, new Error("lost"));
      return value;
    };
  f.agentAuth.switchAccount.mockImplementation(respond({ ok: false, readback: "mismatch", actual: active }));
  const mismatch = await run(
    "switch-account",
    "codex",
    "second",
    "--organization",
    "org",
    "--workspace-account",
    "team",
  );
  expect(mismatch.exitCode).toBe(1);
  expect(JSON.parse(mismatch.stdout).error).toMatchObject({
    code: "account_mismatch",
    nextAction: expect.stringContaining("executors refresh codex"),
    detail: { readback: "mismatch", actual: active },
  });
  f.agentAuth.logout.mockImplementationOnce(respond("lost"));
  const missing = await run("logout", "codex", "--account-id", "first");
  expect(missing.exitCode).toBe(6);
  expect(JSON.parse(missing.stdout).error).toMatchObject({
    code: "outcome_unknown",
    commandId: expect.stringMatching(/^account-c-/),
    nextAction: expect.stringMatching(/receipt get account-c-.+ --login-reference .+ --host local --json/),
    detail: { readback: "unknown" },
  });
  f.agentAuth.logout.mockImplementationOnce(respond({ ok: true, readback: "observed" }));
  const confirmed = await run("logout", "codex", "--organization", "org");
  expect(confirmed.exitCode).toBe(0);
  expect(JSON.parse(confirmed.stdout).data).toMatchObject({ ok: true, readback: "observed" });
});
