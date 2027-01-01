import { createHash } from "node:crypto";
import { HostRequestError } from "@ramulus/client/errors";
import { PLUGIN_HOME, pluginSingleSource } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { runCli } from "./cli.ts";
import * as connection from "./framework/client.ts";
import * as bindings from "./host-bindings.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const bindingId = "psr-one";
const account = { login: "casey", id: 5 };
const repository = { name: "private-plugins", id: 7, branch: "main" };
const binding = { account, repository, bindingId };
const commit = "a".repeat(40);
const tip = "b".repeat(40);
const draftId = "pd-local";
const handle = "psy-one";
const local = ["--host", "local"];
const confirm = ["--binding", bindingId, "--confirm"];
const run = (...args: string[]) =>
  runCli(["plugin", "sync", ...args, ...local, "--json"], { RAMULUS_WORKSPACE_ID: "w-other" });
const human = (...args: string[]) => runCli(["plugin", "sync", ...args, ...local], { RAMULUS_LOCALE: "zh-CN" });
const standalone = (...args: string[]) =>
  runCli(["plugin", "sync", ...args, ...local], {
    RAMULUS_LOCALE: "en",
    RAMULUS_STANDALONE_CLI: "1",
    RAMULUS_HOST_PORT: "15321",
  });
const prefix = "node start.mjs --port 15321 cli --host local plugin sync";
const source = (value: string) =>
  pluginSingleSource("plugin.ts", value, async (text) => createHash("sha256").update(text).digest("hex"));

function fixture() {
  const status = { type: "status", binding, drafts: [{ draftId, title: "Sample", revision: 2 }], links: [] };
  const review = { type: "review", handle, bindingId, commit, expiresAt: Date.now() + 120000 };
  const personalSync = vi.fn().mockResolvedValue(status);
  const capabilities = vi.fn().mockResolvedValue({ features: ["personal-github"] });
  const command = vi.fn().mockResolvedValue({ status: "accepted", commandId: "c-sync", result: { bindingId } });
  const close = vi.fn();
  const open = vi.spyOn(connection, "openLocalClient").mockResolvedValue({
    label: "local",
    local: true,
    agentMode: false,
    close,
    client: { plugins: { personalSync, capabilities }, command } as unknown as connection.TargetConnection["client"],
  });
  return { status, review, personalSync, command, capabilities, open, close };
}

it("reads status from the Host catalog and refuses implicit remote and Agent targets", async () => {
  const { open, personalSync, close, command } = fixture();
  vi.spyOn(bindings, "readCliDefaultHost").mockReturnValue("remote");
  const args = ["plugin", "sync", "status", "--json"];
  for (const flags of [
    [],
    ["--host", "remote"],
    ["--hosts", "local,peer"],
    ["--all-hosts"],
    ["--host", "peer", ...local],
  ])
    expect((await runCli([...args, ...flags], {})).exitCode).toBe(3);
  expect((await runCli([...args, ...local], { RAMULUS_AGENT_TOKEN: "x".repeat(48) })).exitCode).toBe(3);
  expect(open).not.toHaveBeenCalled();
  const result = await human("status");
  expect(result.stdout).toContain("casey/private-plugins");
  expect(result.stdout).toContain(draftId);
  expect(personalSync).toHaveBeenCalledExactlyOnceWith(PLUGIN_HOME, { type: "status" });
  expect(close).toHaveBeenCalledOnce();
  expect(command).not.toHaveBeenCalled();
});

it("guides first-time setup in text only, retaining the standalone port and account", async () => {
  const { personalSync, command } = fixture();
  const empty = { type: "account", account, repositories: [], more: false };
  personalSync.mockResolvedValue(empty);
  const repos = await standalone("repos");
  expect(repos.stdout).toContain("No eligible private repositories");
  expect(repos.stdout).toContain(`${prefix} create casey --confirm`);
  expect(repos.stdout).not.toContain("sync bind");
  expect((await human("repos")).stdout).toContain("创建并绑定专用私库");
  expect(JSON.parse((await run("repos")).stdout).data).toEqual(empty);
  personalSync.mockResolvedValue({ ...empty, repositories: [repository] });
  const choices = await standalone("repos");
  expect(choices.stdout).toContain(`${prefix} bind casey/private-plugins --page 1 --confirm`);
  expect(choices.stdout).toContain(`${prefix} create casey --confirm`);
  personalSync.mockResolvedValue({ ...empty, repositories: [{ ...repository, name: "Ramulus-Plugins" }] });
  const dedicated = await human("repos");
  expect(dedicated.stdout).toContain("绑定，不会上传草稿");
  expect(dedicated.stdout).toContain("sync bind casey/Ramulus-Plugins --page 1 --confirm");
  expect(dedicated.stdout).not.toContain("sync create");
  expect(command).not.toHaveBeenCalled();
});

