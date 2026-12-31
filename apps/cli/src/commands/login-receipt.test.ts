import { createHash } from "node:crypto";
import { createHostClient, type LoginActionReference, LoginNotAppliedError } from "@ramulus/client/host-client";
import { accountWriteReceiptPayload, RECEIPT_MATCH_HEADER } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { runCli } from "../cli.ts";
import { parseArgv } from "../framework/args.ts";
import { maybeRunAuthVaultOrSoftwareCommand } from "./auth-vault-software.ts";

const resolve = vi.hoisted(() => vi.fn());
vi.mock("../framework/client.ts", async (original) => ({
  ...(await original<typeof import("../framework/client.ts")>()),
  resolveSingleTarget: resolve,
}));

const id = "account-c-00000000-0000-4000-8000-000000000001";
const scope = { hostId: "host-1", dataEpoch: "epoch-1", grantId: "device-1" };
const reference = { ...scope, executor: "codex", commandId: id, digest: "a".repeat(64) };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const get = ["receipt", "get", id, "--login-reference"];
const logout = ["executors", "logout", "codex"];
const change = ["agents", "switch-account", "codex", "PRIVATE-destination"];

// Exercise the real SDK with an in-memory transport. The CLI's reviewed roster is a separate read.
function fixture() {
  const active = {
    id: "PRIVATE-original",
    provider: "openai",
    source: "native_store",
    stableIdentity: true,
    isActive: true,
  };
  const state = {
    reply: "unknown",
    loginReceipt: true,
    matched: true,
    rejection: "",
    readback: "observed",
    localOnly: false,
    status: 200,
    responseHost: scope.hostId,
    responseEpoch: scope.dataEpoch,
  };
  const snapshot = vi.fn(async () => ({
    executorBindings: [],
    executors: [
      {
        id: "codex",
        accountLifecycle: { targetedLogin: true, loginReceipt: true },
        auth: {
          activeAccountId: active.id,
          state: "authenticated",
          canSwitchAccount: true,
          canLogout: true,
          accounts: [active, { ...active, id: "PRIVATE-destination", isActive: false }],
        },
      },
    ],
  }));
  const writes: { id: string | null; path: string; digest: string }[] = [];
  const lookups: { path: string; match: string | null }[] = [];
  const sdk = createHostClient({
    baseUrl: "https://host.invalid",
    device: { token: "PRIVATE-device", hostId: scope.hostId, dataEpoch: scope.dataEpoch, grant: { id: scope.grantId } },
    fetch: async (url, init) => {
      const { pathname: path, searchParams } = new URL(String(url));
      const headers = { "x-ramulus-host-id": state.responseHost, "x-ramulus-data-epoch": state.responseEpoch };
      const fail = (status: number, code: string) =>
        Response.json({ error: { code, message: "PRIVATE-error" } }, { status, headers });
      if (init?.method === "POST") {
        const payload = accountWriteReceiptPayload("POST", path, undefined, String(init.body));
        writes.push({
          path,
          id: searchParams.get("commandId"),
          digest: createHash("sha256").update(payload).digest("hex"),
        });
        if (state.reply === "lost" || state.reply === "lost-unknown") throw new TypeError("PRIVATE-transport");
        if (state.reply === "pending") return fail(409, "outcome_unknown");
        if (state.reply === "denied") return fail(403, "forbidden");
        return Response.json({ ok: false, readback: state.reply }, { headers });
      }
      if (path.startsWith("/api/receipts/")) {
        lookups.push({ path, match: new Headers(init?.headers).get(RECEIPT_MATCH_HEADER) });
        if (state.reply === "lost" && lookups.length === 1) return fail(404, "receipt_not_found");
        if (state.status !== 200) return fail(state.status, state.rejection || "forbidden");
        return Response.json(
          {
            commandId: id,
            at: 1,
            status: state.rejection ? "rejected" : "accepted",
            error: state.rejection ? { code: state.rejection, message: "PRIVATE-host-message" } : null,
            result: state.rejection
              ? null
              : { executor: "codex", readback: state.readback, ...(state.localOnly ? { localOnly: "true" } : {}) },
            ...(state.matched ? { requestMatched: true } : {}),
          },
          { headers },
        );
      }
      return Response.json(
        {
          executors: [{ id: "codex", accountLifecycle: { targetedLogin: true, loginReceipt: state.loginReceipt } }],
        },
        { headers },
      );
    },
  });
  const confirmLogin = vi.fn(sdk.agentAuth!.confirmLogin!);
  const getReceipt = vi.fn(sdk.getReceipt!);
  const client = { snapshot, agentAuth: { ...sdk.agentAuth!, confirmLogin }, getReceipt };
  resolve.mockReset().mockResolvedValue({ client, close: vi.fn() });
  return { client, state, writes, lookups, snapshot, confirmLogin, getReceipt };
}

