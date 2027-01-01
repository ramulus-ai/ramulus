import { createHash } from "node:crypto";
import {
  parsePluginGithubLink,
  pluginDirectorySource,
  pluginSingleSource,
  pluginSourceEntry,
  pluginSourceLimits,
} from "@ramulus/core";
import type { ReadPluginGithub } from "../application/plugins/source-transfers.ts";

const sha256 = async (text: string) => createHash("sha256").update(text).digest("hex");
const sha = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{40}$/.test(s);
const fail = (): never => {
  throw Error("source_ref_invalid");
};
const object = (value: unknown) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail();
  return value as Record<string, unknown>;
};
const decode = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
const encoded = (path: string) => path.split("/").map(encodeURIComponent).join("/");
type FileRef = { path: string; sha: string; size: number };
export class Limited extends Error {
  readonly retryAt: number;
  constructor(retryAt: number) {
    super("source_rate_limited");
    this.retryAt = retryAt;
  }
}

export async function readBytes(response: Response, limit: number, status = 200) {
  // fetch decodes the body but keeps the wire length. A tiny module can
  // grow under gzip. Bound the decoded stream below in every case.
  const encoded = /^(gzip|br|deflate)$/i.test(response.headers.get("content-encoding") ?? "");
  const wireLimit = encoded ? limit + 1024 + Math.ceil(limit / 100) : limit;
  if (
    response.redirected ||
    response.status !== status ||
    !response.body ||
    Number(response.headers.get("content-length")) > wireLimit
  ) {
    await response.body?.cancel().catch(() => {});
    if (
      response.status === 429 ||
      (response.status === 403 &&
        (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")))
    ) {
      const now = Date.now();
      const retry = Number(response.headers.get("retry-after")) * 1000;
      const reset = Number(response.headers.get("x-ratelimit-reset")) * 1000;
      throw new Limited(
        Math.min(now + 86400000, Math.max(now + 1000, retry > 0 ? now + retry : reset > now ? reset : now + 60000)),
      );
    }
    return fail();
  }
  const chunks: Uint8Array[] = [];
  let count = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      count += part.value.byteLength;
      if (count > limit) return fail();
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, count);
}

/** Anonymous, pinned GitHub repositories only. Nothing from the response
 * controls an origin, a redirect, a credential or a local filesystem path. */
export function githubSource(request: typeof fetch = fetch): ReadPluginGithub {
  return async (raw, outer) => {
    const ref = parsePluginGithubLink(raw);
    if (!ref) return fail();
    const abort = new AbortController();
    const signal = AbortSignal.any([outer, abort.signal, AbortSignal.timeout(30000)]);
    let total = 0,
      metadata = 0,
      remaining = 2 * 1024 * 1024;
    const get = async (url: string, limit: number, api: boolean) => {
      signal.throwIfAborted();
      if (++total > 48 || (api && ++metadata > 16)) return fail();
      const response = await request(url, {
        signal,
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        headers: {
          accept: api ? "application/vnd.github+json" : "application/octet-stream",
          "user-agent": "Ramulus-Plugin-Source",
        },
      });
      const bytes = await readBytes(response, limit);
      signal.throwIfAborted();
      return bytes;
    };
    const json = async (path: string) => {
      const bytes = await get(`https://api.github.com/repos/${ref.repository}${path}`, remaining, true);
      remaining -= bytes.length;
      return object(JSON.parse(decode(bytes)));
    };
    const tree = async (hash: string, recursive = false) => {
      const body = await json(`/git/trees/${hash}${recursive ? "?recursive=1" : ""}`);
      if (body.truncated !== false || body.sha !== hash || !Array.isArray(body.tree)) return fail();
      return body.tree.map(object);
    };
    try {
      const repo = await json("");
      const owner = object(repo.owner);
      const repositoryId = repo.id,
        ownerId = owner.id;
      if (
        typeof repositoryId !== "number" ||
        typeof ownerId !== "number" ||
        !Number.isSafeInteger(repositoryId) ||
        !Number.isSafeInteger(ownerId) ||
        repositoryId < 1 ||
        ownerId < 1 ||
        repo.private !== false ||
        repo.disabled === true ||
        repo.visibility !== "public" ||
        typeof repo.full_name !== "string" ||
        repo.full_name.toLowerCase() !== ref.repository.toLowerCase() ||
        typeof owner.login !== "string" ||
        typeof repo.name !== "string" ||
        `${owner.login}/${repo.name}`.toLowerCase() !== ref.repository.toLowerCase()
      )
        return fail();
      const commit = await json(`/git/commits/${ref.commit}`);
      const root = object(commit.tree).sha;
      if (commit.sha !== ref.commit || !sha(root)) return fail();
      let hash = root;
      let size = 0;
      const files: FileRef[] = [];
      const add = (entry: Record<string, unknown>, path: string) => {
        if (
          entry.type !== "blob" ||
          (entry.mode !== "100644" && entry.mode !== "100755") ||
          !sha(entry.sha) ||
          !Number.isSafeInteger(entry.size) ||
          typeof entry.size !== "number" ||
          entry.size < 0 ||
          entry.size > pluginSourceLimits.fileBytes ||
          files.length >= pluginSourceLimits.files ||
          size + entry.size > pluginSourceLimits.bytes
        )
          return fail();
        size += entry.size;
        files.push({ path, sha: entry.sha, size: entry.size });
      };
      for (const [i, part] of ref.parts.entries()) {
        const key = part.toLowerCase().normalize("NFC");
        const matches = (await tree(hash)).filter(
          (entry) => typeof entry.path === "string" && entry.path.toLowerCase().normalize("NFC") === key,
        );
        const e = matches[0];
        if (!e || e.path !== part || matches.length !== 1 || !sha(e.sha)) return fail();
        if (i === ref.parts.length - 1 && ref.kind === "blob") {
          add(e, part);
          break;
        }
        if (e.mode !== "040000" || e.type !== "tree") return fail();
        hash = e.sha;
      }
      if (ref.kind === "tree") {
        const dirs = new Set<string>();
        const normalized = new Set<string>();
        for (const entry of await tree(hash, true)) {
          if (typeof entry.path !== "string" || !sha(entry.sha)) return fail();
          const key = entry.path.toLowerCase().normalize("NFC");
          if (normalized.has(key)) return fail();
          normalized.add(key);
          if (entry.type === "tree" && entry.mode === "040000") dirs.add(entry.path);
          else add(entry, entry.path);
        }
        const parents = new Set<string>();
        for (const f of files)
          for (let i = f.path.indexOf("/"); i >= 0; i = f.path.indexOf("/", i + 1)) parents.add(f.path.slice(0, i));
        if (parents.size !== dirs.size || [...parents].some((p) => !dirs.has(p))) return fail();
      }
      if (
        !pluginSourceEntry(
          files.map((f) => f.path),
          ref.kind === "tree",
        )
      )
        return fail();
      const prefix = ref.kind === "tree" ? ref.parts : ref.parts.slice(0, -1);
      const seen = new Map<string, Promise<Buffer>>();
      const sources: { path: string; source: string }[] = [];
      let next = 0;
      const worker = async () => {
        for (;;) {
          const file = files[next++];
          if (!file) return;
          const remote = encoded([...prefix, file.path].join("/"));
          let read = seen.get(file.sha);
          if (!read) {
            read = get(`https://raw.githubusercontent.com/${ref.repository}/${ref.commit}/${remote}`, file.size, false);
            seen.set(file.sha, read);
          }
          const bytes = await read;
          if (
            bytes.length !== file.size ||
            createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") !== file.sha
          )
            return fail();
          sources.push({ path: file.path, source: decode(bytes) });
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, files.length) }, worker));
      const bundle =
        ref.kind === "tree"
          ? await pluginDirectorySource(ref.name, sources, sha256)
          : await pluginSingleSource(ref.name, sources[0]?.source ?? "", sha256);
      signal.throwIfAborted();
      const origin = {
        kind: "author" as const,
        repositoryId,
        ownerId,
        repository: ref.repository,
        path: ref.parts.join("/"),
        commit: ref.commit,
        sourceDigest: bundle.sourceDigest,
      };
      return { status: "ready", origin, bundle };
    } catch (err) {
      if (err instanceof Limited) return { status: "limited", retryAt: err.retryAt };
      return { status: "unavailable" };
    } finally {
      abort.abort();
    }
  };
}
