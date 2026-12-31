import { createHash } from "node:crypto";
import { CommandOutcomeUnknownError, HostRequestError } from "@ramulus/client/errors";
import { PLUGIN_HOME, pluginRepository, pluginSingleSource } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { runCli } from "./cli.ts";
import * as connection from "./framework/client.ts";
import * as bindings from "./host-bindings.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const hash = async (value: string) => createHash("sha256").update(value).digest("hex");
const run = (...args: string[]) =>
  runCli(["plugin", "community", ...args, "--host", "local", "--json"], {
    RAMULUS_WORKSPACE_ID: "w-unrelated",
  });

async function fixture() {
  const bundle = await pluginSingleSource("review.ts", "export const answer = 42;\n// test\u001b[31m", hash);
  const entry = {
    title: bundle.title,
    id: "review",
    summary: "A simple example",
    attribution: "Example team",
    license: "MIT",
    path: "review.ts",
    files: 1,
    sourceDigest: bundle.sourceDigest,
    bundleDigest: await hash(JSON.stringify(bundle)),
    actions: ["answer"],
    risks: [],
  };
  const commit = "a".repeat(40);
  const page = {
    registry: { revision: 7, repositoryId: 33, ownerId: 55, commit, entries: [entry] },
    status: "cached",
    local: { copies: [{ draftId: "pd-local" }] },
  };
  const origin = {
    repository: pluginRepository,
    repositoryId: 33,
    ownerId: 55,
    kind: "registry",
    path: "review",
    commit,
    sourceDigest: entry.sourceDigest,
  };
  const ticket = {
    title: entry.title,
    files: 1,
    handle: "ps-example",
    sourceDigest: entry.sourceDigest,
    expiresAt: Date.now() + 60000,
  };
  const api = {
    session: new AbortController().signal,
    capabilities: vi.fn().mockResolvedValue({ features: ["static-registry"] }),
    registry: vi.fn().mockResolvedValue(page),
    prepareRegistry: vi.fn().mockResolvedValue({ bundle, origin, ticket }),
    releaseSource: vi.fn().mockResolvedValue(true),
  };
  const command = vi.fn().mockResolvedValue({
    status: "accepted",
    commandId: "c-catalog",
    result: { draftId: "pd-new", sourceDigest: ticket.sourceDigest },
  });
  const open = vi.spyOn(connection, "openLocalClient").mockResolvedValue({
    label: "local",
    local: true,
    agentMode: false,
    client: { plugins: api, command } as unknown as connection.TargetConnection["client"],
    close: vi.fn(),
  });
  return { open, command, api, entry, ticket, origin, bundle };
}

async function updateFixture(edited = false) {
  const initial = await fixture();
  const { api, entry, ticket, origin, bundle } = initial;
  const original = await pluginSingleSource("review.ts", "export const answer = 1;", hash);
  const current = edited ? await pluginSingleSource("review.ts", "export const answer = 2;", hash) : original;
  const revision = edited ? 2 : 1;
  const draftId = "pd-local";
  const commit = "b".repeat(40);
  const sourceDigest = current.sourceDigest;
  const copy = {
    draftId,
    entryId: entry.id,
    revision,
    sourceDigest,
    baselineDigest: original.sourceDigest,
    commit,
    title: entry.title,
  };
  const page = {
    checkedAt: 1,
    registry: { revision: 7, repositoryId: 33, ownerId: 55, commit: origin.commit, entries: [entry] },
    status: "current",
    local: { seq: 2, copies: [copy] },
  };
  const head = { workspaceId: PLUGIN_HOME, draftId, revision, hostId: "h-local", dataEpoch: "epoch-old", sourceDigest };
  const draft = {
    ...head,
    previewRevision: revision,
    sourceOrigin: { ...origin, revision: 1, sourceDigest: original.sourceDigest, commit },
  };
  const actions = [{ id: "answer", before: null, after: { permissions: ["read"] } }];
  const methods = {
    draft: vi.fn().mockResolvedValue(draft),
    editingBase: vi.fn().mockResolvedValue(head),
    exportSource: vi.fn().mockImplementation(async (_workspace, _id, rev) => (rev === 1 ? original : current)),
    compareSource: vi.fn().mockResolvedValue({ actions }),
  };
  api.registry.mockResolvedValue(page);
  api.prepareRegistry.mockResolvedValue({ bundle, origin, ticket: { ...ticket, compareAccess: true } });
  return { ...initial, api: Object.assign(api, methods), page, copy, head, draft, actions, draftId };
}