it.each([
  { reply: "unknown", args: logout, action: "logout", exit: 6 },
  { reply: "pending", args: change, action: "switch", exit: 6 },
  { reply: "lost", args: change, action: "switch", exit: 6 },
  { reply: "lost-unknown", args: logout, action: "logout", exit: 6 },
  { reply: "denied", args: logout, action: "logout", exit: 3 },
])("recovers a $reply response only by the registered $action request", async ({ reply, args, action, exit }) => {
  const f = fixture();
  f.state.reply = reply;
  if (reply === "unknown" || reply === "lost-unknown") f.state.readback = "unknown";
  const result = await runCli(["--command-id", id, ...args, "--host", "peer", "--json"], {});
  expect(result.exitCode).toBe(exit);
  expect(result.stdout + result.stderr).not.toContain("PRIVATE");
  expect(f.writes).toEqual([{ id, path: `/api/executors/codex/account/${action}`, digest: expect.any(String) }]);
  const { error } = JSON.parse(result.stdout);
  expect(error).toMatchObject({ commandId: id, retryable: false, detail: { readback: "unknown" } });
  const token = error.detail.loginReference;
  const original: LoginActionReference = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  expect(original).toEqual({ ...reference, digest: f.writes[0]!.digest });
  expect(error.nextAction).toBe(`ramulus receipt get ${id} --login-reference ${token} --host peer --json`);
  const reads = f.lookups.length;
  const confirmed = await runCli(error.nextAction.split(" ").slice(1), {});
  if (f.state.readback === "unknown") {
    expect(confirmed.exitCode).toBe(6);
    expect(JSON.parse(confirmed.stdout).error).toMatchObject({
      commandId: id,
      nextAction: error.nextAction,
      retryable: false,
    });
  } else {
    expect(confirmed.exitCode).toBe(0);
    expect(JSON.parse(confirmed.stdout).data).toMatchObject({ ok: true, commandId: id, readback: "observed" });
  }
  expect(f.confirmLogin).toHaveBeenCalledTimes(1);
  expect(f.confirmLogin).toHaveBeenCalledWith(original);
  expect(f.lookups).toHaveLength(reads + 1);
  expect(f.lookups.at(-1)).toEqual({ path: `/api/receipts/${id}`, match: `v1.${original.digest}` });
  expect(f.getReceipt).not.toHaveBeenCalled();
  expect(f.snapshot).toHaveBeenCalledTimes(1);
  expect(f.writes).toHaveLength(1);
});

it.each([true, false])("keeps the binary's selected Host and explicit compact ID (JSON %s)", async (json) => {
  const f = fixture();
  const compact = `account-c-${"a".repeat(32)}`;
  const args = ["--host", "peer", "--command-id", compact, ...logout, ...(json ? ["--json"] : [])];
  const previous = process.exitCode;
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await maybeRunAuthVaultOrSoftwareCommand(args, parseArgv(args))).toBe(true);
    expect(process.exitCode).toBe(6);
    const next = json
      ? JSON.parse(out.mock.calls[0]![0]).nextAction
      : String(err.mock.calls.at(-1)![0]).split("\n").at(-1);
    expect(next).toContain(`receipt get ${compact} --login-reference `);
    expect(next).toContain("--host peer --json");
    expect(f.writes.map((row) => row.id)).toEqual([compact]);
  } finally {
    process.exitCode = previous;
    out.mockRestore();
    err.mockRestore();
  }
});

