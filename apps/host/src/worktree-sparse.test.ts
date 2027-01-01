import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostClient } from "@ramulus/client";
import type { DeviceGrant } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allowsCommand } from "./connections/scope.ts";
import { createHost, type HostInstance } from "./host.ts";
import { createApp } from "./server.ts";
import { createControlledAdapter } from "./testing/controlled-adapter.ts";
import {
  applyDirtyChangesSnapshot,
  canAddDependencyLinks,
  captureDirtyChangesSnapshot,
  cleanSourceDirtyChanges,
} from "./workspace/worktree.ts";
import { worktreeDependencyPreparation } from "./workspace/worktree-prepare.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_AUTHOR_NAME: "Ramulus Sparse Test",
      GIT_AUTHOR_EMAIL: "sparse@ramulus.local",
      GIT_COMMITTER_NAME: "Ramulus Sparse Test",
      GIT_COMMITTER_EMAIL: "sparse@ramulus.local",
    },
    encoding: "utf8",
  });
}

async function setupSparseHost() {
  const root = mkdtempSync(join(tmpdir(), "ramulus-sparse-focus-"));
  const dataDir = join(root, "data");
  const home = join(root, "home");
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "commit.gpgsign", "false"]);
  writeFileSync(join(repoDir, ".gitignore"), "**/.env.local\n", "utf8");
  mkdirSync(join(repoDir, "packages", "ui"), { recursive: true });
  mkdirSync(join(repoDir, "services", "api"), { recursive: true });
  mkdirSync(join(repoDir, "scripts"), { recursive: true });
  writeFileSync(join(repoDir, "packages", "ui", "index.ts"), "export const ui = true;\n", "utf8");
  writeFileSync(join(repoDir, "services", "api", "index.ts"), "export const api = true;\n", "utf8");
  writeFileSync(join(repoDir, "scripts", "check.mjs"), "console.log('check');\n", "utf8");
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "seed sparse checkout"]);

  const adapter = createControlledAdapter();
  const host: HostInstance = createHost(
    {
      host: "127.0.0.1",
      port: 0,
      hostName: "sparse-test-host",
      dataDir,
      home,
      personalDir: join(home, "personal"),
      webDist: null,
    },
    { adapters: [adapter], probeOnStart: false, routes: [{ kind: "lan", origin: "http://127.0.0.1:4317" }] },
  );
  await host.executors.refresh();
  const app = createApp(host);
  const client = createHostClient({
    baseUrl: "http://127.0.0.1:4317",
    token: host.token,
    fetch: (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      return Promise.resolve(app.fetch(request, { incoming: { socket: { remoteAddress: "127.0.0.1" } } }));
    },
  });
  cleanups.push(async () => {
    await host.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  const workspace = await client.command("workspace.add", { projectId: null, path: repoDir, name: "sparse-repo" });
  expect(workspace.status, workspace.error?.message).toBe("accepted");
  return { client, host, app, adapter, repoDir, root, workspaceId: workspace.result!.workspaceId! };
}

describe("sparse Worktree Host workflow", () => {
  it("refreshes only the requested origin branch before creation and refuses stale or unreachable bases", async () => {
    const { client, workspaceId, repoDir, root, host } = await setupSparseHost();
    const remote = join(root, "upstream");
    git(root, ["clone", "-q", repoDir, remote]);
    git(repoDir, ["remote", "add", "origin", remote]);
    git(repoDir, ["fetch", "-q", "origin"]);
    const old = git(repoDir, ["rev-parse", "HEAD"]).trim();
    const fetchHead = readFileSync(join(repoDir, ".git/FETCH_HEAD"), "utf8");
    git(repoDir, ["switch", "-qc", "local-work"]);
    git(repoDir, ["remote", "set-head", "origin", "main"]);
    git(repoDir, ["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
    git(repoDir, ["branch", "-m", "main", "previous"]);
    expect((await client.gitBranches!(workspaceId)).defaultBranch).toBe("main");
    git(repoDir, ["branch", "-m", "previous", "main"]);
    writeFileSync(join(repoDir, "unfinished.txt"), "in progress");
    git(remote, ["commit", "-q", "--allow-empty", "-m", "new tip"]);
    git(remote, ["branch", "unrelated"]);
    git(remote, ["tag", "unrelated-tag"]);
    const tip = git(remote, ["rev-parse", "HEAD"]).trim();
    const request = {
      sourceWorkspaceId: workspaceId,
      branch: "feat/fresh",
      baseRef: "origin/main",
      refreshBase: true,
      createBranch: true,
      projectId: null,
      grantToCaller: false,
      name: null,
      path: join(root, "fresh"),
      runBootstrap: false,
    };
    const dispatch: DeviceGrant = {
      id: "peer",
      name: "Dispatch",
      scope: "selected_workspaces",
      workspaceIds: [workspaceId],
      capabilities: ["dispatch"],
      devicePublicKey: "test",
      paths: ["lan"],
      expiresAt: Date.now() + 60_000,
      revokedAt: null,
    };
    const peerCommand = { ...request, type: "worktree.create" as const, path: null, commandId: "c-peer-worktree" };
    expect(allowsCommand(host, dispatch, { ...peerCommand, refreshBase: false })).toBe(true);
    expect(allowsCommand(host, dispatch, peerCommand)).toBe(false);
    expect(allowsCommand(host, { ...dispatch, capabilities: ["operate"] }, peerCommand)).toBe(true);
    const stale = await client.command("worktree.create", {
      ...request,
      expectedSparseCommit: old,
      sparsePaths: ["packages/ui"],
    });
    expect(stale.error?.code).toBe("sparse_ref_changed");
    expect(git(repoDir, ["rev-parse", "origin/main"]).trim()).toBe(tip);
    expect(existsSync(request.path)).toBe(false);
    expect(git(repoDir, ["branch", "--list", request.branch])).toBe("");
    const created = await client.command("worktree.create", request);
    expect(created.status, created.error?.message).toBe("accepted");
    expect(git(request.path, ["rev-parse", "HEAD"]).trim()).toBe(tip);
    expect(git(repoDir, ["rev-parse", "main"]).trim()).toBe(old);
    expect(git(repoDir, ["branch", "--show-current"]).trim()).toBe("local-work");
    expect(readFileSync(join(repoDir, "unfinished.txt"), "utf8")).toBe("in progress");
    expect(git(repoDir, ["branch", "-r", "--list", "origin/unrelated"])).toBe("");
    expect(git(repoDir, ["tag", "-l", "unrelated-tag"])).toBe("");
    expect(readFileSync(join(repoDir, ".git/FETCH_HEAD"), "utf8")).toBe(fetchHead);
    git(repoDir, ["remote", "set-url", "origin", join(root, "offline")]);
    const retry = { ...request, branch: "feat/offline", path: join(root, "offline-checkout") };
    const failed = await client.command("worktree.create", retry);
    expect(failed.error?.code).toBe("worktree_base_fetch_failed");
    expect(failed.error?.message).not.toContain(root);
    expect(existsSync(retry.path)).toBe(false);
    expect(git(repoDir, ["branch", "--list", retry.branch])).toBe("");
    for (const baseRef of ["origin/main:refs/heads/local-work", "origin/*", "origin/HEAD", "main"]) {
      expect((await client.command("worktree.create", { ...retry, baseRef })).error?.code).toBe("invalid");
    }
    const local = await client.command("worktree.create", { ...retry, baseRef: "main", refreshBase: false });
    expect(local.status, local.error?.message).toBe("accepted");
    expect(git(retry.path, ["rev-parse", "HEAD"]).trim()).toBe(old);
  }, 60_000);

  it("checks only local workspace edges, detects foreign links and blocks a drifted install", async () => {
    const { client, workspaceId, repoDir, root } = await setupSparseHost();
    const check = () => client.worktreeDependencies!(workspaceId, ["@test/ui"]);
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "root", packageManager: "pnpm@10.28.1" }));
    writeFileSync(join(repoDir, "pnpm-workspace.yaml"), "packages: ['packages/*','services/*']\n");
    writeFileSync(join(repoDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(
      join(repoDir, "packages/ui/package.json"),
      JSON.stringify({
        name: "@test/ui",
        dependencies: { "@local/alias": "workspace:@test/api@*", external: "1.2.3" },
      }),
    );
    writeFileSync(join(repoDir, "services/api/package.json"), JSON.stringify({ name: "@test/api" }));
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-qm", "pnpm fixture"]);
    const plan = await client.workspaceSparsePlan!(workspaceId, { packages: ["@test/ui"], paths: ["scripts"] });
    expect(plan.install?.command).toBe(
      'pnpm --filter "{packages/ui}..." --fail-if-no-match install --frozen-lockfile --prefer-offline',
    );
    expect(plan.install?.lockfileBlob).toBe(git(repoDir, ["rev-parse", "HEAD:pnpm-lock.yaml"]).trim());
    expect(await check()).toMatchObject({
      status: "missing_links",
      paths: ["packages/ui", "services/api"],
      checkedLinks: 1,
      issues: [{ kind: "missing_link", path: "packages/ui/node_modules/@local/alias", expected: "services/api" }],
    });
    const modules = join(repoDir, "packages/ui/node_modules");
    const scope = join(modules, "@local");
    const link = join(scope, "alias");
    const foreign = join(root, "foreign");
    const directoryLink = (to: string, from: string) =>
      symlinkSync(to, from, process.platform === "win32" ? "junction" : "dir");
    mkdirSync(foreign);
    mkdirSync(scope, { recursive: true });
    directoryLink(foreign, join(modules, "external"));
    directoryLink(foreign, link);
    const wrong = await check();
    expect(wrong).toMatchObject({ status: "blocked", issues: [{ kind: "wrong_link" }] });
    expect(wrong.install).toBeUndefined();
    expect(JSON.stringify(wrong)).not.toContain(foreign);
    const input = { workspaceId, packages: ["@test/ui"], commit: plan.commit, offline: true, ignoreScripts: true };
    expect((await client.command("worktree.deps.install", input)).error?.code).toBe("dependency_install_blocked");
    rmSync(link);
    directoryLink(join(repoDir, "services/api"), link);
    expect(await check()).toMatchObject({ status: "links_verified", checkedLinks: 1, issues: [] });
    const repaired = await client.command("worktree.deps.install", { ...input, onlyIfMissing: true });
    expect(repaired.result).toEqual({ workspaceId, commit: plan.commit, status: "links_verified" });
    rmSync(scope, { recursive: true });
    directoryLink(foreign, scope);
    expect(await check()).toMatchObject({
      status: "blocked",
      issues: [{ kind: "unsafe_path", path: "packages/ui/node_modules/@local" }],
    });
    rmSync(modules, { recursive: true });
    directoryLink(foreign, modules);
    expect(await check()).toMatchObject({
      status: "blocked",
      issues: [{ kind: "unsafe_path", path: "packages/ui/node_modules" }],
    });
    rmSync(modules);
    writeFileSync(join(repoDir, "pnpm-lock.yaml"), "local edits");
    expect(await check()).toMatchObject({
      status: "blocked",
      issues: [{ kind: "changed_input", path: "pnpm-lock.yaml" }],
    });
    expect((await client.command("worktree.deps.install", input)).error?.code).toBe("dependency_install_blocked");
    git(repoDir, ["restore", "pnpm-lock.yaml"]);
    git(repoDir, ["sparse-checkout", "set", "--cone", "--sparse-index", "packages/ui"]);
    expect(await check()).toMatchObject({ status: "blocked", issues: [{ kind: "missing_input" }] });
  }, 120_000);

  it("protects tracked, staged, deleted and non-ignored dependency paths even in a nested package", async () => {
    const { repoDir } = await setupSparseHost();
    const links = [{ importer: "packages/ui", name: "@test/api" }];
    const path = "packages/ui/node_modules/@test/api";
    let commit = git(repoDir, ["rev-parse", "HEAD"]).trim();
    const allowed = () => canAddDependencyLinks(repoDir, commit, links);
    writeFileSync(join(repoDir, ".gitignore"), "!packages/ui/node_modules/\n!packages/ui/node_modules/**\n");
    expect(await allowed()).toBe(false);
    writeFileSync(join(repoDir, ".gitignore"), "node_modules/\n");
    expect(await allowed()).toBe(true);
    mkdirSync(join(repoDir, "packages/ui/node_modules/@test"), { recursive: true });
    writeFileSync(join(repoDir, path), "local");
    git(repoDir, ["add", "-f", path]);
    rmSync(join(repoDir, path));
    expect(await allowed()).toBe(false);
    git(repoDir, ["commit", "-qm", "track a dependency"]);
    git(repoDir, ["rm", "--cached", path]);
    expect(await allowed()).toBe(false);
    commit = git(repoDir, ["rev-parse", "HEAD"]).trim();
    expect(await allowed()).toBe(false);
  }, 60_000);

  it("prepares a linked Worktree once, fences competing writes and checks the result before reuse", async () => {
    const { client, host, workspaceId, repoDir, root, adapter, app } = await setupSparseHost();
    writeFileSync(join(repoDir, ".gitignore"), "node_modules/\n");
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "root", packageManager: "pnpm@10.28.1" }));
    writeFileSync(join(repoDir, ".npmrc"), "engine-strict=true\n");
    writeFileSync(join(repoDir, "pnpm-workspace.yaml"), "packages: ['packages/*','services/*']\n");
    writeFileSync(
      join(repoDir, "pnpm-lock.yaml"),
      [
        "lockfileVersion: '9.0'",
        "importers:",
        "  .: {}",
        "  services/api: {}",
        "  packages/ui:",
        "    dependencies:",
        "      api:",
        "        specifier: workspace:*",
        "        version: link:../../services/api",
      ].join("\n"),
    );
    writeFileSync(
      join(repoDir, "packages/ui/package.json"),
      JSON.stringify({ name: "ui", dependencies: { api: "workspace:*" } }),
    );
    writeFileSync(join(repoDir, "services/api/package.json"), JSON.stringify({ name: "api" }));
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-qm", "add a linked pnpm package"]);
    const commit = git(repoDir, ["rev-parse", "HEAD"]).trim();
    const path = join(root, "auto");
    const created = await client.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "test/auto",
      createBranch: true,
      path,
      projectId: null,
      baseRef: "main",
      name: null,
      grantToCaller: true,
      runBootstrap: false,
      sparsePackages: ["ui"],
    });
    expect(created.status, created.error?.message).toBe("accepted");
    const id = created.result!.workspaceId!;
    const writer = await client.command("agent.create", {
      workspaceId: id,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Test",
      mentions: [],
    });
    const agent = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      agentToken: host.agentAccess.envForAgent(writer.result!.agentId!)!.RAMULUS_AGENT_TOKEN!,
      fetch: (input, init) =>
        Promise.resolve(app.fetch(new Request(input, init), { incoming: { socket: { remoteAddress: "127.0.0.1" } } })),
    });
    const input = { workspaceId: id, packages: ["ui"], commit };
    const prepare = (key?: string) => agent.command("worktree.deps.prepare", input, key);
    const before = await client.worktreeBootstrap!(id);
    const launch = vi.spyOn(host.terminals, "create");
    const run = vi.spyOn(worktreeDependencyPreparation, "prepareFromStore").mockResolvedValue("prepared");
    try {
      expect((await client.command("worktree.deps.prepare", { ...input, workspaceId })).result).toMatchObject({
        status: "review_required",
        reason: "primary_checkout",
      });
      expect((await agent.command("worktree.deps.prepare", { ...input, commit: "a".repeat(40) })).error?.code).toBe(
        "dependency_revision_changed",
      );
      await expect(
        host.worktrees.installDependencies(
          { type: "worktree.deps.prepare", commandId: "c-expired", ...input },
          () => false,
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      const hook = join(path, ".pnpmfile.mjs");
      writeFileSync(hook, "throw new Error()");
      expect((await prepare()).result).toMatchObject({ status: "review_required", reason: "custom_config" });
      rmSync(hook);
      expect(run).not.toHaveBeenCalled();
      expect((await prepare()).result).toMatchObject({ status: "review_required", reason: "verification_failed" });
      run.mockResolvedValueOnce("cache_miss");
      expect((await prepare()).result).toMatchObject({ status: "review_required", reason: "cache_miss" });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const modules = join(path, "packages/ui/node_modules");
      run.mockImplementationOnce(async () => {
        await gate;
        mkdirSync(modules);
        symlinkSync(
          join(path, "services/api"),
          join(modules, "api"),
          process.platform === "win32" ? "junction" : "dir",
        );
        return "prepared";
      });
      const first = prepare("c-auto-start");
      try {
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3), { timeout: 15_000 });
        await expect(
          host.worktrees.installDependencies({
            ...input,
            type: "worktree.deps.install",
            commandId: "c-compete",
            ignoreScripts: false,
            offline: false,
          }),
        ).rejects.toMatchObject({ code: "dependency_install_active" });
      } finally {
        release();
      }
      const done = await first;
      expect(done.result).toEqual({ workspaceId: id, commit, status: "prepared" });
      expect(await prepare("c-auto-start")).toEqual(done);
      expect((await prepare()).result).toEqual({ workspaceId: id, commit, status: "reused" });
      rmSync(join(modules, "api"));
      writeFileSync(join(modules, "local"), "keep");
      expect((await prepare()).result).toMatchObject({ status: "review_required", reason: "existing_modules" });
      mkdirSync(join(path, "node_modules/.pnpm"), { recursive: true });
      writeFileSync(join(path, "node_modules/.pnpm/lock.yaml"), readFileSync(join(path, "pnpm-lock.yaml")));
      writeFileSync(
        join(path, "node_modules/.modules.yaml"),
        JSON.stringify({
          layoutVersion: 5,
          nodeLinker: "isolated",
          packageManager: "pnpm@10.28.1",
          virtualStoreDir: ".pnpm",
        }),
      );
      await expect(
        host.worktrees.installDependencies(
          { type: "worktree.deps.prepare", commandId: "c-expired-repair", ...input },
          () => false,
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect(existsSync(join(modules, "api"))).toBe(false);
      const repaired = await prepare("c-repair");
      expect(repaired.result).toEqual({ workspaceId: id, commit, status: "prepared", repairedLinks: "1" });
      expect((await prepare()).result).toEqual({ workspaceId: id, commit, status: "reused" });
      rmSync(join(modules, "api"));
      expect(await prepare("c-repair")).toEqual(repaired);
      expect(existsSync(join(modules, "api"))).toBe(false);
      expect(readFileSync(join(modules, "local"), "utf8")).toBe("keep");
      expect(run).toHaveBeenCalledTimes(3);
      expect(launch).not.toHaveBeenCalled();
      expect(await client.worktreeBootstrap!(id)).toEqual(before);
    } finally {
      run.mockRestore();
      launch.mockRestore();
      (await adapter.waitForSend(1)).emit({ type: "turn.done", status: "completed", message: null });
    }
  }, 60_000);

  it("starts a scoped install once with no workspace or project trust mutation", async () => {
    const { client, host, workspaceId, repoDir } = await setupSparseHost();
    writeFileSync(join(repoDir, "pnpm-workspace.yaml"), "packages: ['packages/*']\n");
    writeFileSync(join(repoDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(join(repoDir, "packages/ui/package.json"), JSON.stringify({ name: "@test/ui" }));
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-qm", "add pnpm project"]);
    const check = await client.worktreeDependencies!(workspaceId, ["packages/ui"]);
    expect(check.status).toBe("no_local_links");
    const input = { workspaceId, packages: ["packages/ui"], commit: check.commit, offline: true, ignoreScripts: true };
    const projectId = host.repo.workspace(workspaceId)!.projectId;
    const initial = await client.worktreeBootstrap!(workspaceId);
    const settings = () => [
      host.repo.workspace(workspaceId)?.worktreeBootstrap,
      host.repo.project(projectId)?.worktreeBootstrap,
    ];
    const before = settings();
    const create = vi
      .spyOn(host.terminals, "create")
      .mockResolvedValue({ id: "term-deps" } as Awaited<ReturnType<typeof host.terminals.create>>);
    const stale = await client.command("worktree.deps.install", { ...input, commit: "b".repeat(40) });
    expect(stale.error?.code).toBe("dependency_revision_changed");
    expect(create).not.toHaveBeenCalled();
    const run = () => client.command("worktree.deps.install", input, "c-scoped-install");
    const started = await run();
    expect(started.result, started.error?.message).toMatchObject({
      status: "started",
      terminalId: "term-deps",
      command: `${check.install!.command} --offline --ignore-scripts`,
    });
    expect(await run()).toEqual(started);
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0]?.[1]).toBe(repoDir);
    expect(create.mock.calls[0]?.[2].command).toContain(started.result!.command!);
    expect(create.mock.calls[0]?.[2].purpose).toBe("worktree-deps");
    const listing = vi.spyOn(host.terminals, "list").mockReturnValue([
      {
        id: "term-deps",
        workspaceId,
        name: "renamed",
        purpose: "worktree-deps",
        running: true,
        title: "test",
        exitCode: null,
      },
    ]);
    const add = { workspaceId, paths: ["scripts"] };
    expect((await client.command("worktree.sparse.add", add)).error?.code).toBe("dependency_install_active");
    expect((await client.command("worktree.deps.install", input)).error?.code).toBe("dependency_install_active");
    expect(
      (await client.command("worktree.deps.prepare", { workspaceId, packages: input.packages, commit: check.commit }))
        .error?.code,
    ).toBe("dependency_install_active");
    listing.mockRestore();
    create.mockRejectedValueOnce(new Error("lost acknowledgement"));
    const unknown = await client.command("worktree.deps.install", input, "c-install-lost");
    expect(unknown.error?.code).toBe("outcome_unknown");
    expect(await client.command("worktree.deps.install", input, "c-install-lost")).toEqual(unknown);
    expect(create).toHaveBeenCalledTimes(2);
    expect(settings()).toEqual(before);
    expect(await client.worktreeBootstrap!(workspaceId)).toEqual(initial);
  }, 120_000);

  it("checks both sides of a rename and all untracked files before copying into a cone", async () => {
    const { client, repoDir, root, workspaceId } = await setupSparseHost();
    const path = join(root, "scoped");
    const branch = "feat/scoped";
    const create = (carryChanges: "copy" | "move", includeUntracked = true) =>
      client.command("worktree.create", {
        sourceWorkspaceId: workspaceId,
        branch,
        path,
        createBranch: true,
        baseRef: "main",
        name: null,
        projectId: null,
        grantToCaller: true,
        runBootstrap: false,
        carryChanges,
        includeUntracked,
        sparsePaths: ["packages/ui"],
      });
    const outside = join(repoDir, "services/api");
    writeFileSync(join(outside, ".env.local"), "private");
    git(repoDir, ["mv", "services/api/index.ts", "packages/ui/moved.ts"]);
    const before = git(repoDir, ["diff", "--cached", "--binary"]);
    const denied = await create("move");
    expect(denied.error?.code, denied.error?.message).toBe("sparse_carry_outside_scope");
    expect(denied.error?.message).toContain("services/api/index.ts");
    expect(git(repoDir, ["diff", "--cached", "--binary"])).toBe(before);
    expect(existsSync(path)).toBe(false);
    expect(git(repoDir, ["branch", "--list", branch])).toBe("");
    git(repoDir, ["mv", "packages/ui/moved.ts", "services/api/index.ts"]);
    writeFileSync(join(outside, "index.ts"), "edited\n");
    expect((await create("copy")).error?.code).toBe("sparse_carry_outside_scope");
    expect(readFileSync(join(outside, "index.ts"), "utf8")).toBe("edited\n");
    git(repoDir, ["restore", "services/api/index.ts"]);
    writeFileSync(join(outside, "note"), "keep");
    expect((await create("move")).error?.code).toBe("sparse_carry_outside_scope");
    expect(existsSync(path)).toBe(false);
    writeFileSync(join(repoDir, "packages/ui/index.ts"), "inside\n");
    const moved = await create("move", false);
    expect(moved.status, moved.error?.message).toBe("accepted");
    expect(moved.result?.sourceCleanupWarning).toBeUndefined();
    expect(readFileSync(join(path, "packages/ui/index.ts"), "utf8")).toBe("inside\n");
    expect(existsSync(join(path, "services"))).toBe(false);
    expect(readFileSync(join(outside, "note"), "utf8")).toBe("keep");
    expect(readFileSync(join(outside, ".env.local"), "utf8")).toBe("private");
  }, 120_000);

  it("preserves edits made during a long checkout and reports incomplete move cleanup", async () => {
    const { repoDir, root } = await setupSparseHost();
    const target = join(root, "alternate");
    git(repoDir, ["worktree", "add", "-q", "--detach", target]);
    const sourceFile = join(repoDir, "packages/ui/index.ts");
    const concurrentFile = join(repoDir, "services/api/index.ts");
    const note = join(repoDir, "note");
    writeFileSync(sourceFile, "copied\n");
    git(repoDir, ["add", "packages/ui/index.ts"]);
    writeFileSync(note, "first version");
    const captured = await captureDirtyChangesSnapshot(repoDir);
    await applyDirtyChangesSnapshot(target, captured);
    writeFileSync(concurrentFile, "later edit\n");
    writeFileSync(note, "second version");
    const cleanup = await cleanSourceDirtyChanges(repoDir, captured, target);
    expect(cleanup.cleaned).toBe(false);
    expect(cleanup.warning).toBeTruthy();
    expect(git(repoDir, ["show", ":packages/ui/index.ts"])).toBe("copied\n");
    expect(readFileSync(concurrentFile, "utf8")).toBe("later edit\n");
    git(repoDir, ["restore", "services/api/index.ts"]);
    expect((await cleanSourceDirtyChanges(repoDir, captured, target)).warning).toContain("note");
    expect(readFileSync(note, "utf8")).toBe("second version");
    expect(readFileSync(join(target, "note"), "utf8")).toBe("first version");
  }, 120_000);

  it("keeps a half-created checkout fenced until its index is populated", async () => {
    const { client, host, repoDir, root, workspaceId } = await setupSparseHost();
    const path = join(root, "partial");
    const branch = "feat/partial";
    host.repo.write(() => {
      host.worktrees.prepareWorktreeCreate({
        type: "worktree.create",
        commandId: "c-partial",
        sourceWorkspaceId: workspaceId,
        branch,
        createBranch: true,
        baseRef: "main",
        path,
        name: null,
        projectId: null,
        grantToCaller: true,
        runBootstrap: false,
        sparsePaths: ["packages/ui"],
      });
    });
    const op = host.repo.worktreeOps().find((entry) => entry.commandId === "c-partial")!;
    const commit = git(repoDir, ["rev-parse", "HEAD"]).trim();
    host.repo.write(() => host.repo.saveWorktreeOp({ ...op, sparseCommit: commit }));
    git(repoDir, ["worktree", "add", "-q", "--no-checkout", "-b", branch, path]);
    git(path, ["sparse-checkout", "set", "--cone", "--sparse-index", "packages/ui"]);
    git(path, ["read-tree", "--empty"]);
    expect(host.worktrees.recover()).toBe(1);
    const reconcile = () => client.command("worktree.reconcile", { operationId: op.id });
    const failed = await reconcile();
    expect(failed.error?.code, failed.error?.message).toBe("sparse_checkout_incomplete");
    expect(host.repo.worktreeOp(op.id)?.status).toBe("unknown");
    expect(host.repo.workspaces().some((ws) => ws.path === path)).toBe(false);
    git(path, ["read-tree", "-mu", "HEAD"]);
    const recovered = await reconcile();
    expect(recovered.result?.sparseOutcome, recovered.error?.message).toBe("applied");
    expect(host.repo.workspace(recovered.result!.workspaceId!)?.path).toBe(path);
    expect(existsSync(join(path, "packages/ui/index.ts"))).toBe(true);
  }, 120_000);

  it("lets a writable Agent refresh the default branch and recover one excluded file with its own token", async () => {
    const { client, repoDir, root, host, app, adapter, workspaceId } = await setupSparseHost();
    const remote = join(root, "remote");
    git(root, ["clone", "-q", repoDir, remote]);
    git(repoDir, ["remote", "add", "origin", remote]);
    git(repoDir, ["fetch", "-q", "origin"]);
    git(repoDir, ["remote", "set-head", "origin", "main"]);
    git(remote, ["commit", "-q", "--allow-empty", "-m", "new tip"]);
    const writer = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Check a fixture",
      mentions: [],
    });
    const agentId = writer.result!.agentId!;
    const agent = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      agentToken: host.agentAccess.envForAgent(agentId)!.RAMULUS_AGENT_TOKEN!,
      fetch: (input, init) =>
        Promise.resolve(app.fetch(new Request(input, init), { incoming: { socket: { remoteAddress: "127.0.0.1" } } })),
    });
    expect((await agent.gitBranches!(workspaceId)).defaultBranch).toBe("main");
    const created = await agent.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "test/agent",
      baseRef: "origin/main",
      refreshBase: true,
      createBranch: true,
      path: null,
      projectId: null,
      name: null,
      grantToCaller: true,
      runBootstrap: false,
      sparsePaths: ["packages/ui"],
    });
    expect(created.status, created.error?.message).toBe("accepted");
    const id = created.result!.workspaceId!;
    const path = host.repo.workspace(id)!.path;
    expect(git(path, ["rev-parse", "HEAD"])).toBe(git(remote, ["rev-parse", "HEAD"]));
    const file = "scripts/check.mjs";
    const before = await agent.workspaceSparseFile!(id, file);
    if (before.status !== "excluded") throw new Error(before.status);
    const review = { file, commit: before.commit, currentPaths: before.currentPaths };
    const added = await agent.command("worktree.sparse.add", { workspaceId: id, paths: [], review });
    expect(added.result).toMatchObject({ workspaceId: id, checkedFile: file });
    expect((await agent.workspaceSparseFile!(id, file)).status).toBe("present");
    expect(existsSync(join(path, "services"))).toBe(false);
    await expect(
      agent.command("worktree.deps.install", {
        workspaceId: id,
        packages: ["packages/ui"],
        commit: before.commit,
        offline: true,
        ignoreScripts: true,
      }),
    ).rejects.toMatchObject({ status: 403 });
    (await adapter.waitForSend(1)).emit({ type: "turn.done", status: "completed", message: null });
  });

  it("allows read-only inspection but rejects scope writes and retries a failed gated checkout in isolation", async () => {
    const { client, repoDir, host, app, adapter, workspaceId } = await setupSparseHost();
    const observer = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "read-only",
      parentId: null,
      text: "Review",
      mentions: [],
    });
    const agentId = observer.result!.agentId!;
    const observerClient = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      agentToken: host.agentAccess.envForAgent(agentId)!.RAMULUS_AGENT_TOKEN!,
      fetch: (input, init) =>
        Promise.resolve(app.fetch(new Request(input, init), { incoming: { socket: { remoteAddress: "127.0.0.1" } } })),
    });
    expect((await observerClient.workspaceSparseCheckout!(workspaceId)).mode).toBe("full");
    await expect(
      observerClient.command("worktree.create", {
        sourceWorkspaceId: workspaceId,
        branch: "blocked",
        createBranch: true,
        baseRef: "origin/main",
        refreshBase: true,
        path: null,
        projectId: null,
        name: null,
        grantToCaller: true,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      observerClient.command("worktree.sparse.add", {
        workspaceId,
        paths: [],
        review: { file: "scripts/check.mjs", currentPaths: [], commit: "a".repeat(40) },
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      observerClient.command("worktree.deps.prepare", {
        workspaceId,
        packages: ["packages/ui"],
        commit: "a".repeat(40),
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      observerClient.command("worktree.deps.install", {
        workspaceId,
        packages: ["packages/ui"],
        commit: "a".repeat(40),
        offline: true,
        ignoreScripts: true,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      observerClient.command("worktree.sparse.set", { workspaceId, mode: "sparse", paths: ["scripts"] }),
    ).rejects.toMatchObject({ status: 403 });
    expect(host.repo.worktreeOps()).toHaveLength(0);
    (await adapter.waitForSend(1)).emit({ type: "turn.done", status: "completed", message: null });
    const task = await client.command("agent.delegate", {
      targetWorkspaceId: workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "human",
      title: "Isolated task",
      createWorktree: {
        sourceWorkspaceId: workspaceId,
        branch: "feat/retry",
        createBranch: true,
        sparsePackages: ["@test/ui"],
        sparsePaths: ["scripts"],
        runBootstrap: false,
      },
      context: {
        objective: "Test the UI",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      mentions: [],
    });
    expect(task.status, task.error?.message).toBe("accepted");
    const assignmentId = task.result!.assignmentId!;
    const grant: DeviceGrant = {
      id: "device",
      name: "Scoped device",
      scope: "selected_workspaces",
      workspaceIds: [workspaceId],
      capabilities: ["operate"],
      devicePublicKey: "test",
      paths: ["lan"],
      expiresAt: Date.now() + 60_000,
      revokedAt: null,
    };
    const update = (path: string | null) =>
      allowsCommand(host, grant, {
        type: "assignment.update",
        commandId: "c-update",
        assignmentId,
        createWorktree: { branch: "feat/new", path, sparsePaths: ["packages/ui"] },
      });
    expect(update(null)).toBe(true);
    expect(update(join(repoDir, "custom"))).toBe(false);
    const failed = await client.command("assignment.approve", { assignmentId });
    expect(failed.error?.code, failed.error?.message).toBe("sparse_package_unresolved");
    expect(host.repo.assignment(assignmentId)).toMatchObject({
      status: "failed",
      toAgent: null,
      pendingCreateWorktree: { sparsePackages: ["@test/ui"] },
    });
    writeFileSync(join(repoDir, "packages/ui/package.json"), JSON.stringify({ name: "@test/ui" }));
    git(repoDir, ["add", "packages/ui/package.json"]);
    git(repoDir, ["commit", "-qm", "make the package available"]);
    const retried = await client.command("assignment.retry", { assignmentId });
    expect(retried.status, retried.error?.message).toBe("accepted");
    const child = host.repo.agent(retried.result!.agentId!)!;
    expect(child.workspaceId).not.toBe(workspaceId);
    expect((await client.workspaceSparseCheckout!(child.workspaceId)).paths).toEqual(["packages/ui", "scripts"]);
    expect(host.repo.assignment(assignmentId)?.pendingCreateWorktree).toBeNull();
    (await adapter.waitForSend(2)).emit({ type: "turn.done", status: "completed", message: null });
  }, 120_000);

  it("plans from a different commit, creates only the local closure, and expands from a sparse index", async () => {
    const { client, host, repoDir, workspaceId } = await setupSparseHost();
    git(repoDir, ["switch", "-qc", "packages"]);
    const manifest = (path: string, data: unknown) => {
      mkdirSync(join(repoDir, path), { recursive: true });
      writeFileSync(join(repoDir, path, "package.json"), JSON.stringify(data));
    };
    manifest(".", { name: "root", devDependencies: { build: "workspace:*" } });
    manifest("tools/build", { name: "build" });
    manifest("packages/ui", {
      name: "@example/ui",
      dependencies: { alias: "workspace:@example/core@^", external: "^1.0.0" },
    });
    manifest("packages/core", { name: "@example/core", devDependencies: { locale: "file:../语言, data" } });
    manifest("packages/语言, data", { name: "locale", peerDependencies: { "@example/ui": "workspace:*" } });
    manifest("services/api", { name: "api", optionalDependencies: { core: "link:../../packages/core" } });
    manifest("broken", { name: "broken", dependencies: { missing: "workspace:*" } });
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-qm", "workspace manifests"]);
    const commit = git(repoDir, ["rev-parse", "HEAD"]).trim();
    git(repoDir, ["switch", "-q", "main"]);
    manifest("packages/ui", { name: "uncommitted", dependencies: { fake: "workspace:*" } });
    git(repoDir, ["add", "packages/ui/package.json"]);
    const before = git(repoDir, ["status", "--porcelain"]);
    const choices = await client.workspaceSparseChoices!(workspaceId, "packages");
    expect(choices.commit).toBe(commit);
    expect(choices.packages).toContainEqual({ path: "packages/ui", name: "@example/ui" });
    expect(choices.packages.some((item) => item.name === "uncommitted" || item.path === ".")).toBe(false);
    expect(choices.directories).toContain("scripts");
    expect((await client.workspaceSparseChoices!(workspaceId, "main")).packages).toEqual([]);
    const plan = await client.workspaceSparsePlan!(workspaceId, {
      packages: ["@example/ui", "./packages/ui"],
      paths: ["scripts"],
      ref: "packages",
    });
    expect(plan).toEqual({
      commit,
      targets: ["packages/ui"],
      dependencies: ["packages/core", "packages/语言, data", "tools/build"],
      paths: ["packages/ui", "packages/core", "packages/语言, data", "tools/build", "scripts"],
    });
    const direct = await client.workspaceSparsePlan!(workspaceId, {
      packages: [],
      paths: ["tools/build"],
      ref: "packages",
    });
    expect(direct).toEqual({ commit, paths: ["tools/build"], targets: [], dependencies: [] });
    await expect(client.workspaceSparsePlan!(workspaceId, { packages: [] })).rejects.toMatchObject({ status: 400 });
    expect(host.repo.worktreeOps()).toEqual([]);
    const input = {
      sourceWorkspaceId: workspaceId,
      branch: "feat/pkg",
      baseRef: "packages",
      createBranch: true,
      path: null,
      name: null,
      projectId: null,
      grantToCaller: true,
      runBootstrap: false,
    };
    const changed = await client.command("worktree.create", {
      ...input,
      sparsePackages: ["packages/ui"],
      expectedSparseCommit: "0".repeat(40),
    });
    expect(changed.error?.code).toBe("sparse_ref_changed");
    expect(git(repoDir, ["branch", "--list", "feat/pkg"])).toBe("");
    for (const [selection, code] of [
      [{ sparsePackages: ["broken"] }, "sparse_package_unresolved"],
      [{ sparsePaths: ["services/missing"] }, "sparse_directory_not_found"],
      [{ sparsePaths: ["packages/ui/index.ts"] }, "sparse_directory_not_found"],
    ] as const) {
      const failed = await client.command("worktree.create", {
        ...input,
        ...("sparsePackages" in selection
          ? { sparsePackages: [...selection.sparsePackages] }
          : { sparsePaths: [...selection.sparsePaths] }),
      });
      expect(failed.error?.code, failed.error?.message).toBe(code);
      expect(git(repoDir, ["branch", "--list", "feat/pkg"])).toBe("");
    }
    const created = await client.command("worktree.create", {
      ...input,
      sparsePackages: ["@example/ui"],
      sparsePaths: ["scripts"],
      expectedSparseCommit: choices.commit,
    });
    expect(created.status, created.error?.message).toBe("accepted");
    const path = created.result!.path!;
    const id = created.result!.workspaceId!;
    expect(git(path, ["rev-parse", "HEAD"]).trim()).toBe(commit);
    expect(git(path, ["status", "--porcelain"])).toBe("");
    for (const dir of plan.paths) expect(existsSync(join(path, dir)), dir).toBe(true);
    expect(existsSync(join(path, "services"))).toBe(false);
    expect(existsSync(join(path, "broken"))).toBe(false);
    expect(host.repo.worktreeOp(created.result!.operationId!)?.sparseCheckout?.paths).toContain("packages/语言, data");
    const add = await client.command("worktree.sparse.add", { workspaceId: id, paths: [], sparsePackages: ["api"] });
    expect(add.status, add.error?.message).toBe("accepted");
    expect((await client.workspaceSparseCheckout!(id)).paths).toEqual([...plan.paths, "services/api"].sort());
    expect(readFileSync(join(path, "services/api/index.ts"), "utf8")).toContain("api = true");
    expect(git(repoDir, ["status", "--porcelain"])).toBe(before);
    expect(git(path, ["status", "--porcelain"])).toBe("");
  }, 120_000);

  it.each([true, false])(
    "adds only an excluded file's parent and preserves edits (sparse index %s)",
    async (sparse) => {
      const { client, workspaceId, repoDir } = await setupSparseHost();
      const file = "design/语言, data/logo [2].svg";
      const directory = "design/语言, data";
      mkdirSync(join(repoDir, directory), { recursive: true });
      writeFileSync(join(repoDir, file), "icon");
      git(repoDir, ["add", "."]);
      git(repoDir, ["commit", "-qm", "asset"]);
      const commit = git(repoDir, ["rev-parse", "HEAD"]).trim();
      const inspect = () => client.workspaceSparseFile!(workspaceId, file);
      expect(await inspect()).toMatchObject({ status: "unsupported" });
      git(repoDir, [
        "sparse-checkout",
        "set",
        "--cone",
        sparse ? "--sparse-index" : "--no-sparse-index",
        "packages/ui",
      ]);
      writeFileSync(join(repoDir, "packages/ui/index.ts"), "staged");
      git(repoDir, ["add", "packages/ui/index.ts"]);
      writeFileSync(join(repoDir, "packages/ui/index.ts"), "editing");
      writeFileSync(join(repoDir, "notes"), "untracked");
      const before = git(repoDir, ["status", "--porcelain"]);
      const review = { file, currentPaths: ["packages/ui"], commit };
      const request = { workspaceId, paths: [], review };
      expect(await inspect()).toEqual({ ...review, directory, status: "excluded" });
      expect(existsSync(join(repoDir, file))).toBe(false);
      expect((await client.command("worktree.sparse.add", { ...request, paths: ["services"] })).error?.code).toBe(
        "invalid_sparse_path",
      );
      const added = await client.command("worktree.sparse.add", request);
      expect(added.status, added.error?.message).toBe("accepted");
      expect(added.result?.checkedFile).toBe(file);
      expect(await client.command("worktree.sparse.add", request, added.commandId)).toEqual(added);
      expect(await inspect()).toEqual({ file, commit, status: "present" });
      expect(readFileSync(join(repoDir, file), "utf8")).toBe("icon");
      expect(existsSync(join(repoDir, "services/api"))).toBe(false);
      expect(git(repoDir, ["status", "--porcelain"])).toBe(before);
      expect(git(repoDir, ["show", ":packages/ui/index.ts"])).toBe("staged");
      expect(readFileSync(join(repoDir, "packages/ui/index.ts"), "utf8")).toBe("editing");
      expect(readFileSync(join(repoDir, "notes"), "utf8")).toBe("untracked");
      if (sparse) expect(git(repoDir, ["ls-files", "--sparse", "-t", "--", "services"])).toContain("S services/");
    },
    60_000,
  );

  it("refuses a changed index, local deletion or symlink after a file review", async () => {
    const { client, workspaceId, repoDir, root } = await setupSparseHost();
    const file = "services/api/index.ts";
    const inspect = (path: string) => client.workspaceSparseFile!(workspaceId, path);
    writeFileSync(join(repoDir, "packages/root.ts"), "ancestor");
    symlinkSync("index.ts", join(repoDir, "services/api/alias"));
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-qm", "links and ancestor files"]);
    git(repoDir, ["sparse-checkout", "set", "--cone", "--sparse-index", "packages/ui"]);
    const commit = git(repoDir, ["rev-parse", "HEAD"]).trim();
    const request = { workspaceId, paths: [], review: { commit, currentPaths: ["packages/ui"], file } };
    const reject = async () => {
      expect((await client.command("worktree.sparse.add", request)).error?.code).toBe("sparse_ref_changed");
      expect(git(repoDir, ["sparse-checkout", "list"]).trim()).toBe("packages/ui");
    };
    for (const path of ["packages/root.ts", ".gitignore", "packages/ui/index.ts"]) {
      rmSync(join(repoDir, path));
      expect((await inspect(path)).status).toBe("local_change");
    }
    for (const path of [
      "../outside",
      "/outside/file",
      ".git/config",
      "lib\\..\\out",
      "node_modules/pkg/x",
      "a//b",
      "a\nx",
    ]) {
      await expect(inspect(path)).rejects.toMatchObject({ status: 400 });
    }
    expect((await inspect("services/api/alias")).status).toBe("unsafe");
    expect((await inspect("services/api")).status).toBe("unsafe");
    expect((await inspect("services/api/*.ts")).status).toBe("untracked");
    expect((await inspect("dist/generated.js")).status).toBe("untracked");
    expect((await inspect(file)).status).toBe("excluded");
    symlinkSync(join(root, "missing"), join(repoDir, "services"), "dir");
    expect((await inspect(file)).status).toBe("unsafe");
    await reject();
    rmSync(join(repoDir, "services"));
    git(repoDir, ["update-index", "--no-skip-worktree", "--", file]);
    expect((await inspect(file)).status).toBe("local_change");
    await reject();
    git(repoDir, ["rm", "--sparse", "-q", "--", file]);
    expect((await inspect(file)).status).toBe("local_change");
    await reject();
    expect(git(repoDir, ["diff", "--cached", "--name-status"])).toContain(`D\t${file}`);
    expect(existsSync(join(repoDir, file))).toBe(false);
  }, 60_000);

  it("guards reviewed expansions against a new commit or changed cone and preserves local edits", async () => {
    const { client, host, workspaceId, repoDir } = await setupSparseHost();
    git(repoDir, ["sparse-checkout", "set", "--cone", "packages/ui"]);
    const commit = git(repoDir, ["rev-parse", "HEAD"]).trim();
    const request = { workspaceId, paths: ["services/api"], review: { commit, currentPaths: ["packages/ui"] } };
    git(repoDir, ["sparse-checkout", "add", "scripts"]);
    expect((await client.command("worktree.sparse.add", request)).error?.code).toBe("sparse_ref_changed");
    git(repoDir, ["sparse-checkout", "set", "packages/ui"]);
    git(repoDir, ["commit", "-q", "--allow-empty", "-m", "moved"]);
    expect((await client.command("worktree.sparse.add", request)).error?.code).toBe("sparse_ref_changed");
    expect(existsSync(join(repoDir, "services/api"))).toBe(false);
    const head = git(repoDir, ["rev-parse", "HEAD"]).trim();
    writeFileSync(join(repoDir, "packages/ui/index.ts"), "staged");
    git(repoDir, ["add", "packages/ui/index.ts"]);
    writeFileSync(join(repoDir, "packages/ui/index.ts"), "unfinished");
    writeFileSync(join(repoDir, "packages/ui/local.txt"), "private");
    const before = git(repoDir, ["status", "--porcelain", "--branch"]);
    const input = { ...request, review: { ...request.review, commit: head } };
    const added = await client.command("worktree.sparse.add", input);
    expect(added.status, added.error?.message).toBe("accepted");
    expect(host.repo.worktreeOp(added.result!.operationId!)?.sparseCommit).toBe(head);
    expect(await client.command("worktree.sparse.add", input, added.commandId)).toEqual(added);
    expect(git(repoDir, ["status", "--porcelain", "--branch"])).toBe(before);
    expect(git(repoDir, ["show", ":packages/ui/index.ts"])).toBe("staged");
    expect(readFileSync(join(repoDir, "packages/ui/index.ts"), "utf8")).toBe("unfinished");
    expect(readFileSync(join(repoDir, "packages/ui/local.txt"), "utf8")).toBe("private");
    expect((await client.workspaceSparseCheckout!(workspaceId)).paths).toEqual(["packages/ui", "services/api"]);
  }, 120_000);

  it("serializes scope writes and reconciles applied, unapplied and divergent changes after restart", async () => {
    const { client, host, workspaceId, repoDir } = await setupSparseHost();
    const set = await client.command("worktree.sparse.set", { workspaceId, mode: "sparse", paths: ["packages/ui"] });
    expect(set.status, set.error?.message).toBe("accepted");
    const start = (commandId: string) =>
      host.repo.write(() =>
        host.worktrees.prepareSparseCheckout({
          type: "worktree.sparse.add",
          commandId,
          workspaceId,
          paths: ["scripts"],
        }),
      );
    const pending = start("c-pending");
    const id = host.repo.worktreeOps().find((op) => op.commandId === "c-pending")!.id;
    const other = { workspaceId, paths: ["services/api"] };
    expect((await client.command("worktree.sparse.add", other)).error?.code).toBe("worktree_destination_fenced");
    expect((await client.command("worktree.reconcile", { operationId: id })).error?.code).toBe(
      "worktree_operation_pending",
    );
    await pending();
    expect((await client.command("worktree.sparse.add", other)).status).toBe("accepted");
    expect((await client.workspaceSparseCheckout!(workspaceId)).paths).toEqual([
      "packages/ui",
      "scripts",
      "services/api",
    ]);
    const saved = host.repo.worktreeOp(id)!;
    function simulateRestart(): void {
      host.repo.write(() => host.repo.saveWorktreeOp({ ...saved, status: "pending" }));
      expect(host.worktrees.recover()).toBe(1);
    }
    const reconcile = () => client.command("worktree.reconcile", { operationId: id });
    simulateRestart();
    expect((await reconcile()).error?.code).toBe("sparse_checkout_mismatch");
    expect(host.repo.worktreeOp(id)?.status).toBe("unknown");
    expect((await client.command("worktree.sparse.add", other)).error?.code).toBe("worktree_destination_fenced");
    git(repoDir, ["sparse-checkout", "set", "packages/ui", "scripts"]);
    expect((await reconcile()).result?.sparseOutcome).toBe("applied");
    expect((await reconcile()).result?.status).toBe("reconciled");
    simulateRestart();
    git(repoDir, ["sparse-checkout", "set", "packages/ui"]);
    expect((await reconcile()).result?.sparseOutcome).toBe("unchanged");
    expect((await client.workspaceSparseCheckout!(workspaceId)).paths).toEqual(["packages/ui"]);
    expect((await client.command("worktree.sparse.add", other)).status).toBe("accepted");
  }, 120_000);

  it("creates, inspects, expands, protects local files, replaces, and restores a scope", async () => {
    const { client, host, workspaceId } = await setupSparseHost();
    const created = await client.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "feat/sparse-focus",
      createBranch: true,
      baseRef: "main",
      path: null,
      name: "sparse-focus",
      projectId: null,
      grantToCaller: true,
      runBootstrap: false,
      sparsePaths: ["packages/ui", "scripts"],
    });
    expect(created.status, created.error?.message).toBe("accepted");
    const sparseWorkspaceId = created.result!.workspaceId!;
    const sparsePath = created.result!.path!;
    expect(host.repo.worktreeOp(created.result!.operationId!)).toMatchObject({
      kind: "create",
      sparseCheckout: { mode: "sparse", paths: ["packages/ui", "scripts"], coneMode: true, sparseIndex: true },
    });

    expect(await client.workspaceSparseCheckout!(sparseWorkspaceId)).toMatchObject({
      mode: "sparse",
      paths: ["packages/ui", "scripts"],
      coneMode: true,
    });
    expect(
      (await client.workspaceWorktrees!(workspaceId)).find((entry) => entry.workspaceId === sparseWorkspaceId),
    ).toMatchObject({
      sparseCheckout: { mode: "sparse", paths: ["packages/ui", "scripts"], coneMode: true },
    });
    expect(existsSync(join(sparsePath, "services", "api", "index.ts"))).toBe(false);
    expect(readFileSync(join(sparsePath, "packages/ui/index.ts"), "utf8")).toContain("ui = true");
    expect(git(sparsePath, ["status", "--porcelain"])).toBe("");

    const added = await client.command("worktree.sparse.add", {
      workspaceId: sparseWorkspaceId,
      paths: ["services/api"],
    });
    expect(added.status, added.error?.message).toBe("accepted");
    expect(readFileSync(join(sparsePath, "services", "api", "index.ts"), "utf8")).toContain("api = true");

    writeFileSync(join(sparsePath, "services", "api", ".env.local"), "API_TOKEN=local\n", "utf8");
    const unsafe = await client.command("worktree.sparse.set", {
      workspaceId: sparseWorkspaceId,
      mode: "sparse",
      paths: ["packages/ui"],
    });
    expect(unsafe.status).toBe("rejected");
    expect(unsafe.error?.code).toBe("sparse_checkout_dirty_changes");
    rmSync(join(sparsePath, "services", "api", ".env.local"), { force: true });

    const replaced = await client.command("worktree.sparse.set", {
      workspaceId: sparseWorkspaceId,
      mode: "sparse",
      paths: ["packages/ui"],
    });
    expect(replaced.status, replaced.error?.message).toBe("accepted");
    expect(existsSync(join(sparsePath, "scripts", "check.mjs"))).toBe(false);
    expect(existsSync(join(sparsePath, "services", "api", "index.ts"))).toBe(false);

    const restored = await client.command("worktree.sparse.set", {
      workspaceId: sparseWorkspaceId,
      mode: "full",
      paths: [],
    });
    expect(restored.status, restored.error?.message).toBe("accepted");
    expect(readFileSync(join(sparsePath, "services", "api", "index.ts"), "utf8")).toContain("api = true");
    expect(await client.workspaceSparseCheckout!(sparseWorkspaceId)).toMatchObject({ mode: "full", paths: [] });

    const restoredAgain = await client.command("worktree.sparse.set", {
      workspaceId: sparseWorkspaceId,
      mode: "full",
      paths: [],
    });
    expect(restoredAgain.status, restoredAgain.error?.message).toBe("accepted");
    const alreadyFull = await client.command("worktree.sparse.add", {
      workspaceId: sparseWorkspaceId,
      paths: ["scripts"],
    });
    expect(alreadyFull.result?.sparseMode).toBe("full");
    expect(await client.workspaceSparseCheckout!(sparseWorkspaceId)).toMatchObject({ mode: "full", paths: [] });
    git(sparsePath, ["sparse-checkout", "set", "--no-cone", "/scripts/"]);
    const patterns = await client.command("worktree.sparse.add", {
      workspaceId: sparseWorkspaceId,
      paths: ["packages/ui"],
    });
    expect(patterns.error?.code).toBe("sparse_checkout_non_cone");
    expect(git(sparsePath, ["sparse-checkout", "list"]).trim()).toBe("/scripts/");
  }, 120_000);
});
