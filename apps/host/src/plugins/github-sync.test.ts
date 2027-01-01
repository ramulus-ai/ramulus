import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { createHostClient } from "@ramulus/client";
import { type PluginSyncItem, pluginDirectorySource, pluginSingleSource, pluginSyncFiles } from "@ramulus/core";
import { expect, it, onTestFinished, vi } from "vitest";
import { digestOf } from "../application/plugins/build.ts";
import { createHost } from "../host.ts";
import * as native from "../runtime/native-tools.ts";
import { createApp } from "../server.ts";
import { createControlledAdapter } from "../testing/controlled-adapter.ts";
import { githubSync } from "./github-sync.ts";

const hash = async (text: string) => digestOf(text);
const account = { id: 1, login: "person" };
const repo = { id: 2, name: "ramulus-plugins", branch: "main" };
const original = {
  owner: account,
  name: repo.name,
  id: repo.id,
  private: true,
  visibility: "private",
  default_branch: "main",
  archived: false,
  disabled: false,
  permissions: { push: true },
};
const head = "a".repeat(40),
  root = "b".repeat(40),
  directory = "c".repeat(40),
  after = "d".repeat(40);
const source = "export const value = 1;";
const blob = createHash("sha1").update(`blob ${source.length}\0`).update(source).digest("hex");
const file = { path: "word.ts", mode: "100644", type: "blob", size: source.length, sha: blob };
const branch = { ref: "refs/heads/main", node_id: "stable-ref", object: { type: "commit", sha: head } };
const historyPath = (prefix: string, tip: string, page = 1) =>
  `${prefix}/commits?path=plugins&per_page=30&sha=${tip}&page=${page}`;
const comparePath = (prefix: string, base: string, tip: string) =>
  `${prefix}/compare/${base}...${tip}?per_page=1&page=2`;