it("keeps the selected page for binding and recovery, including empty filtered pages", async () => {
  const { personalSync, command } = fixture();
  const page = { type: "account", account, repositories: [repository], more: true };
  personalSync.mockResolvedValue(page);
  const repos = await standalone("repos", "--page", "2");
  expect(repos.stdout).toContain(`${prefix} bind casey/private-plugins --page 2 --confirm`);
  expect(repos.stdout).toContain(`${prefix} repos --page 3`);
  expect(repos.stdout).not.toContain("sync create");
  expect(JSON.parse((await run("repos", "--page", "2")).stdout).data).toEqual(page);
  const missing = await standalone("bind", "casey/missing", "--page", "2", "--confirm");
  expect(missing.stderr).toContain(`${prefix} repos --page 2`);
  personalSync.mockResolvedValue({ ...page, repositories: [] });
  expect((await standalone("repos")).stdout).toContain(`${prefix} repos --page 2`);
  personalSync.mockResolvedValue({ ...page, repositories: [], more: false });
  const end = await standalone("repos", "--page", "3");
  expect(end.stdout).toContain(`${prefix} repos\n`);
  expect(end.stdout).not.toContain("sync create");
  expect(command).not.toHaveBeenCalled();
});

it.each([
  ["github_cli_missing", "https://cli.github.com/", "安装 GitHub CLI"],
  ["github_login_required", "gh auth login --hostname github.com --web", "本地草稿仍可使用"],
  ["github_config_invalid", "GH_CONFIG_DIR", "绝对路径"],
])("shows local setup guidance for %s without exposing diagnostics", async (code, action, localized) => {
  const { personalSync, command } = fixture();
  personalSync.mockRejectedValue(new HostRequestError(409, code, "private stderr"));
  const zh = await human("repos");
  expect(zh.stderr).toContain(localized);
  expect(zh.stderr).toContain(action);
  expect(zh.stderr).not.toContain("private stderr");
  const en = await standalone("repos");
  expect(en.stderr).toContain(action);
  expect(en.stderr).not.toContain("private stderr");
  expect(JSON.parse((await run("repos")).stdout).error).toMatchObject({
    code,
    message: expect.stringContaining(action),
  });
  expect(command).not.toHaveBeenCalled();
});

it("binds only the named repository on the requested page and checks the owner before creation", async () => {
  const { personalSync, command } = fixture();
  personalSync.mockResolvedValue({ type: "account", account, repositories: [repository], more: true });
  expect((await human("repos", "--page", "2")).stdout).toContain("sync repos --page 3");
  expect((await run("bind", "casey/missing", "--confirm")).exitCode).toBe(5);
  expect((await run("create", "other", "--confirm")).exitCode).toBe(5);
  expect(command).not.toHaveBeenCalled();
  expect((await run("bind", "casey/private-plugins", "--page", "2", "--confirm")).exitCode).toBe(0);
  expect(personalSync).toHaveBeenLastCalledWith(PLUGIN_HOME, { type: "account", page: 2 });
  expect(command).toHaveBeenLastCalledWith(
    "plugin.sync",
    { workspaceId: PLUGIN_HOME, decision: { type: "bind", account, repository } },
    undefined,
  );
  expect((await run("create", "casey", "--confirm")).exitCode).toBe(0);
  expect(command).toHaveBeenLastCalledWith(
    "plugin.sync",
    { workspaceId: PLUGIN_HOME, decision: { type: "create", account } },
    undefined,
  );
});

it("reviews the actual Git path, quotes terminal controls and does not offer an apply command on conflict", async () => {
  const { personalSync, review, status, command } = fixture();
  const item = {
    id: "plugin",
    draftId,
    revision: 2,
    local: await source("// changed\u001b[31m\n"),
    remote: await source("// previous"),
    remoteKind: "file",
  };
  const compare = (action: string) =>
    personalSync.mockResolvedValueOnce(status).mockResolvedValueOnce({ ...review, items: [{ ...item, action }] });
  compare("push");
  const result = await human("review", draftId);
  expect(result.exitCode).toBe(0);
  expect(personalSync).toHaveBeenLastCalledWith(PLUGIN_HOME, { type: "compare", bindingId, drafts: [draftId] });
  expect(result.stdout).toContain("plugins/plugin.ts\n- // previous\n+ // changed\\u001b[31m");
  expect(result.stdout).not.toContain("\u001b");
  expect(result.stdout).toContain("sync apply psy-one --binding psr-one --confirm");
  compare("conflict");
  const conflict = await human("review", draftId);
  expect(conflict.stdout).toContain(`sync restore plugin ${commit}`);
  expect(conflict.stdout).not.toContain("sync apply");
  compare("removed");
  expect((await human("review", draftId)).stdout).not.toContain("sync apply");
  expect(command).not.toHaveBeenCalled();
});