it("checks linked copies without fetching code or using unverified indexes for replacement", async () => {
  const { api, page, copy, draftId, command } = await updateFixture();
  const result = await run("updates");
  expect(JSON.parse(result.stdout).data.items).toMatchObject([{ draftId, status: "available" }]);
  expect(api.registry).toHaveBeenCalledWith(PLUGIN_HOME, "local");
  api.registry.mockResolvedValueOnce({ ...page, status: "limited", retryAt: 3000 });
  expect(JSON.parse((await run("updates", "--refresh")).stdout).data).toMatchObject({
    items: [{ status: "unverified" }],
    retryAt: 3000,
  });
  expect(api.registry).toHaveBeenCalledWith(PLUGIN_HOME, "refresh");
  api.registry.mockResolvedValueOnce({ ...page, local: { copies: [{ ...copy, removed: true }] } });
  expect(JSON.parse((await run("compare", draftId)).stdout).error.code).toBe("source_ref_invalid");
  api.registry.mockResolvedValueOnce({ ...page, status: "bundled" });
  expect(JSON.parse((await run("compare", draftId)).stdout).error.code).toBe("no_update");
  expect((await run("compare", "pd-unlinked")).exitCode).toBe(4);
  expect(api.prepareRegistry).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it("binds the reviewed update to one Host, epoch and revision and never activates it", async () => {
  const { api, command, head, draftId, ticket, actions } = await updateFixture();
  const result = await run("compare", draftId);
  const { data } = JSON.parse(result.stdout);
  expect(data).toMatchObject({ draftId, revision: 1, actions, overwritten: [], changes: [{ path: "review.ts" }] });
  expect(api.compareSource).toHaveBeenCalledWith(
    PLUGIN_HOME,
    {
      handle: ticket.handle,
      draftId,
      revision: 1,
      baseDigest: head.sourceDigest,
      sourceDigest: ticket.sourceDigest,
    },
    api.session,
  );
  const args = data.command.split(" plugin community ")[1].split(" ");
  expect(args[0]).toBe("apply");
  for (const bad of [
    args.slice(0, -1),
    [...args, "--confirm"],
    [...args, "--binding", data.binding],
    [...args, "--draft", draftId],
  ]) {
    expect((await run(...bad)).exitCode).toBe(2);
  }
  for (const change of [{ dataEpoch: "epoch-next" }, { hostId: "h-new" }, { revision: 2 }]) {
    api.editingBase.mockResolvedValueOnce({ ...head, ...change });
    expect(JSON.parse((await run(...args)).stdout).error.code).toBe("draft_conflict");
  }
  expect(command).not.toHaveBeenCalled();
  expect((await run(...args)).exitCode).toBe(0);
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.draft.import",
    {
      workspaceId: PLUGIN_HOME,
      handle: ticket.handle,
      sourceDigest: ticket.sourceDigest,
      replace: {
        draftId,
        hostId: head.hostId,
        dataEpoch: head.dataEpoch,
        sourceDigest: head.sourceDigest,
        revision: 1,
      },
    },
    undefined,
  );
  command.mockRejectedValueOnce(new CommandOutcomeUnknownError("c-update", Error("lost")));
  const lost = await run(...args);
  expect(lost.exitCode).toBe(6);
  expect(JSON.parse(lost.stdout).error.hint).toContain("receipt get c-update");
  expect(command).toHaveBeenCalledTimes(2);
});

it("offers only a separate draft if updating would discard local edits", async () => {
  const { api, draftId, command } = await updateFixture(true);
  const { data } = JSON.parse((await run("compare", draftId)).stdout);
  expect(data.overwritten).toEqual(["review.ts"]);
  expect(data).not.toHaveProperty("binding");
  expect(data.command).toContain(" plugin community import ");
  expect(api.exportSource.mock.calls.map((call) => call[2])).toEqual([2, 1]);
  const view = await runCli(["plugin", "community", "compare", draftId, "--host", "local"], {
    RAMULUS_LOCALE: "zh-CN",
  });
  expect(view.stdout).toContain("另存");
  expect(view.stdout).not.toContain("\u001b");
  expect(command).not.toHaveBeenCalled();
});

it("allows repair of incompatible code in a copy but releases a failed or stale review", async () => {
  const { api, draftId, draft, command } = await updateFixture();
  api.compareSource.mockRejectedValueOnce(new HostRequestError(409, "type_error", "compile failed"));
  const { data } = JSON.parse((await run("compare", draftId)).stdout);
  expect(data.command).toContain(" plugin community import ");
  expect(data).not.toHaveProperty("binding");
  expect(api.releaseSource).not.toHaveBeenCalled();
  api.compareSource.mockRejectedValueOnce(new HostRequestError(403, "permission_denied", "revoked"));
  expect((await run("compare", draftId)).exitCode).not.toBe(0);
  expect(api.releaseSource).toHaveBeenCalledOnce();
  api.draft.mockResolvedValueOnce({ ...draft, sourceOrigin: { ...draft.sourceOrigin, ownerId: 77 } });
  expect(JSON.parse((await run("compare", draftId)).stdout).error.code).toBe("draft_conflict");
  expect(api.prepareRegistry).toHaveBeenCalledTimes(2);
  expect(command).not.toHaveBeenCalled();
});

it("lists the Host index without fetching a source, naming a workspace or exposing personal copies", async () => {
  const { api, command } = await fixture();
  const result = await run("list");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).data.registry.entries[0].id).toBe("review");
  expect(result.stdout).not.toContain("pd-local");
  await run("list", "--refresh");
  await run("list", "--bundled");
  expect((await run("list", "--bundled", "--refresh")).exitCode).toBe(2);
  expect(api.registry.mock.calls).toEqual([
    [PLUGIN_HOME, "local"],
    [PLUGIN_HOME, "refresh"],
    [PLUGIN_HOME, "bundled"],
  ]);
  expect(api.prepareRegistry).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it("checks the selected bundle, displays safe source and credits, then imports only a reviewed ticket", async () => {
  const { api, command, entry, ticket } = await fixture();
  const result = await runCli(["plugin", "community", "review", "review", "--bundled", "--host", "local"], {
    RAMULUS_LOCALE: "zh-CN",
  });
  expect(result.exitCode).toBe(0);
  expect(api.registry).toHaveBeenCalledWith(PLUGIN_HOME, "bundled");
  expect(api.prepareRegistry).toHaveBeenCalledWith(
    PLUGIN_HOME,
    { revision: 7, id: entry.id, bundleDigest: entry.bundleDigest },
    api.session,
  );
  expect(result.stdout).toContain("Example team · MIT");
  expect(result.stdout).toContain("示例数据预览");
  expect(result.stdout).toContain("export const answer = 42;");
  expect(result.stdout).not.toContain("\u001b");
  expect(result.stdout).toContain(`plugin community import ${ticket.handle} --digest ${ticket.sourceDigest} --confirm`);
  expect(api.releaseSource).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
  const imported = await run(
    "import",
    ticket.handle,
    "--digest",
    ticket.sourceDigest,
    "--confirm",
    "--command-id",
    "c-catalog",
  );
  expect(imported.exitCode).toBe(0);
  expect(JSON.parse(imported.stdout)).toMatchObject({
    receipt: { commandId: "c-catalog" },
    data: { draftId: "pd-new" },
  });
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.draft.import",
    { workspaceId: PLUGIN_HOME, handle: ticket.handle, sourceDigest: ticket.sourceDigest },
    "c-catalog",
  );
  expect(api.registry).toHaveBeenCalledOnce();
  expect(api.prepareRegistry).toHaveBeenCalledOnce();
});

