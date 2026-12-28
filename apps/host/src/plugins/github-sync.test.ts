import { createHash } from "node:crypto";
import { type PluginSyncItem, pluginDirectorySource, pluginSingleSource } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { digestOf } from "../application/plugins/build.ts";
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
async function setup() {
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
    return Response.json(routes.get(path), { status: path === "/user/repos" ? 201 : 200 });
  });
  const session = await githubSync(request, async () => "fixture")(AbortSignal.timeout(8000));
  return { session, request, routes, prefix };
}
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
  const remote = await reader.read("word");
  expect(remote).toEqual(await pluginSingleSource("word.ts", source, hash));
  const local = await pluginDirectorySource(
    "word",
    [
      { path: "plugin.ts", source: "export {}" },
      { path: "inner/value.ts", source },
    ],
    hash,
  );
  const item: PluginSyncItem = { action: "push", id: "word", local, remote };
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
  for (const tree of [[{ ...file, mode: "120000" }], [file, { ...file, path: "Word.ts" }]]) {
    routes.set(key, { sha: directory, tree, truncated: false });
    await expect((await session.open(repo)).read("word")).rejects.toThrow();
  }
  routes.set(`${prefix}/git/ref/heads/main`, { ...branch, object: { ...branch.object, sha: after } });
  await expect(session.commit(repo, head, [{ id: "word", action: "push", local }], check)).rejects.toThrow();
  expect(check).not.toHaveBeenCalled();
  expect(request.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
});
