import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type HostCredential, PluginPushComparison } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { createGithubDrafts } from "./github-drafts.ts";

// Git is the receiver, not a mock of its conditional ref update. The network
// boundary is replaced before any credentials, DNS or HTTP can be used.
async function fixture(onTestFinished: (cleanup: () => void) => void) {
  const home = mkdtempSync(join(tmpdir(), "plugin-push-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const local = join(home, "local"),
    remote = join(home, "remote");
  mkdirSync(local);
  mkdirSync(remote);
  const command = (cwd: string, args: string[], input: Buffer | string = "") =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.invalid",
        ...args,
      ],
      {
        cwd,
        input,
        stdio: "pipe",
        timeout: 5000,
        env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", LANG: "C" },
      },
    );
  const git = (...args: string[]) => command(local, args).toString().trim();
  const server = (...args: string[]) => command(remote, args).toString().trim();
  const ref = "refs/heads/topic/publish";
  git("init", "--template=", "-q", "-b", "topic/publish");
  git("remote", "add", "origin", "git@github.com:Example/project.git");
  server("init", "--template=", "-q", "-b", "main", "--bare");
  writeFileSync(join(local, "before.md"), "remove this\n");
  writeFileSync(join(local, "work.ts"), "old\n");
  git("add", "--", ".");
  git("commit", "-qm", "Base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  command(remote, ["index-pack", "--stdin"], command(local, ["pack-objects", "--revs", "--stdout"], `${base}\n`));
  server("update-ref", "refs/heads/main", base);
  mkdirSync(join(local, "source"));
  writeFileSync(join(local, "source", "nested.ts"), "export const π = 3.14;\n");
  writeFileSync(join(local, "work.ts"), "new\n");
  rmSync(join(local, "before.md"));
  git("add", "--all");
  git("commit", "-qm", "Reviewed subject", "-m", "Reviewed details");
  const sha = git("rev-parse", "HEAD");
  writeFileSync(join(local, "work.ts"), "never send a dirty index\n");
  git("add", "work.ts");
  writeFileSync(join(local, "work.ts"), "never send a dirty worktree\n");
  const hook = join(home, "invoked");
  mkdirSync(join(local, ".git", "hooks"));
  writeFileSync(join(local, ".git", "hooks", "pre-push"), `#!/bin/sh\ntouch "${hook}"\nexit 1\n`, { mode: 0o755 });
  git("config", "credential.helper", `!touch "${hook}"`);
  git("config", "diff.external", `touch "${hook}"`);
  const credential: HostCredential = {
    id: "github",
    label: "Test",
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
  const repo = {
    id: 17,
    full_name: "Example/project",
    visibility: "private",
    permissions: { push: true },
    archived: false,
    disabled: false,
    default_branch: "main",
  };
  const user = { id: 7, login: "tester" };
  const options = { beforePost: () => {}, beforeRefs: () => {}, loseReply: false, badStatus: false, badRefs: false };
  const posted = vi.fn(),
    checked = vi.fn();
  const port = createGithubDrafts(
    {
      list: () => [credential],
      get: () => credential,
      readSecrets: () => ({ secrets: { apiKey: "synthetic-fixture-token" } }),
    },
    () => local,
    async (path, authorize, signal, body, transfer) => {
      signal.throwIfAborted();
      expect(body).toBeUndefined();
      if (transfer?.bytes) {
        expect(path).toBe("/Example/project.git/git-receive-pack");
        options.beforePost();
        await transfer.recheck!();
        expect(authorize()).toBe("synthetic-fixture-token");
        posted(transfer.bytes);
        const result = command(remote, ["receive-pack", "--stateless-rpc", remote], transfer.bytes);
        if (options.loseReply) throw Error("reply lost");
        if (options.badStatus) return Buffer.from("000eunpack ok\n0000");
        return result;
      }
      expect(authorize()).toBe("synthetic-fixture-token");
      if (path === "/user") return user;
      if (path === "/repos/Example/project") return repo;
      expect(path).toBe("/Example/project.git/info/refs?service=git-receive-pack");
      options.beforeRefs();
      if (options.badRefs) return Buffer.from("ffffinvalid");
      return Buffer.concat([
        Buffer.from("001f# service=git-receive-pack\n0000"),
        command(remote, ["receive-pack", "--stateless-rpc", "--advertise-refs", remote]),
      ]);
    },
  );
  const signal = AbortSignal.timeout(30000);
  const request = async () => {
    const { accounts, ...target } = await port.target("workspace", signal);
    return { ...target, runId: "run", base: "main", accountId: credential.id, revision: accounts[0]!.revision };
  };
  const r = await request();
  const compare = async () =>
    PluginPushComparison.parse(await port.comparePush!("workspace", await request(), signal, () => {}));
  const submit = (comparison: PluginPushComparison) =>
    port.push!("workspace", r, comparison, signal, () => {}, checked);
  const find = (comparison: PluginPushComparison) =>
    port.findPush!({ ...r, lookupOnly: true }, comparison, signal, () => {});
  return {
    server,
    git,
    local,
    ref,
    hook,
    base,
    sha,
    repo,
    user,
    credential,
    options,
    compare,
    submit,
    find,
    checked,
    posted,
  };
}

it("publishes one reviewed commit to a new ref without sending the index, worktree, credentials or hooks", async ({
  onTestFinished,
}) => {
  const f = await fixture(onTestFinished);
  const review = await f.compare();
  expect(review).toMatchObject({
    repo: "Example/project",
    baseSha: f.base,
    mergeBase: f.base,
    headSha: f.sha,
    commits: [f.sha],
    userId: 7,
    repositoryId: 17,
  });
  expect(review.commitText).toBe(`${f.git("cat-file", "commit", "HEAD")}\n`);
  expect(review.diff).toContain("-remove this");
  expect(review.diff).toContain("+export const π");
  expect(review.diff).not.toContain("never send");
  expect(await f.find(review)).toBe(false);
  expect(f.posted).not.toHaveBeenCalled();
  await f.submit(review);
  expect(f.checked).toHaveBeenCalledOnce();
  expect(f.posted).toHaveBeenCalledOnce();
  const sent = f.posted.mock.calls[0]![0] as Buffer;
  expect(sent.subarray(4).toString("latin1")).toMatch(
    new RegExp(`^0{40} ${f.sha} ${f.ref}\\x00report-status\\n0000PACK`),
  );
  expect(f.server("rev-parse", f.ref)).toBe(f.sha);
  expect(f.server("show", `${f.ref}:work.ts`)).toBe("new");
  expect(f.server("rev-parse", "main")).toBe(f.base);
  f.server("fsck", "--strict");
  expect(await f.find(review)).toBe(true);
  await expect(f.submit(review)).rejects.toThrow();
  expect(f.posted).toHaveBeenCalledOnce();
  expect(f.git("show", ":work.ts")).toContain("dirty index");
  expect(readFileSync(join(f.local, "work.ts"), "utf8")).toContain("dirty worktree");
  expect(existsSync(f.hook)).toBe(false);
}, 30000);

it("preserves the winner of a create race through receive-pack's zero old OID", async ({ onTestFinished }) => {
  const f = await fixture(onTestFinished);
  const review = await f.compare();
  f.options.beforePost = () => {
    f.server("update-ref", f.ref, f.base);
  };
  await expect(f.submit(review)).rejects.toThrow();
  expect(f.checked).toHaveBeenCalledOnce();
  expect(f.server("rev-parse", f.ref)).toBe(f.base);
  expect(await f.find(review)).toBe(false);
  expect(f.posted).toHaveBeenCalledOnce();
}, 30000);

it.for(["loseReply", "badStatus"] as const)(
  "reconciles %s only by exact account, repository, ref and SHA",
  { timeout: 30000 },
  async (flag, { onTestFinished }) => {
    const f = await fixture(onTestFinished);
    const review = await f.compare();
    f.options[flag] = true;
    await expect(f.submit(review)).rejects.toThrow();
    expect(await f.find(review)).toBe(true);
    f.repo.id++;
    await expect(f.find(review)).rejects.toThrow();
    f.repo.id--;
    f.user.id++;
    await expect(f.find(review)).rejects.toThrow();
    expect(f.posted).toHaveBeenCalledOnce();
  },
);

it("fails before dispatch when approval, credentials, default branch or a branch tip changes", async ({
  onTestFinished,
}) => {
  const f = await fixture(onTestFinished);
  const review = await f.compare();
  for (const changed of [
    { packDigest: "0".repeat(64) },
    { commitText: "different" },
    { diff: "different" },
    { repositoryId: 23 },
  ]) {
    await expect(f.submit({ ...review, ...changed })).rejects.toThrow();
  }
  f.repo.default_branch = review.head;
  await expect(f.compare()).rejects.toThrow();
  f.repo.default_branch = "main";
  f.options.badRefs = true;
  await expect(f.compare()).rejects.toThrow();
  f.options.badRefs = false;
  f.options.beforePost = () => {
    f.credential.createdAt++;
  };
  await expect(f.submit(review)).rejects.toThrow();
  f.credential.createdAt--;
  f.options.beforePost = () => {
    f.git("update-ref", "refs/remotes/origin/main", f.sha);
  };
  await expect(f.submit(review)).rejects.toThrow();
  expect(f.posted).not.toHaveBeenCalled();
  expect(f.checked).not.toHaveBeenCalled();
}, 30000);

it("rejects rewritten remotes, reserved branches, extra commits, hidden headers, secrets and binary content", async ({
  onTestFinished,
}) => {
  const f = await fixture(onTestFinished);
  const amend = (message: string) => f.git("commit", "--amend", "-qm", message);
  const reject = async () => expect(f.compare()).rejects.toThrow();
  f.git("config", "url.https://other.invalid/.pushInsteadOf", "https://github.com/");
  await reject();
  f.git("config", "--unset", "url.https://other.invalid/.pushInsteadOf");
  f.git("remote", "set-url", "--push", "origin", "https://other.invalid/exfiltrate");
  await reject();
  f.git("config", "--unset", "remote.origin.pushurl");
  for (const name of ["master", "release/stable", "MAIN"]) {
    f.git("branch", "-m", name);
    await reject();
  }
  f.git("branch", "-m", "topic/publish");
  f.git("commit", "-qm", "Second commit");
  await reject();
  f.git("update-ref", "HEAD", f.sha);
  amend("https://fixture:private@example.invalid");
  await reject();
  amend("password=never-publish");
  await reject();
  f.git("-c", "i18n.commitEncoding=ISO-8859-1", "commit", "--amend", "-qm", "Hidden encoding");
  await reject();
  writeFileSync(join(f.local, "work.ts"), Buffer.from([0, 1, 2]));
  f.git("add", "work.ts");
  amend("binary");
  await reject();
  writeFileSync(join(f.local, "work.ts"), "export const password = 'never-publish'");
  f.git("add", "work.ts");
  amend("sensitive");
  await reject();
  expect(f.posted).not.toHaveBeenCalled();
  expect(existsSync(f.hook)).toBe(false);
}, 30000);