it("does not fetch unknown entries and releases the ticket when source verification fails", async () => {
  const { api, bundle, ticket, origin, command } = await fixture();
  expect((await run("review", "missing")).exitCode).toBe(4);
  expect(api.prepareRegistry).not.toHaveBeenCalled();
  api.prepareRegistry.mockResolvedValueOnce({
    bundle: { ...bundle, files: bundle.files.map((f) => ({ ...f, source: "altered" })) },
    origin,
    ticket,
  });
  expect((await run("review", "review")).exitCode).not.toBe(0);
  expect(api.releaseSource).toHaveBeenCalledWith(PLUGIN_HOME, ticket, api.session);
  expect(command).not.toHaveBeenCalled();
});

it("requires a single explicit decision and preserves uncertain receipt IDs", async () => {
  const { command, ticket } = await fixture();
  const args = ["import", ticket.handle, "--digest", ticket.sourceDigest];
  for (const flags of [
    [],
    ["--confirm=false"],
    ["--confirm=maybe"],
    ["--confirm", "--confirm"],
    ["--confirm", "--digest", ticket.sourceDigest],
  ]) {
    expect((await run(...args, ...flags)).exitCode).toBe(2);
  }
  expect(command).not.toHaveBeenCalled();
  command.mockResolvedValueOnce({
    status: "rejected",
    commandId: "c-unknown",
    error: { code: "outcome_unknown", message: "Check receipt" },
  });
  const response = await run(...args, "--confirm");
  expect(response.exitCode).toBe(6);
  expect(JSON.parse(response.stdout).error.commandId).toBe("c-unknown");
  expect(command).toHaveBeenCalledOnce();
});

