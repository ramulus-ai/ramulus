import {
  type ClientCacheStorage,
  CommandOutcomeUnknownError,
  createHostClient,
  HostRequestError,
} from "@ramulus/client";
import { displayedLogin } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { I18nProvider } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { loginActions } from "../../workbench/model/login-action.ts";
import { changeReviewedLogin, loginScopeLabel } from "./change-login.ts";
import { LoginActionNotices } from "./LoginActionNotices.tsx";

afterEach(cleanup);

function fixture() {
  const scope = { hostId: "test-host", dataEpoch: "one", grantId: "browser-partition" };
  const storage = new Map<string, readonly unknown[]>();
  const update: NonNullable<ClientCacheStorage["updateBindingReviews"]> = async (owner, key, edit) => {
    const id = JSON.stringify([owner, key]);
    const current = storage.get(id) ?? [];
    const next = edit?.(current);
    if (next) storage.set(id, structuredClone(next));
    return next ?? current;
  };
  const cache = { updateBindingReviews: vi.fn(update) };
  const headers = { "x-ramulus-host-id": scope.hostId, "x-ramulus-data-epoch": scope.dataEpoch };
  const counters = { writes: 0, reads: 0 };
  const status = { result: "unknown" };
  const confirm = vi.fn().mockResolvedValue(false);
  const toast = vi.fn();
  const open = () => {
    const client = createHostClient({
      baseUrl: "http://host",
      fetch: async (url, init) => {
        if (init?.method === "POST") {
          counters.writes++;
          expect(storage.size).toBeGreaterThan(0);
          return Response.json({ ok: false, readback: "unknown" }, { headers });
        }
        if (String(url).includes("/receipts/")) {
          counters.reads++;
          return Response.json(
            {
              requestMatched: true,
              commandId: String(url).split("/").at(-1),
              at: 1,
              status: status.result === "rejected" ? "rejected" : "accepted",
              result: status.result === "rejected" ? null : { executor: "codex", readback: status.result },
              error: status.result === "rejected" ? { code: "account_changed", message: "Changed" } : null,
            },
            { headers },
          );
        }
        return Response.json(
          { executors: [{ id: "codex", accountLifecycle: { targetedLogin: true, loginReceipt: true } }] },
          { headers },
        );
      },
    });
    const api = {
      t: createI18n("en").t,
      overlays: { confirm, toast },
      host: {
        client,
        cache,
        scopeForResource: () => ({ ...scope }),
        getState: () => ({ host: { id: scope.hostId, dataEpoch: scope.dataEpoch }, connection: "live" }),
      },
    } as unknown as ShellApi;
    const actions = loginActions(api, client);
    const run = (profileId = "private-profile") =>
      actions.perform(
        "codex",
        "logout",
        (...opts) =>
          client.agentAuth!.logout("codex", "private-provider", "private-user", profileId, undefined, ...opts),
        profileId,
      );
    const renderNotices = () =>
      render(
        <I18nProvider i18n={createI18n("en")}>
          <LoginActionNotices api={api} client={client} />
        </I18nProvider>,
      );
    return { actions, run, renderNotices, api, client };
  };
  return { scope, storage, cache, counters, status, open, confirm, toast };
}