it("rejects malformed and repeated inputs before reading an account or a receipt", async () => {
  const f = fixture();
  const token = encode(reference);
  for (const args of [
    get,
    [...get, "bad;input"],
    [...get, token, "--login-reference", token],
    [...get, token, "--id", id],
    [...get, token, "--host", "peer;invalid"],
    [...get, `${token}=`],
    [...get, "a".repeat(2049)],
    [...get, encode({ ...reference, commandId: `account-c-${"f".repeat(32)}` })],
    [...get, encode({ ...reference, digest: "bad" })],
    [...get, encode({ ...reference, hostId: "x\ninvalid" })],
    [...get, encode({ ...reference, account: "PRIVATE" })],
    [...logout, "--command-id", "c-invalid"],
    [...change, "--command-id", id, "--command-id", id],
    [...logout, "--host", "peer", "--host", "other"],
  ]) {
    expect((await runCli([...args, "--json"], {})).exitCode).toBe(2);
  }
  expect(f.snapshot).not.toHaveBeenCalled();
  expect(f.confirmLogin).not.toHaveBeenCalled();
  expect(f.getReceipt).not.toHaveBeenCalled();
  expect(f.writes).toHaveLength(0);
});

it("refuses an older Host or SDK without falling back to an unchecked write or inspection", async () => {
  const f = fixture();
  f.state.loginReceipt = false;
  expect((await runCli(logout, {})).exitCode).toBe(5);
  expect((await runCli([...change, "--command-id", id], {})).exitCode).toBe(5);
  resolve.mockResolvedValue({ client: { ...f.client, agentAuth: {} }, close: vi.fn() });
  expect((await runCli(logout, {})).exitCode).toBe(5);
  expect((await runCli([...get, encode(reference)], {})).exitCode).toBe(5);
  expect(f.getReceipt).not.toHaveBeenCalled();
  expect(f.writes).toHaveLength(0);
});

it("keeps the default paired Host pinned in recovery and requires an operator for matched login receipts", async () => {
  const f = fixture();
  const first = await runCli([...logout, "--json"], { RAMULUS_DISTRIBUTION: "nightly" });
  const { error } = JSON.parse(first.stdout);
  expect(first.exitCode).toBe(6);
  expect(error.commandId).toBe(f.writes[0]!.id);
  expect(error.nextAction).toContain(`ramulus-nightly receipt get ${error.commandId} --login-reference `);
  expect(error.nextAction).toContain("--host host-1 --json");
  const denied = await runCli([...get, encode(reference)], { RAMULUS_AGENT_TOKEN: "synthetic" });
  expect(denied.exitCode).toBe(3);
  expect(f.confirmLogin).not.toHaveBeenCalled();
  expect(f.getReceipt).not.toHaveBeenCalled();
  expect(f.writes).toHaveLength(1);
});

it.each(["account_changed", "forbidden"])("reports a confirmed %s rejection without a retry action", async (reason) => {
  const f = fixture();
  f.state.rejection = reason;
  const result = await runCli([...get, encode(reference), "--json"], {});
  expect(result.exitCode).toBe(5);
  const { error } = JSON.parse(result.stdout);
  expect(error).toMatchObject({
    commandId: id,
    code: "login_not_applied",
    retryable: false,
    detail: { executor: reference.executor, reason },
  });
  expect(error.message).toContain("was not applied");
  expect(error.nextAction).toBeUndefined();
  expect(error.hint).toBeUndefined();
  expect(result.stdout + result.stderr).not.toContain("PRIVATE");
  expect(f.lookups).toEqual([{ path: `/api/receipts/${id}`, match: `v1.${reference.digest}` }]);
  expect(f.getReceipt).not.toHaveBeenCalled();
  expect(f.writes).toHaveLength(0);
});

