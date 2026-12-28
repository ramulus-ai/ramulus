import { createHash } from "node:crypto";
import { parsePluginGithubLink } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { githubSource } from "./github-source.ts";

const commit = "1".repeat(40),
  root = "2".repeat(40),
  dir = "3".repeat(40);
const link = `https://github.com/demo/public/tree/${commit}/dedupe`;
const source = "export const value = 1;\n";
const content = {
  type: "blob",
  mode: "100644",
  sha: createHash("sha1").update(`blob ${source.length}\0${source}`).digest("hex"),
  size: source.length,
};
const entry = { path: "plugin.ts", ...content };
const repository = { id: 15, owner: { id: 7 }, private: false, visibility: "public", full_name: "Demo/Public" };
const folder = { type: "tree", mode: "040000", sha: dir, path: "dedupe" };
const mock = (
  files: unknown[] = [entry],
  options: { raw?: string; repo?: unknown; truncated?: boolean; parent?: unknown } = {},
) => {
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    expect(init).toMatchObject({ redirect: "error", credentials: "omit", cache: "no-store" });
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    if (u.host === "raw.githubusercontent.com") return new Response(options.raw ?? source);
    if (u.host !== "api.github.com") throw Error("bad origin");
    switch (u.pathname.slice("/repos/demo/public".length) + u.search) {
      case "":
        return Response.json(options.repo ?? repository);
      case `/git/commits/${commit}`:
        return Response.json({ sha: commit, tree: { sha: root } });
      case `/git/trees/${root}`:
        return Response.json({
          sha: root,
          tree: [options.parent ?? folder, { ...content, path: "dedupe.ts" }],
          truncated: false,
        });
      case `/git/trees/${dir}?recursive=1`:
        return Response.json({ sha: dir, tree: files, truncated: options.truncated ?? false });
      default:
        throw Error("unexpected path");
    }
  });
  return { fetcher, read: (url = link) => githubSource(fetcher)(url, new AbortController().signal) };
};
it("accepts only exact public GitHub paths with a full commit and a supported root", () => {
  for (const url of [
    link.replace("public", ".."),
    link.replace(commit, "main"),
    link.replace("github.com", "github.com:443"),
    link.replace("github.com", "github.com.evil"),
    link.replace("github.com", "me@github.com"),
    `${link}?`,
    `${link}#about`,
    `${link}/../other`,
    link.replace("dedupe", "%252F/dedupe"),
    link.replace("dedupe", "a%5cb/dedupe"),
    link.replace("dedupe", "%2e%2e/dedupe"),
    link.replace("dedupe", "a%2fb/dedupe"),
    link.replace("dedupe", "/dedupe"),
    link.replace("dedupe", "a%00b/dedupe"),
  ])
    expect(parsePluginGithubLink(url)).toBeUndefined();
});
it("uses anonymous reads, descends only the selected tree and downloads repeated blobs once", async () => {
  const { fetcher, read } = mock([
    entry,
    ...Array.from({ length: 31 }, (_, i) => ({ ...content, path: `lib${i}.ts` })),
  ]);
  const result = await read();
  if (result.status !== "ready") throw Error(result.status);
  expect(result.origin).toMatchObject({
    repositoryId: 15,
    ownerId: 7,
    path: "dedupe",
    commit,
    sourceDigest: result.bundle.sourceDigest,
  });
  expect(result.bundle.files).toHaveLength(32);
  expect(fetcher).toHaveBeenCalledTimes(5);
  expect(fetcher.mock.calls.at(-1)?.[0]).toBe(
    `https://raw.githubusercontent.com/demo/public/${commit}/dedupe/plugin.ts`,
  );
});
it("verifies the blob before exposing a single file and refuses same-length substitutions", async () => {
  const single = `${link.replace("/tree/", "/blob/")}.ts`;
  expect(await mock().read(single)).toMatchObject({
    status: "ready",
    bundle: { files: [{ source, path: "dedupe.ts" }] },
  });
  expect(await mock(undefined, { raw: source.replace("1", "2") }).read(single)).toEqual({ status: "unavailable" });
});
it("rejects incomplete, oversized or linked targets before downloading source", async () => {
  for (const item of [
    mock([entry], { truncated: true }),
    mock([entry], { repo: { ...repository, private: true } }),
    mock([entry], { parent: { ...folder, mode: "120000" } }),
    mock([entry, { ...entry, path: "sym.ts", mode: "120000" }]),
    mock([entry, { ...entry, path: "lib.ts", mode: "160000", type: "commit" }]),
    mock([{ ...entry, size: 262145 }]),
    mock([entry, ...Array.from({ length: 32 }, (_, i) => ({ ...content, path: `lib${i}.ts` }))]),
  ]) {
    expect(await item.read()).toEqual({ status: "unavailable" });
    expect(item.fetcher.mock.calls.some(([url]) => String(url).includes("raw.githubusercontent"))).toBe(false);
  }
});
it("surfaces a bounded retry time without retrying with credentials", async () => {
  const now = Date.now();
  const reader = vi.fn(async () => new Response(null, { status: 429, headers: { "retry-after": "60" } }));
  const res = await githubSource(reader)(link, new AbortController().signal);
  if (res.status !== "limited") throw Error(res.status);
  expect(res.retryAt).toBeGreaterThanOrEqual(now + 60000);
  expect(reader).toHaveBeenCalledTimes(1);
});