it("keeps the same reviewed profile and receipt from both settings entry points", async () => {
  const base = createFixtureClient({ script: false, latencyMs: 0, accountList: "study" });
  const { open, confirm, counters, status } = fixture();
  try {
    const snapshot = await base.snapshot();
    const exec = snapshot.executors.find((item) => item.id === "codex")!;
    exec.accountLifecycle = { ...exec.accountLifecycle, loginReceipt: true };
    const profile = snapshot.agentProfiles![0]!;
    const active = { ...profile.lastAccountSummary!, isActive: true };
    const location = displayedLogin(active, undefined, [profile], [], profile)!;
    expect(location.profile?.id).toBe(profile.id);
    const { api, client } = open();
    const logout = vi.spyOn(client.agentAuth!, "logout");
    const change = () =>
      changeReviewedLogin({
        api,
        targetClient: client,
        exec,
        rawId: exec.id,
        hostName: "Synthetic",
        location,
        active,
        account: active,
        setBusy: vi.fn(),
        onCheck: vi.fn(),
      });
    await change();
    expect(logout).not.toHaveBeenCalled();
    expect(confirm.mock.calls[0]?.[0].body).toContain(profile.name);
    expect(confirm.mock.calls[0]?.[0].body).toContain("Synthetic");
    const matching = { ...active, email: "same@example.invalid", orgOrWorkspace: "Garden", organizationId: "org-one" };
    const other = { ...matching, id: "another", organizationId: "org-two" };
    expect(loginScopeLabel(matching, [matching])).toBe("Garden");
    expect(loginScopeLabel(matching, [matching, other])).toContain("org-one");
    expect(loginScopeLabel(other, [matching, other])).toContain("org-two");
    confirm.mockResolvedValueOnce(true);
    await change();
    expect(logout).toHaveBeenCalledWith(
      exec.id,
      active.provider,
      active.id,
      profile.id,
      expect.objectContaining({
        expectedProfileRevision: profile.configRevision,
        targetOrganizationId: active.organizationId,
      }),
      expect.objectContaining({ register: expect.any(Function) }),
    );
    expect(counters.writes).toBe(1);
    const notices = open().actions;
    const [pending] = await notices.list();
    expect(pending).toMatchObject({ action: "logout", executor: exec.id });
    status.result = "observed";
    await notices.check(pending!.commandId);
    expect(await open().actions.list()).toEqual([]);
    expect(counters).toEqual({ writes: 1, reads: 1 });
  } finally {
    base.dispose();
  }
});

it("keeps login changes separate from binding records, survives remount and confirms without another write", async () => {
  const { open, storage, counters, status, toast } = fixture();
  const a = open();
  await a.run();
  const [row] = await a.actions.list();
  expect(row).toMatchObject({ action: "logout", executor: "codex", grantId: null });
  expect([...storage.keys()][0]).toContain("login-actions:v1:");
  expect(JSON.stringify([...storage.values()])).not.toContain("private-");
  const b = open();
  await expect(b.run()).rejects.toMatchObject({ id: row!.commandId });
  b.renderNotices();
  const button = await screen.findByRole("button", { name: "Check result" });
  const notice = screen.getByRole("status");
  expect(notice.textContent).toContain("Result pending");
  expect(notice.textContent).not.toContain(row!.commandId);
  expect(notice.title).toContain(row!.commandId);
  status.result = "observed";
  fireEvent.click(button);
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(toast).toHaveBeenCalledWith(expect.stringContaining("at the time"), { kind: "info" });
  expect(counters).toEqual({ writes: 1, reads: 1 });
  expect(await open().actions.list()).toEqual([]);
});

it("requires a receipt check and explicit confirmation to stop tracking an unresolved change", async () => {
  const { open, confirm, counters } = fixture();
  await open().run();
  open().renderNotices();
  const check = await screen.findByRole("button", { name: "Check result" });
  expect(screen.queryByText(/Stop tracking/)).toBeNull();
  fireEvent.click(check);
  const stop = await screen.findByRole("button", { name: /Stop tracking/ });
  fireEvent.click(stop);
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  expect(await open().actions.list()).toHaveLength(1);
  confirm.mockResolvedValueOnce(true);
  fireEvent.click(stop);
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(counters).toEqual({ writes: 1, reads: 1 });
});

