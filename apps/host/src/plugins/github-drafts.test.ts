import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostCredential, PluginPullState, PluginRun } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { type PluginAccess, PluginBroker } from "../application/plugins/access.ts";
import type { PluginContext } from "../application/plugins/context.ts";
import { DraftPulls, type PullApproval } from "../application/plugins/pulls.ts";
import { openDb } from "../storage/db.ts";
import { SqlitePluginStore } from "../storage/plugins.ts";
import { createGithubDrafts } from "./github-drafts.ts";

const run: PluginRun = {
  runId: "run",
  workspaceId: "w",
  installationId: "plugin",
  generation: 1,
  actionId: "draft",
  status: "succeeded",
  mode: "read",
  pull: { status: "available" },
};
const access = (): PluginAccess => {
  const capability = "git.pr.draft" as const;
  const entry = {
    kind: "script" as const,
    id: "draft",
    path: "plugin.ts",
    export: "draft",
    requires: [capability],
  };
  const grants = new Set(entry.requires);
  return {
    scope: {
      host: "host",
      dataEpoch: "d",
      workspace: "w",
      principal: "owner",
      session: "session",
      installation: "plugin",
      generation: 1,
      digest: "digest",
      policyEpoch: 1,
      action: "draft",
      run: "run",
    },
    enabled: true,
    readOnly: false,
    entry,
    action: {
      id: "draft",
      input: { kind: "boolean" },
      output: { kind: "boolean" },
      effects: ["external"],
      uses: [capability],
      optionalUses: [],
      slots: [],
      entries: [entry],
      examples: [],
    },
    channel: grants,
    host: grants,
    principal: grants,
    delegated: grants,
    granted: grants,
  };
};
const credential: HostCredential = {
  id: "github",
  label: "Test account",
  provider: "github",
  kind: "api_key",
  hint: "",
  headerNames: [],
  createdAt: 1,
  updatedAt: 1,
  baseUrl: null,
  region: null,
  usedBy: [],
  verifyStatus: "ok",
  lastVerifiedAt: null,
};

// Use real Git objects and reopen the SQLite journal, but never use a
// network connection, existing checkout, signed-in account or system vault.
async function fixture(onTestFinished: (cleanup: () => void) => void) {
  const root = mkdtempSync(join(tmpdir(), "plugin-pull-"));
  const file = join(root, "host.db");
  let db = openDb(file);
  onTestFinished(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const git = (args: string[], input = "") =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      {
        cwd: root,
        encoding: "utf8",
        input,
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      },
    ).trim();
  git(["init", "-q", "-b", "topic"]);
  git(["remote", "add", "origin", "https://github.com/Example/project.git"]);
  const commit = (body: string, parent?: string) => {
    const blob = git(["hash-object", "-w", "--stdin"], body);
    const tree = git(["mktree"], `100644 blob ${blob}\tfile.ts\n`);
    return git(["commit-tree", tree, "-m", "test", ...(parent ? ["-p", parent] : [])]);
  };
  const base = commit("old\n"),
    head = commit("new\n", base);
  git(["update-ref", "refs/heads/topic", head]);
  const moveBase = (sha: string) => git(["update-ref", "refs/remotes/origin/main", sha]);
  moveBase(base);
  const post = vi.fn();
  const hooks = { head: () => {}, authorize: () => {} };
  let rows: unknown[] = [];
  const port = createGithubDrafts(
    {
      get: () => credential,
      list: () => [credential],
      readSecrets: () => ({ secrets: { apiKey: "synthetic-test-token" } }),
    },
    () => root,
    async (path, authorize, _signal, payload) => {
      if (payload) hooks.authorize();
      authorize();
      if (payload) {
        post();
        throw Error("lost reply");
      }
      if (path === "/user") return { id: 1, login: "operator" };
      if (path === "/repos/Example/project") return { id: 2, full_name: "Example/project", visibility: "private" };
      if (path.endsWith("/branches/main")) return { name: "main", commit: { sha: base } };
      if (path.endsWith("/branches/topic")) {
        hooks.head();
        return { name: "topic", commit: { sha: head } };
      }
      if (path.includes("/pulls?")) return rows;
      throw Error("unexpected route");
    },
  );
  const repo = {
    plugins: new SqlitePluginStore(db),
    write: (fn: () => void) => db.transaction(fn)(),
  };
  const ctx = { repo, now: Date.now, notify: vi.fn(), options: { pulls: port } } as unknown as PluginContext;
  const start = () => new DraftPulls(ctx, new PluginBroker());
  let service = start();
  const session = { run, access };
  const signal = AbortSignal.timeout(15000);
  const { accounts, ...branch } = await service.target(session, signal);
  const request = {
    ...branch,
    accountId: credential.id,
    revision: accounts[0]!.revision,
    runId: run.runId,
    base: "main",
    title: "Title",
    body: "Body",
  };
  const approve = async () => {
    let approval: PullApproval | undefined;
    await service.review(session, request, signal, (value) => {
      approval = value;
    });
    if (!approval) throw Error("no approval");
    const approved = approval;
    repo.write(() => {
      service.reserve(session, approved, approved.handle);
      repo.plugins.saveRun(
        {
          workspace: "w",
          owner: "owner",
          kind: "run",
          id: run.runId,
          data: { ...run, status: "running", pull: { status: "submitting" } },
        },
        Date.now(),
      );
    });
    return approved;
  };
  return {
    approve,
    post,
    hooks,
    moveBase,
    base,
    head,
    submit: (approval: PullApproval) => service.submit(session, approval, signal),
    finishAfterCancellation(approval: PullApproval, result: PluginPullState) {
      repo.write(() => {
        const saved = repo.plugins.record("w", "run", run.runId)!;
        repo.plugins.saveRun(
          { ...saved, data: { ...run, status: "cancelled", pull: { status: "unknown" } } },
          Date.now(),
        );
        service.finish("w", approval, result);
      });
    },
    lookup: () =>
      service.review(session, { ...request, lookupOnly: true, title: "", body: "" }, signal, () => {
        throw Error("unexpected approval");
      }),
    respond: (...values: unknown[]) => {
      rows = values;
    },
    restart() {
      db.close();
      db = openDb(file);
      repo.plugins = new SqlitePluginStore(db);
      service = start();
      service.recover();
    },
    effect: () => repo.plugins.records("effect")[0]!.data,
    saved: () => repo.plugins.record("w", "run", run.runId)!.data,
  };
}