it("pins history pagination and validates the restored version, binding and source before offering a copy", async () => {
  const { personalSync, review, status, command } = fixture();
  const answer = (data: unknown) => personalSync.mockResolvedValueOnce(status).mockResolvedValueOnce(data);
  answer({ type: "browse", commit: tip, cursor: { page: 2, tip }, entries: [], history: [{ commit }], more: true });
  const history = await human("history", "--tip", tip, "--page", "2");
  expect(history.stdout).toContain(`sync history ${commit}`);
  expect(history.stdout).toContain(`sync history --tip ${tip} --page 3`);
  expect(personalSync).toHaveBeenLastCalledWith(PLUGIN_HOME, { type: "browse", bindingId, cursor: { page: 2, tip } });
  const remote = await source("// hello");
  const item = { id: "plugin", remote, remoteKind: "directory", action: "copy" };
  const copy = { ...review, items: [item] };
  answer(copy);
  expect((await human("restore", "plugin", commit)).stdout).toContain("plugins/plugin/plugin.ts");
  expect(personalSync).toHaveBeenLastCalledWith(PLUGIN_HOME, { type: "restore", bindingId, id: "plugin", commit });
  for (const changed of [
    { bindingId: "other" },
    { commit: tip },
    { items: [{ ...item, id: "other" }] },
    { items: [{ ...item, remote: { ...remote, sourceDigest: "0".repeat(64) } }] },
  ]) {
    answer({ ...copy, ...changed });
    const result = await run("restore", "plugin", commit);
    expect(result.exitCode).toBe(5);
    expect(result.stdout).not.toContain(handle);
  }
  expect(command).not.toHaveBeenCalled();
});

it("demands one explicit confirmation, scopes each write and never retries an uncertain result", async () => {
  const { personalSync, command } = fixture();
  for (const args of [
    ["bind", "casey/private-plugins"],
    ["create", "casey"],
    ["apply", handle, "--binding", bindingId],
    ["stop", draftId, "--binding", bindingId],
    ["disconnect", "--binding", bindingId],
  ]) {
    for (const flags of [[], ["--confirm=false"], ["--confirm=maybe"], ["--confirm", "--confirm"]])
      expect((await run(...args, ...flags)).exitCode).toBe(2);
  }
  for (const args of [
    ["apply", handle, "--confirm"],
    ["repos", "--page", "0"],
    ["history", "--page", "2"],
    ["review", ...Array(9).fill("pd-test")],
    ["review", draftId, draftId],
  ]) {
    expect((await run(...args)).exitCode).toBe(2);
  }
  expect(command).not.toHaveBeenCalled();
  personalSync.mockClear();
  command.mockResolvedValueOnce({
    status: "rejected",
    commandId: "c-lost",
    error: { code: "outcome_unknown", message: "pending" },
  });
  const uncertain = await run("apply", handle, ...confirm, "--command-id", "c-lost");
  expect(uncertain.exitCode).toBe(6);
  expect(JSON.parse(uncertain.stdout).error.hint).toContain("receipt get c-lost");
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.sync",
    { workspaceId: PLUGIN_HOME, decision: { type: "apply", bindingId, handle } },
    "c-lost",
  );
  expect((await run("stop", draftId, ...confirm)).exitCode).toBe(0);
  expect(command).toHaveBeenLastCalledWith(
    "plugin.sync",
    { workspaceId: PLUGIN_HOME, decision: { type: "stop", bindingId, draftId } },
    undefined,
  );
  expect((await run("disconnect", ...confirm)).exitCode).toBe(0);
  expect(command).toHaveBeenLastCalledWith(
    "plugin.sync",
    { workspaceId: PLUGIN_HOME, decision: { type: "disconnect", bindingId } },
    undefined,
  );
  expect(personalSync).not.toHaveBeenCalled();
});

it("keeps an unsupported Host or an unbound account out of the sync flow", async () => {
  const { personalSync, command, capabilities, status } = fixture();
  capabilities.mockResolvedValueOnce({ features: [] });
  expect((await human("repos")).stderr).toContain("不支持个人同步");
  expect(personalSync).not.toHaveBeenCalled();
  personalSync.mockResolvedValueOnce({ ...status, binding: null });
  expect((await run("review", draftId)).exitCode).toBe(5);
  expect(personalSync).toHaveBeenCalledTimes(1);
  expect(command).not.toHaveBeenCalled();
});