it("serializes across callers and refuses stale browser partitions even when the device grant is absent", async () => {
  const { open, scope, counters } = fixture();
  const a = open(),
    b = open();
  const results = await Promise.allSettled([a.run(), b.run()]);
  expect(results.filter((item) => item.status === "rejected")).toHaveLength(1);
  const [pending] = await a.actions.list();
  scope.grantId = "repaired";
  await expect(a.actions.check(pending!.commandId)).rejects.toMatchObject({ code: "account_changed" });
  expect(await open().actions.list()).toEqual([]);
  await expect(b.run()).rejects.toMatchObject({ code: "account_changed" });
  expect(counters).toEqual({ writes: 1, reads: 0 });
});

it("fails closed on missing storage, revocation during registration and a failed cleanup", async () => {
  const { open, scope, cache, counters } = fixture();
  cache.updateBindingReviews.mockRejectedValueOnce(new Error("storage"));
  await expect(open().run()).rejects.toMatchObject({ code: "account_review_storage" });
  cache.updateBindingReviews.mockImplementationOnce(async (_scope, _key, edit) => {
    scope.grantId = "next";
    return edit?.([]) ?? [];
  });
  await expect(open().run()).rejects.toMatchObject({ code: "account_changed" });
  expect(counters.writes).toBe(0);
  const { actions } = open();
  await expect(
    actions.perform(
      "codex",
      "switch",
      async (options) => {
        await options!.register!({
          commandId: options!.commandId!,
          hostId: scope.hostId,
          dataEpoch: scope.dataEpoch,
          executor: "codex",
          digest: "a".repeat(64),
        });
        cache.updateBindingReviews.mockRejectedValueOnce(new Error("storage"));
        return { ok: true, readback: "observed" };
      },
      "private-profile",
    ),
  ).rejects.toMatchObject({ code: "account_review_storage" });
  expect(await open().actions.list()).toHaveLength(1);
  await expect(open().run()).rejects.toThrow();
  expect(counters.writes).toBe(0);
});

it.each(["denied", "changed", "lost", "mismatch", "wrong scope"] as const)(
  "only clears a determinate result for %s",
  async (kind) => {
    const { open, scope } = fixture();
    const { actions } = open();
    await actions
      .perform("codex", "disconnect", async (options) => {
        const commandId = options!.commandId!;
        await options!.register!({
          commandId,
          hostId: scope.hostId,
          dataEpoch: scope.dataEpoch,
          executor: "codex",
          digest: "a".repeat(64),
        });
        if (kind === "changed") throw new HostRequestError(409, "account_changed", "changed");
        if (kind === "denied") throw new HostRequestError(403, "forbidden", "rejected");
        if (kind === "lost") throw new CommandOutcomeUnknownError(commandId, null);
        if (kind === "mismatch") return { ok: false, readback: "mismatch" };
        return { ok: true, readback: "observed" };
      })
      .catch(() => null);
    expect(await actions.list()).toHaveLength(kind === "changed" || kind === "mismatch" ? 0 : 1);
  },
);

it("clears a matched pre-dispatch rejection and allows a new login change", async () => {
  const { open, counters, status, toast } = fixture();
  const session = open();
  await session.run();
  session.renderNotices();
  status.result = "rejected";
  fireEvent.click(await screen.findByRole("button", { name: "Check result" }));
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(toast).toHaveBeenCalledWith(expect.stringContaining("before it ran"), { kind: "info" });
  expect(counters).toEqual({ writes: 1, reads: 1 });
  await session.run();
  expect(counters.writes).toBe(2);
});

it("keeps concurrent unresolved logouts separate for independent profiles on the same executor", async () => {
  const { open, storage, counters } = fixture();
  const a = open(),
    b = open();
  await a.run("private-first");
  await b.run("private-second");
  const rows = await a.actions.list();
  expect(rows).toHaveLength(2);
  expect(rows[0]?.location).not.toBe(rows[1]?.location);
  await expect(b.run("private-first")).rejects.toMatchObject({ id: rows[0]?.commandId });
  expect(JSON.stringify([...storage.values()])).not.toContain("private-");
  expect(counters.writes).toBe(2);
});