it("recovers an unsent reservation and fences the old connection before releasing a POST", async ({
  onTestFinished,
}) => {
  const f = await fixture(onTestFinished);
  const approval = await f.approve();
  f.hooks.authorize = f.restart;
  expect(await f.submit(approval)).toEqual({ status: "declined" });
  expect(f.effect()).toMatchObject({ status: "declined", dispatched: false });
  expect(f.saved()).toMatchObject({ status: "succeeded", pull: { status: "declined" } });
  expect(await f.lookup()).toEqual({ status: "absent" });
  const next = await f.approve();
  expect(next.marker).not.toBe(approval.marker);
  expect(f.post).not.toHaveBeenCalled();
});

it("rejects a tracking base moved during the last remote check, even when HEAD is unchanged", async ({
  onTestFinished,
}) => {
  const f = await fixture(onTestFinished);
  const approval = await f.approve();
  f.hooks.head = () => f.moveBase(f.head);
  const result = await f.submit(approval);
  expect(result).toEqual({ status: "declined" });
  f.finishAfterCancellation(approval, result);
  expect(f.saved()).toMatchObject({ status: "cancelled", pull: { status: "declined" } });
  expect(f.post).not.toHaveBeenCalled();
});

it("never resends a lost POST and only accepts a unique matching draft across concurrent lookups", async ({
  onTestFinished,
}) => {
  const f = await fixture(onTestFinished);
  const approval = await f.approve();
  expect(await f.submit(approval)).toEqual({ status: "unknown" });
  // A late local refusal cannot unlock an external write already dispatched.
  f.finishAfterCancellation(approval, { status: "declined" });
  expect(f.effect()).toMatchObject({ status: "applying", dispatched: true });
  // Crash before the original request can store its outcome.
  f.restart();
  expect(f.effect()).toMatchObject({ status: "unknown" });
  const draft = {
    draft: true,
    number: 13,
    title: approval.request.title,
    body: approval.request.body,
    user: { id: 1 },
    head: { ref: "topic", sha: f.head, repo: { id: 2 } },
    base: { ref: "main", sha: f.base, repo: { id: 2 } },
  };
  for (const changed of [
    { draft: false },
    { draft: undefined },
    { head: { ...draft.head, sha: f.base } },
    { base: { ...draft.base, repo: { id: 3 } } },
    { body: `edited ${draft.body}` },
    { user: { id: 4 } },
  ]) {
    f.respond({ ...draft, ...changed });
    expect(await f.lookup()).toEqual({ status: "unknown" });
  }
  f.respond(draft, { ...draft, number: 14 });
  expect(await f.lookup()).toEqual({ status: "unknown" });
  f.respond(draft);
  const existing = { status: "existing", url: "https://github.com/Example/project/pull/13" };
  expect(await Promise.all([f.lookup(), f.lookup()])).toEqual([existing, existing]);
  expect(f.effect()).toMatchObject({ status: "created", number: 13 });
  expect(f.saved()).toMatchObject({ status: "cancelled", pull: { status: "confirmed", number: 13 } });
  expect(f.post).toHaveBeenCalledTimes(1);
});