const ancestor = (sha: string) => ({ status: "ahead", base_commit: { sha }, merge_base_commit: { sha } });
async function setup(token: (signal: AbortSignal) => Promise<string> = async () => "fixture") {
  const prefix = `/repos/${account.login}/${repo.name}`;
  const routes = new Map<string, unknown>([
    ["/user", account],
    ["/user/repos", original],
    [
      "/user/repos?visibility=private&affiliation=owner&per_page=100&sort=updated&page=1",
      [original, { ...original, private: false }, { ...original, owner: { ...account, id: 77 } }],
    ],
    [prefix, original],
    [`${prefix}/git/ref/heads/main`, branch],
    [`${prefix}/git/commits/${head}`, { sha: head, tree: { sha: root } }],
    [
      `${prefix}/git/trees/${root}`,
      { sha: root, truncated: false, tree: [{ path: "plugins", mode: "040000", type: "tree", sha: directory }] },
    ],
    [
      `${prefix}/git/trees/${directory}`,
      { sha: directory, truncated: false, tree: [file, { ...file, path: "ignored.ts" }] },
    ],
    [
      `${prefix}/git/blobs/${blob}`,
      { sha: blob, encoding: "base64", size: file.size, content: Buffer.from(source).toString("base64") },
    ],
    ["/graphql", { data: { createCommitOnBranch: { commit: { oid: after } } } }],
  ]);
  const request = vi.fn<typeof fetch>(async (input, init) => {
    expect(init?.redirect).toBe("error");
    expect(new URL(String(input)).origin).toBe("https://api.github.com");
    const path = String(input).slice("https://api.github.com".length);
    if (!routes.has(path)) throw Error("unexpected request");
    const value = routes.get(path);
    return value instanceof Response ? value : Response.json(value, { status: path === "/user/repos" ? 201 : 200 });
  });
  const session = await githubSync(request, token)(AbortSignal.timeout(8000));
  return { session, request, routes, prefix };
}
it("finds gh with a GUI launch path and sends no shell credentials or project-local tools to it", async () => {
  const find = vi.spyOn(native, "nativeBinary").mockReturnValue({ file: "/trusted/gh", status: "found" });
  const run = vi.spyOn(native, "nativeRun").mockResolvedValue(Buffer.from("fixture\n"));
  try {
    vi.stubEnv("PATH", [".", "bin", process.cwd(), join(tmpdir(), "node_modules", ".bin")].join(delimiter));
    vi.stubEnv("GH_CONFIG_DIR", undefined);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    vi.stubEnv("GH_TOKEN", "ignored");
    vi.stubEnv("GH_HOST", "ignored");
    const request = vi.fn<typeof fetch>(async () => Response.json(account));
    const open = githubSync(request);
    const signal = AbortSignal.timeout(5000);
    await open(signal);
    const env = run.mock.calls[0]![0];
    expect(find).toHaveBeenCalledWith("gh", env);
    expect(env).toEqual({
      PATH: expect.any(String),
      HOME: homedir(),
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
    });
    const paths = env.PATH!.split(delimiter);
    expect(paths.every((path) => isAbsolute(path) && !path.includes("node_modules") && path !== process.cwd())).toBe(
      true,
    );
    if (process.platform === "darwin") expect(paths).toContain("/opt/homebrew/bin");
    expect(run).toHaveBeenCalledWith(
      env,
      "/trusted/gh",
      ["auth", "token", "--hostname", "github.com"],
      expect.objectContaining({ signal }),
    );
    run.mockRejectedValueOnce(Error("private stderr"));
    await expect(open(signal)).rejects.toMatchObject({ code: "github_login_required" });
    find.mockReturnValueOnce(null);
    await expect(open(signal)).rejects.toMatchObject({ code: "github_cli_missing" });
    expect(request).toHaveBeenCalledOnce();
  } finally {
    find.mockRestore();
    run.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("preserves gh profile selection without passing tokens or falling back from invalid paths", async () => {
  const find = vi.spyOn(native, "nativeBinary").mockReturnValue({ file: "/trusted/gh", status: "found" });
  const run = vi.spyOn(native, "nativeRun").mockResolvedValue(Buffer.from("fixture\n"));
  try {
    const gh = join(tmpdir(), "selected gh");
    const xdg = join(tmpdir(), "chosen config");
    vi.stubEnv("GH_CONFIG_DIR", gh);
    vi.stubEnv("XDG_CONFIG_HOME", xdg);
    for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GH_HOST"]) vi.stubEnv(key, "ignored");
    const request = vi.fn<typeof fetch>(async () => Response.json(account));
    const open = githubSync(request);
    const signal = AbortSignal.timeout(5000);
    await open(signal);
    const expected = {
      PATH: expect.any(String),
      HOME: homedir(),
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
      XDG_CONFIG_HOME: xdg,
    };
    expect(run.mock.calls[0]![0]).toEqual({ ...expected, GH_CONFIG_DIR: gh });
    vi.stubEnv("GH_CONFIG_DIR", "relative");
    await expect(open(signal)).rejects.toMatchObject({ code: "github_config_invalid" });
    vi.stubEnv("GH_CONFIG_DIR", undefined);
    await open(signal);
    expect(run.mock.calls[1]![0]).toEqual(expected);
    vi.stubEnv("XDG_CONFIG_HOME", "../other");
    await expect(open(signal)).rejects.toMatchObject({ code: "github_config_invalid" });
    expect(run).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    find.mockRestore();
    run.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("distinguishes revoked credentials from a network failure without returning remote details", async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response("private", { status: 401 }))
    .mockRejectedValueOnce(Error("private"))
    .mockResolvedValueOnce(new Response("private", { status: 503 }));
  const open = githubSync(request, async () => "fixture");
  const signal = AbortSignal.timeout(5000);
  for (const code of ["github_login_required", "github_unavailable", "github_unavailable"]) {
    await expect(open(signal)).rejects.toMatchObject({ code, message: "Plugin request could not be completed" });
  }
});

it("recognizes an uninitialized private branch and retries after the first commit using only reads", async () => {
  const { session, request, prefix } = await setup();
  expect((await session.repositories(1)).repositories).toEqual([repo]);
  request
    .mockResolvedValueOnce(Response.json(original))
    .mockResolvedValueOnce(Response.json({ message: "Git Repository is empty." }, { status: 409 }));
  await expect(session.open(repo)).rejects.toMatchObject({ code: "github_repo_empty" });
  request
    .mockResolvedValueOnce(Response.json(original))
    .mockResolvedValueOnce(Response.json({ message: "Not Found" }, { status: 404 }))
    .mockResolvedValueOnce(Response.json([]));
  await expect(session.open(repo)).rejects.toMatchObject({ code: "github_repo_empty" });
  expect(request.mock.calls.at(-1)?.[0]).toBe(`https://api.github.com${prefix}/git/matching-refs/heads/main`);
  expect((await session.open(repo)).head).toBe(head);
  expect(request.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
});

it("never treats denied or masked private ref access or an unrelated conflict as an empty repository", async () => {
  const { session, request } = await setup();
  for (const statuses of [[403], [404, 404], [404, 403]]) {
    request.mockResolvedValueOnce(Response.json(original));
    for (const status of statuses) request.mockResolvedValueOnce(Response.json({ message: "private" }, { status }));
    await expect(session.open(repo)).rejects.toThrow("source_ref_invalid");
  }
  request
    .mockResolvedValueOnce(Response.json(original))
    .mockResolvedValueOnce(Response.json({ message: "private" }, { status: 409 }));
  await expect(session.open(repo)).rejects.toMatchObject({ code: "source_ref_invalid" });
  request
    .mockResolvedValueOnce(Response.json(original))
    .mockResolvedValueOnce(Response.json({}, { status: 404 }))
    .mockResolvedValueOnce(Response.json([branch]));
  await expect(session.open(repo)).rejects.toMatchObject({ code: "scope_changed" });
  expect(request.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
});

it("binds only a private owner repository, reads just the requested file and atomically converts it to a folder", async () => {
  const { session, request } = await setup();
  expect(await session.repositories(1)).toEqual({ repositories: [repo], more: false });
  const check = vi.fn();
  expect(await session.create(check)).toEqual(repo);
  expect(check).toHaveBeenCalledOnce();
  expect(JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body))).toEqual({
    name: repo.name,
    auto_init: true,
    private: true,
  });
  const reader = await session.open(repo);
  expect(reader.entries).toEqual(["ignored", "word"]);
  expect(request.mock.calls.filter(([url]) => String(url).includes("/blobs/"))).toHaveLength(0);
  const { remote, remoteKind } = (await reader.read("word"))!;
  expect(remoteKind).toBe("file");
  expect(remote).toEqual(await pluginSingleSource("word.ts", source, hash));
  const local = await pluginDirectorySource(
    "word",
    [
      { path: "plugin.ts", source: "export {}" },
      { path: "inner/value.ts", source },
    ],
    hash,
  );
  const item: PluginSyncItem = { action: "push", id: "word", local, remote, remoteKind };
  expect(await session.commit(repo, head, [item], check)).toBe(after);
  expect(check).toHaveBeenCalledTimes(2);
  const {
    variables: { input },
  } = JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body));
  expect(input).toMatchObject({
    branch: { id: "stable-ref" },
    expectedHeadOid: head,
    fileChanges: {
      deletions: [{ path: "plugins/word.ts" }],
      additions: [{ path: "plugins/word/inner/value.ts" }, { path: "plugins/word/plugin.ts" }],
    },
  });
  expect(Buffer.from(input.fileChanges.additions[0].contents, "base64").toString()).toBe(source);
  expect(JSON.stringify(input)).not.toContain("ignored");
});
it.each(["plugin.ts", "plugin.tsx"])("keeps a root %s in place until modules are added", async (path) => {
  const { session, routes, prefix, request } = await setup();
  const pathKey = `${prefix}/git/trees/${directory}`;
  const entry = { ...file, path };
  routes.set(pathKey, { sha: directory, truncated: false, tree: [entry] });
  const original = (await (await session.open(repo)).read("plugin"))!;
  const local = await pluginSingleSource(path, "export const value=2;", hash);
  const item: PluginSyncItem = { id: "plugin", action: "push", local, ...original };
  expect(pluginSyncFiles(item, "remote")[0]?.path).toBe(`plugins/${path}`);
  const push = async (change: PluginSyncItem) => {
    await session.commit(repo, head, [change], vi.fn());
    return JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body)).variables.input.fileChanges;
  };
  expect(await push(item)).toMatchObject({ additions: [{ path: `plugins/${path}` }], deletions: [] });
  const multi = await pluginDirectorySource(
    "plugin",
    [
      { path, source },
      { path: "util.ts", source },
    ],
    hash,
  );
  expect(await push({ ...item, local: multi })).toMatchObject({
    additions: [{ path: `plugins/plugin/${path}` }, { path: "plugins/plugin/util.ts" }],
    deletions: [{ path: `plugins/${path}` }],
  });
  // The same source digest can also belong to a legitimate one-file directory.
  const child = "e".repeat(40);
  routes.set(pathKey, {
    sha: directory,
    truncated: false,
    tree: [{ path: "plugin", mode: "040000", type: "tree", sha: child }],
  });
  routes.set(`${prefix}/git/trees/${child}?recursive=1`, { sha: child, truncated: false, tree: [entry] });
  const folder = (await (await session.open(repo)).read("plugin"))!;
  expect(folder.remote.sourceDigest).toBe(original.remote.sourceDigest);
  expect(await push({ ...item, ...folder })).toMatchObject({
    additions: [{ path: `plugins/plugin/${path}` }],
    deletions: [],
  });
});

