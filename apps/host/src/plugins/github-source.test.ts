import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { parsePluginGithubLink, pluginDirectorySource } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { githubSource, readBytes } from "./github-source.ts";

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
const repository = {
  id: 15,
  name: "Public",
  owner: { id: 7, login: "Demo" },
  private: false,
  visibility: "public",
  full_name: "Demo/Public",
};
const folder = { type: "tree", mode: "040000", sha: dir, path: "dedupe" };
const mock = (
  files: unknown[] = [entry],
  options: { raw?: string; repo?: unknown; truncated?: boolean; parent?: unknown; sibling?: unknown } = {},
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
          tree: [options.parent ?? folder, options.sibling ?? { ...content, path: "dedupe.ts" }],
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
it("accepts gzip framing on a tiny file and still bounds the decoded source", async () => {
  const headers = { "content-encoding": "gzip", "content-length": String(gzipSync(source).length) };
  expect(Number(headers["content-length"])).toBeGreaterThan(source.length);
  expect(await readBytes(new Response(source, { headers }), source.length)).toEqual(Buffer.from(source));
  await expect(readBytes(new Response(source, { headers }), source.length - 1)).rejects.toThrow("source_ref_invalid");
  await expect(
    readBytes(new Response(source, { headers: { "content-length": "999" } }), source.length),
  ).rejects.toThrow();
});
it("rejects incomplete, oversized or linked targets before downloading source", async () => {
  for (const item of [
    mock([entry], { truncated: true }),
    mock([entry], { repo: { ...repository, private: true } }),
    mock([entry], { repo: { ...repository, disabled: true } }),
    mock([entry], { repo: { ...repository, full_name: "Demo/Renamed" } }),
    mock([entry], { repo: { ...repository, name: "Renamed" } }),
    mock([entry], { repo: { ...repository, owner: { id: 7, login: "Other" } } }),
    mock([entry], { sibling: { ...folder, path: "Dedupe" } }),
    mock([entry, { ...entry, path: "../other.ts" }]),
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

it("imports 32 distinct files at the 16 REST / 48 total request limit without walking siblings", async () => {
  const parts = ["Team tools", ...Array.from({ length: 11 }, (_, i) => `level-${i}`), "dedupe"];
  const path = parts.map(encodeURIComponent).join("/");
  const url = `https://github.com/demo/public/tree/${commit}/${path}`;
  const prefix = `https://raw.githubusercontent.com/demo/public/${commit}/${path}/`;
  const files = [
    { path: "plugin.ts", source: 'export { n0 } from "./lib/mod0";\n' },
    {
      path: "plugin.lock.json",
      source: JSON.stringify({ format: 1, sdkMajor: 1, compiler: "6.0.3", target: "ES2022", packages: [] }),
    },
    ...Array.from({ length: 30 }, (_, i) => ({
      path: `lib/mod${i}.ts`,
      source: `export const n${i} = "λ${i}";\n`,
    })),
  ];
  const blobs = new Map(files.map((f) => [prefix + f.path, f.source]));
  const sha = (i: number) => i.toString(16).padStart(40, "0");
  const routes = new Map<string, unknown>([
    ["", repository],
    [`/git/commits/${commit}`, { sha: commit, tree: { sha: sha(0) } }],
    [
      `/git/trees/${sha(parts.length)}?recursive=1`,
      {
        sha: sha(parts.length),
        truncated: false,
        tree: [
          { ...folder, path: "lib" },
          ...files.map((file) => {
            const size = Buffer.byteLength(file.source);
            return {
              path: file.path,
              type: "blob",
              mode: "100644",
              size,
              sha: createHash("sha1").update(`blob ${size}\0`).update(file.source).digest("hex"),
            };
          }),
        ],
      },
    ],
  ]);
  for (const [i, part] of parts.entries()) {
    routes.set(`/git/trees/${sha(i)}`, {
      sha: sha(i),
      truncated: false,
      tree: [
        { ...folder, path: part, sha: sha(i + 1) },
        { ...folder, path: "unrelated" },
      ],
    });
  }
  let active = 0,
    peak = 0;
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    expect(init).toMatchObject({ credentials: "omit", redirect: "error", cache: "no-store" });
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    const target = String(input);
    const source = blobs.get(target);
    if (source !== undefined) {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return new Response(source);
    }
    const base = "https://api.github.com/repos/demo/public";
    if (!target.startsWith(base) || !routes.has(target.slice(base.length))) throw Error("unexpected request");
    return Response.json(routes.get(target.slice(base.length)));
  });
  const expected = await pluginDirectorySource("dedupe", files, async (s) =>
    createHash("sha256").update(s).digest("hex"),
  );
  const result = await githubSource(fetcher)(url, new AbortController().signal);
  expect(result).toEqual({
    status: "ready",
    bundle: expected,
    origin: {
      kind: "author",
      repositoryId: 15,
      ownerId: 7,
      repository: "demo/public",
      path: parts.join("/"),
      commit,
      sourceDigest: expected.sourceDigest,
    },
  });
  expect(peak).toBe(4);
  expect(fetcher).toHaveBeenCalledTimes(48);
  expect(new Set(fetcher.mock.calls.map(([url]) => String(url)))).toEqual(
    new Set([...blobs.keys(), ...[...routes.keys()].map((key) => `https://api.github.com/repos/demo/public${key}`)]),
  );
  const tooDeep = url.replace("/Team", "/another/Team");
  expect(parsePluginGithubLink(tooDeep)).toBeUndefined();
  await expect(githubSource(fetcher)(tooDeep, new AbortController().signal)).rejects.toThrow("source_ref_invalid");
  expect(fetcher).toHaveBeenCalledTimes(48);
});

it("rejects a followed redirect and surfaces secondary throttling even with anonymous quota left", async () => {
  const redirected = Object.defineProperty(Response.json(repository), "redirected", { value: true });
  await expect(readBytes(redirected, 65536)).rejects.toThrow("source_ref_invalid");
  const fetcher = vi.fn(
    async () =>
      new Response(null, {
        status: 403,
        headers: { "retry-after": "20", "x-ratelimit-remaining": "40" },
      }),
  );
  const now = Date.now();
  const result = await githubSource(fetcher)(link, new AbortController().signal);
  if (result.status !== "limited") throw Error(result.status);
  expect(result.retryAt).toBeGreaterThanOrEqual(now + 20000);
  expect(fetcher).toHaveBeenCalledOnce();
});

it("discards the entire review on cancellation while the last raw file is arriving", async () => {
  const outer = new AbortController();
  const { fetcher } = mock();
  const result = await githubSource(async (url, init) => {
    const response = await fetcher(url, init);
    if (String(url).startsWith("https://raw.githubusercontent.com/")) outer.abort();
    return response;
  })(link, outer.signal);
  expect(result).toEqual({ status: "unavailable" });
});