it("explains the confirmed rejection in Chinese without exposing the Host message", async () => {
  const f = fixture();
  f.state.rejection = "profile_changed";
  const result = await runCli([...get, encode(reference)], { RAMULUS_LOCALE: "zh-CN" });
  expect(result.exitCode).toBe(5);
  expect(result.stderr).toContain("原登录变更未执行");
  expect(result.stderr).toContain("profile_changed");
  expect(result.stderr).not.toContain("--login-reference");
  expect(result.stdout + result.stderr).not.toContain("PRIVATE");
  expect(f.writes).toHaveLength(0);
});

it("does not apply a confirmed rejection to another command", async () => {
  const f = fixture();
  f.confirmLogin.mockRejectedValueOnce(new LoginNotAppliedError(`account-c-${"b".repeat(32)}`, "not_found"));
  const result = await runCli([...get, encode(reference), "--json"], {});
  expect(result.exitCode).toBe(6);
  expect(JSON.parse(result.stdout).error).toMatchObject({ code: "outcome_unknown", commandId: id });
  expect(f.writes).toHaveLength(0);
});

it.each([
  { patch: { matched: false }, exit: 6 },
  { patch: { rejection: "binding_changed", matched: false }, exit: 6 },
  { patch: { rejection: "forbidden", responseHost: "other" }, exit: 6 },
  { patch: { rejection: "bad_request", responseEpoch: "other" }, exit: 6 },
  { patch: { rejection: "outcome_unknown" }, exit: 6 },
  { patch: { rejection: "login_not_applied" }, exit: 6 },
  { patch: { rejection: "login_not_applied", status: 409 }, exit: 6 },
  { patch: { responseHost: "other" }, exit: 6 },
  { patch: { responseEpoch: "other" }, exit: 6 },
  { patch: { status: 403 }, exit: 3 },
  { patch: { readback: "unknown" }, exit: 6 },
  { patch: { readback: "mismatch" }, exit: 1 },
])("keeps a strict lookup unresolved on $patch", async ({ patch, exit }) => {
  const f = fixture();
  Object.assign(f.state, patch);
  const result = await runCli([...get, encode(reference), "--json"], {});
  expect(result.exitCode).toBe(exit);
  const { error } = JSON.parse(result.stdout);
  expect(error).toMatchObject({ commandId: id, retryable: false });
  if (exit === 6) {
    expect(error.code).toBe("outcome_unknown");
    expect(error.nextAction).toContain(`receipt get ${id} --login-reference ${encode(reference)}`);
  }
  expect(result.stdout).not.toContain("PRIVATE");
  expect(f.lookups).toHaveLength(1);
  expect(f.getReceipt).not.toHaveBeenCalled();
  expect(f.writes).toHaveLength(0);
});

it("rejects another grant, reports local-only observations and keeps ordinary receipt inspection separate", async () => {
  const f = fixture();
  const env = { RAMULUS_LOCALE: "zh-CN" };
  const denied = await runCli([...get, encode({ ...reference, grantId: "different" })], env);
  expect(denied.exitCode).toBe(6);
  expect(denied.stderr).toContain("未确认");
  expect(f.lookups).toHaveLength(0);
  f.state.localOnly = true;
  const checked = await runCli([...get, encode(reference)], env);
  expect(checked.exitCode).toBe(0);
  expect(checked.stdout).toContain("仅限此 Host");
  f.state.readback = "unknown";
  f.state.matched = false;
  const plain = await runCli(["receipt", "get", id, "--json"], env);
  expect(plain.exitCode).toBe(0);
  expect(JSON.parse(plain.stdout).receipt.result.readback).toBe("unknown");
  expect(f.lookups.at(-1)?.match).toBeNull();
  expect(f.getReceipt).toHaveBeenCalledTimes(1);
  expect(f.writes).toHaveLength(0);
});