it("refuses public, transferred, ambiguous, truncated or stale private sources before posting any change", async () => {
  const { session, routes, prefix, request } = await setup();
  const local = await pluginSingleSource("word.ts", source, hash);
  const check = vi.fn();
  for (const patch of [
    { private: false },
    { visibility: "public" },
    { owner: { ...account, id: 9 } },
    { id: 42 },
    { default_branch: "other" },
    { archived: true },
  ]) {
    routes.set(prefix, { ...original, ...patch });
    await expect(session.open(repo)).rejects.toThrow();
  }
  routes.set(prefix, original);
  const key = `${prefix}/git/trees/${directory}`;
  routes.set(key, { sha: directory, truncated: true, tree: [] });
  await expect(session.open(repo)).rejects.toThrow();
  for (const tree of [
    [{ ...file, mode: "120000" }],
    [file, { ...file, path: "Word.ts" }],
    [{ ...file, type: "tree", mode: "040000" }],
  ]) {
    routes.set(key, { sha: directory, tree, truncated: false });
    await expect((await session.open(repo)).read("word")).rejects.toThrow();
  }
  routes.set(`${prefix}/git/ref/heads/main`, { ...branch, object: { ...branch.object, sha: after } });
  await expect(session.commit(repo, head, [{ id: "word", action: "push", local }], check)).rejects.toThrow();
  expect(check).not.toHaveBeenCalled();
  expect(request.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
});

it("does not create or upload with a stale credential when gh switches accounts or signs out", async () => {
  const local = await pluginSingleSource("word.ts", source, hash);
  for (const next of ["other", undefined]) {
    let current: string | undefined = "fixture";
    const { session, request } = await setup(async () => {
      if (!current) throw Error("signed out");
      return current;
    });
    const check = vi.fn();
    current = next;
    await expect(session.create(check)).rejects.toThrow();
    await expect(session.commit(repo, head, [{ id: "word", action: "push", local }], check)).rejects.toThrow();
    expect(check).not.toHaveBeenCalled();
    expect(request.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  }
});

async function localHost(request: typeof fetch, token = async () => "fixture") {
  const rootDir = mkdtempSync(join(tmpdir(), "ramulus-private-sync-"));
  const home = join(rootDir, "home");
  const git = join(rootDir, "repo");
  mkdirSync(home);
  mkdirSync(git);
  execFileSync("git", ["init", "-q"], { cwd: git });
  const host = createHost(
    {
      home,
      host: "127.0.0.1",
      port: 0,
      dataDir: join(rootDir, "host"),
      hostName: "Plugins",
      personalDir: join(rootDir, "personal"),
      webDist: null,
    },
    {
      adapters: [createControlledAdapter("claude")],
      probeOnStart: false,
      nativeSyncHome: home,
      pluginScripts: { runtime: "quickjs-wasm-v1", execute: vi.fn() },
      pluginPersonalGithub: githubSync(request, token),
    },
  );
  onTestFinished(async () => {
    await host.close();
    rmSync(rootDir, { recursive: true, force: true });
  });
  const app = createApp(host);
  const client = createHostClient({
    baseUrl: "http://127.0.0.1:4317",
    token: host.token,
    fetch: async (input, init) =>
      app.fetch(new Request(input, init), { incoming: { socket: { remoteAddress: "127.0.0.1" } } }),
  });
  const workspaceId = (await client.command("workspace.add", { projectId: null, path: git, name: "fixture" })).result!
    .workspaceId!;
  const api = client.plugins!;
  return { api, client, workspaceId };
}

it("discards private results when gh changes accounts or signs out during a read", async () => {
  const { request, prefix, routes } = await setup();
  routes.set(historyPath(prefix, head), [{ sha: head }]);
  let change: { after: string; next?: string } | undefined;
  let active: string | undefined = "fixture";
  const { client, api, workspaceId } = await localHost(
    async (url, init) => {
      const result = await request(url, init);
      if (change && String(url).includes(change.after)) active = change.next;
      return result;
    },
    async () => {
      if (!active) throw Error("signed out");
      return active;
    },
  );
  change = { after: "/user/repos?", next: "other" };
  await expect(api.personalSync(workspaceId, { type: "account" })).rejects.toMatchObject({ code: "scope_changed" });
  const bind = () =>
    client.command("plugin.sync", { workspaceId, decision: { type: "bind", account, repository: repo } });
  const tree = `/git/trees/${directory}`;
  active = "fixture";
  change = { after: tree };
  expect((await bind()).error?.code).toBe("permission_denied");
  expect(await api.personalSync(workspaceId, { type: "status" })).toMatchObject({ binding: null });

  active = "fixture";
  change = undefined;
  const bindingId = (await bind()).result!.bindingId!;
  change = { after: "/commits?path=plugins", next: "other" };
  await expect(api.personalSync(workspaceId, { type: "browse", bindingId })).rejects.toMatchObject({
    code: "scope_changed",
  });
  const restore = () => api.personalSync(workspaceId, { type: "restore", bindingId, commit: head, id: "word" });
  active = "fixture";
  change = { after: "/git/blobs/" };
  await expect(restore()).rejects.toMatchObject({ code: "permission_denied" });

  active = "fixture";
  change = undefined;
  const review = await restore();
  if (review.type !== "review") throw Error();
  change = { after: tree, next: "other" };
  const apply = await client.command("plugin.sync", {
    workspaceId,
    decision: { type: "apply", bindingId, handle: review.handle },
  });
  expect(apply.error?.code).toBe("scope_changed");
  expect((await api.drafts(workspaceId)).items).toHaveLength(0);
  expect(request.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
}, 30000);

it("keeps a dispatched sync uncertain without replaying it after a login change", async () => {
  const { request } = await setup();
  let active = "fixture";
  const { client, api, workspaceId } = await localHost(
    async (url, init) => {
      const result = await request(url, init);
      if (String(url).endsWith("/graphql")) active = "other";
      return result;
    },
    async () => active,
  );
  const bindingId = (
    await client.command("plugin.sync", { workspaceId, decision: { type: "bind", account, repository: repo } })
  ).result!.bindingId!;
  const local = await pluginSingleSource("mine.ts", source, hash);
  const { handle, sourceDigest } = await api.prepareSource(workspaceId, JSON.stringify(local));
  const draft = await client.command("plugin.draft.import", { workspaceId, handle, sourceDigest });
  const drafts = [draft.result!.draftId!];
  const review = await api.personalSync(workspaceId, { type: "compare", drafts, bindingId });
  if (review.type !== "review") throw Error();
  expect(review.items[0]?.action).toBe("push");
  const apply = (id: string) =>
    client.command(
      "plugin.sync",
      {
        workspaceId,
        decision: { type: "apply", bindingId, handle: review.handle },
      },
      id,
    );
  const commandId = "private-commit-switch-001";
  const receipt = await apply(commandId);
  expect(receipt.error?.code).toBe("outcome_unknown");
  active = "fixture";
  expect(await apply(commandId)).toEqual(receipt);
  expect((await apply("private-commit-switch-002")).error?.code).toBe("consent_expired");
  expect(await api.personalSync(workspaceId, { type: "status" })).toMatchObject({ links: [] });
  expect(request.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
}, 30000);

it("restores the reviewed private snapshot across branch advances even when the selected tip only changed a README", async () => {
  const { request, routes, prefix } = await setup();
  const previous = "e".repeat(40);
  routes.set(historyPath(prefix, head), [{ sha: previous }]);
  const advance = (tip: string, rewritten = false) => {
    routes.set(`${prefix}/git/ref/heads/main`, { ...branch, object: { ...branch.object, sha: tip } });
    routes.set(
      comparePath(prefix, head, tip),
      rewritten ? { ...ancestor(head), status: "diverged", merge_base_commit: { sha: previous } } : ancestor(head),
    );
  };
  const { api, client, workspaceId } = await localHost(request);
  const bindingId = (
    await client.command("plugin.sync", { workspaceId, decision: { type: "bind", account, repository: repo } })
  ).result!.bindingId!;
  const browse = await api.personalSync(workspaceId, { type: "browse", bindingId });
  if (browse.type !== "browse") throw Error();
  expect(browse).toMatchObject({
    commit: head,
    history: [{ commit: previous }],
    cursor: { tip: head, page: 1 },
    more: false,
    entries: ["ignored", "word"],
  });
  advance(after);
  const restore = () =>
    api.personalSync(workspaceId, { type: "restore", bindingId, commit: browse.commit, id: "word" });
  const review = await restore();
  if (review.type !== "review") throw Error();
  expect(review).toMatchObject({ commit: head, items: [{ id: "word", action: "copy" }] });
  advance("f".repeat(40));
  const apply = (handle: string) =>
    client.command("plugin.sync", { workspaceId, decision: { type: "apply", bindingId, handle } });
  const receipt = await apply(review.handle);
  expect(receipt.status).toBe("accepted");
  expect(await api.exportSource(workspaceId, receipt.result!.draftId!, 1)).toEqual(
    await pluginSingleSource("word.ts", source, hash),
  );
  expect(await api.personalSync(workspaceId, { type: "status" })).toMatchObject({
    links: [],
    drafts: [{ revision: 1 }],
  });

  // A replacement branch with the same name no longer includes the chosen commit.
  const again = await restore();
  if (again.type !== "review") throw Error();
  advance("1".repeat(40), true);
  expect((await apply(again.handle)).error?.code).toBe("scope_changed");
  await expect(restore()).rejects.toThrow();
  expect((await api.drafts(workspaceId)).items).toHaveLength(1);
  expect(request.mock.calls.some(([, init]) => init?.method !== "GET")).toBe(false);
}, 30000);

it("pages from the original tip and opens the 31st plugin change after the branch advances", async () => {
  const { session, request, routes, prefix } = await setup();
  const commits = Array.from({ length: 30 }, (_, i) => ({ sha: i.toString(16).padStart(40, "0") }));
  const older = "e".repeat(40);
  const date = "2026-12-28T08:12:34Z";
  routes.set(
    historyPath(prefix, head),
    Response.json(commits, {
      headers: { link: '<https://example.invalid/page2>; rel="next", <https://example.invalid/last>; rel="last"' },
    }),
  );
  const first = await (await session.open(repo)).history();
  expect(first.cursor).toEqual({ tip: head, page: 1 });
  expect(first.more).toBe(true);
  expect(first.history).toHaveLength(30);
  routes.set(`${prefix}/git/ref/heads/main`, { ...branch, object: { ...branch.object, sha: after } });
  routes.set(`${prefix}/git/commits/${after}`, { sha: after, tree: { sha: root } });
  routes.set(comparePath(prefix, head, after), ancestor(head));
  routes.set(historyPath(prefix, head, 2), [{ sha: older, commit: { committer: { date } } }]);
  const cursor = { ...first.cursor, page: 2 };
  const second = await (await session.open(repo)).history(cursor);
  expect(second).toEqual({ cursor, more: false, history: [{ commit: older, at: Date.parse(date) }] });
  routes.set(comparePath(prefix, older, after), ancestor(older));
  routes.set(`${prefix}/git/commits/${older}`, { sha: older, tree: { sha: root } });
  const reader = await session.open(repo, second.history[0]!.commit);
  expect(reader.current).toBe(false);
  expect(await reader.read("word")).toEqual({
    remote: await pluginSingleSource("word.ts", source, hash),
    remoteKind: "file",
  });
  expect(request.mock.calls.filter(([path]) => String(path).includes("/commits?"))).toHaveLength(2);
  expect(request.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
});

it("checks the selected commit and a separate history anchor independently before using either", async () => {
  const { session, request, routes, prefix } = await setup();
  const selected = "e".repeat(40);
  const anchor = "f".repeat(40);
  const path = comparePath(prefix, selected, head);
  for (const result of [
    { ...ancestor(selected), status: "behind" },
    { ...ancestor(selected), base_commit: { sha: anchor } },
    { ...ancestor(selected), merge_base_commit: { sha: anchor } },
    Response.json({}, { status: 404 }),
  ]) {
    routes.set(path, result);
    await expect(session.open(repo, selected)).rejects.toMatchObject({ code: "scope_changed" });
  }
  expect(request.mock.calls.some(([url]) => String(url).includes("/git/commits/"))).toBe(false);
  routes.set(path, ancestor(selected));
  routes.set(`${prefix}/git/commits/${selected}`, { sha: selected, tree: { sha: root } });
  const reader = await session.open(repo, selected);
  routes.set(comparePath(prefix, anchor, head), { ...ancestor(anchor), status: "diverged" });
  await expect(reader.history({ tip: anchor, page: 2 })).rejects.toMatchObject({ code: "scope_changed" });
  expect(request.mock.calls.some(([url]) => String(url).includes("/commits?"))).toBe(false);
});

it("honors a final full page, tolerates missing dates and never follows links from history", async () => {
  const { session, routes, prefix } = await setup();
  const reader = await session.open(repo);
  const full = Array.from({ length: 30 }, (_, i) => ({
    sha: i.toString(16).padStart(40, "0"),
    commit: { committer: i === 0 ? null : { date: [2, "invalid", "1969-12-31T23:59:59Z"][i % 3] } },
  }));
  routes.set(historyPath(prefix, head), full);
  expect((await reader.history()).more).toBe(true);
  routes.set(
    historyPath(prefix, head, 2),
    Response.json(full, { headers: { link: '<https://example.invalid/page1>; rel="prev"' } }),
  );
  const last = await reader.history({ tip: head, page: 2 });
  expect(last.more).toBe(false);
  expect(last.history).toEqual(full.map(({ sha }) => ({ commit: sha })));
});