it("points to the sample preview on the same standalone Host after import", async () => {
  const { ticket } = await fixture();
  const result = await runCli(
    ["plugin", "community", "import", ticket.handle, "--digest", ticket.sourceDigest, "--host", "local", "--confirm"],
    { RAMULUS_STANDALONE_CLI: "1", RAMULUS_HOST_PORT: "15321", RAMULUS_LOCALE: "zh-CN" },
  );
  expect(result.stdout).toContain("安装需另行确认");
  expect(result.stdout).toContain("node start.mjs --port 15321 cli --host local plugin check pd-new");
  expect(result.stdout).toContain("commandId=c-catalog");
});

it("directs the operator back to review after a Host restart without requesting a replacement automatically", async () => {
  const { api, command, ticket } = await fixture();
  command.mockResolvedValueOnce({
    status: "rejected",
    commandId: "c-old",
    error: { code: "consent_expired", message: "Plugin request could not be completed" },
  });
  const result = await runCli(
    ["plugin", "community", "import", ticket.handle, "--digest", ticket.sourceDigest, "--confirm", "--host", "local"],
    { RAMULUS_LOCALE: "zh-CN" },
  );
  expect(result.stderr).toContain("导入确认已过期");
  expect(result.stderr).toContain("plugin community review");
  expect(command).toHaveBeenCalledOnce();
  expect(api.prepareRegistry).not.toHaveBeenCalled();
});

it("keeps the standalone port and local operator for the next step and lost-response recovery", async () => {
  const { command, ticket } = await fixture();
  vi.spyOn(bindings, "readCliDefaultHost").mockReturnValue("peer");
  const env = { RAMULUS_STANDALONE_CLI: "1", RAMULUS_HOST_PORT: "15321" };
  const result = await runCli(["plugin", "community", "review", "review", "--host", "local"], env);
  const launcher = "node start.mjs --port 15321 cli ";
  const line = result.stdout.trimEnd().split("\n").at(-1);
  expect(line).toBe(
    `${launcher}--host local plugin community import ${ticket.handle} --digest ${ticket.sourceDigest} --confirm`,
  );
  command.mockRejectedValueOnce(new CommandOutcomeUnknownError("c-lost", Error("offline")));
  const retry = await runCli([...(line ?? "").slice(launcher.length).split(" "), "--json"], env);
  expect(retry.exitCode).toBe(6);
  expect(JSON.parse(retry.stdout).error.hint).toBe(`${launcher}--host local receipt get c-lost --json`);
  expect(command).toHaveBeenCalledOnce();
});

it("blocks Agent and remote access before opening any target", async () => {
  const { open } = await fixture();
  vi.spyOn(bindings, "readCliDefaultHost").mockReturnValue("other");
  const args = ["plugin", "community", "list", "--json"];
  for (const flags of [[], ["--host", "other"], ["--all-hosts"], ["--hosts", "local,peer"]]) {
    expect((await runCli([...args, ...flags], {})).exitCode).toBe(3);
  }
  for (const action of ["list", "review", "import", "updates", "compare", "apply"]) {
    const response = await runCli(["plugin", "community", action, "--json"], { RAMULUS_AGENT_TOKEN: "t".repeat(48) });
    expect(JSON.parse(response.stdout).error.code).toBe("operator_required");
  }
  expect(open).not.toHaveBeenCalled();
});
