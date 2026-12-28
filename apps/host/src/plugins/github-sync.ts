import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { promisify } from "node:util";
import {
  PluginSyncAccount,
  type PluginSyncItem,
  PluginSyncRepo,
  pluginDirectorySource,
  pluginSingleSource,
  pluginSourceEntry,
  pluginSourceLimits,
  pluginSourceTitle,
  pluginSyncFiles,
} from "@ramulus/core";
import { z } from "zod";
import { digestOf } from "../application/plugins/build.ts";
import { reject } from "../application/plugins/context.ts";
import type { PersonalGithub, SyncReader } from "../application/plugins/sync-port.ts";
import { readBytes } from "./github-source.ts";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const ref = z.object({
  ref: z.string(),
  node_id: z.string().min(1),
  object: z.object({ type: z.literal("commit"), sha }),
});
const meta = z.object({
  owner: PluginSyncAccount.strip(),
  name: z.string(),
  id: z.int(),
  default_branch: z.string(),
  private: z.literal(true),
  visibility: z.literal("private"),
  archived: z.literal(false),
  disabled: z.literal(false),
  permissions: z.object({ push: z.literal(true) }),
});
const node = z.object({
  path: z.string().max(4096),
  mode: z.string(),
  type: z.string(),
  sha,
  size: z.int().nonnegative().optional(),
});
type Node = z.infer<typeof node>;
const hash = async (text: string) => digestOf(text);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const same = (a: PluginSyncAccount, b: PluginSyncAccount) => a.id === b.id && a.login === b.login;

async function credential(signal: AbortSignal) {
  // Do not inherit a CI token, a workspace-selected account or a custom enterprise endpoint.
  const { stdout } = await promisify(execFile)("gh", ["auth", "token", "--hostname", "github.com"], {
    cwd: homedir(),
    timeout: 6000,
    signal,
    maxBuffer: 8192,
    env: { PATH: process.env.PATH, HOME: homedir(), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
  });
  return stdout.trim();
}
function changes(items: PluginSyncItem[]) {
  const additions: { path: string; contents: string }[] = [],
    deletions: { path: string }[] = [];
  for (const item of items) {
    if (item.action !== "push" || !item.local) continue;
    const previous = new Map(pluginSyncFiles(item.id, item.remote).map((f) => [f.path, f.blobId]));
    for (const file of pluginSyncFiles(item.id, item.local)) {
      if (previous.get(file.path) !== file.blobId)
        additions.push({ path: file.path, contents: Buffer.from(file.source).toString("base64") });
      previous.delete(file.path);
    }
    for (const path of previous.keys()) deletions.push({ path });
  }
  if (!additions.length && !deletions.length) reject("draft_conflict");
  return { additions, deletions };
}

/** Fresh credentials per explicit operation. Only a private repository
 * owned by the current GitHub account is eligible for reading or writing. */
export function githubSync(request: typeof fetch = fetch, token = credential): PersonalGithub {
  return async (signal) => {
    const secret = await token(signal);
    if (!secret || /\s/.test(secret)) reject("permission_denied");
    const json = async (path: string, body?: unknown) => {
      signal.throwIfAborted();
      const response = await request(`https://api.github.com${path}`, {
        method: body ? "POST" : "GET",
        signal,
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": "Ramulus-Private-Plugins",
          authorization: `Bearer ${secret}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return JSON.parse(
        utf8.decode(await readBytes(response, 4 * 1024 * 1024, path === "/user/repos" && body ? 201 : 200)),
      ) as unknown;
    };
    const account = PluginSyncAccount.strip().parse(await json("/user"));
    function eligible(raw: unknown) {
      const info = meta.parse(raw);
      if (!same(info.owner, account)) reject("permission_denied");
      return PluginSyncRepo.parse({ name: info.name, id: info.id, branch: info.default_branch });
    }
    const assertRepo = async (repo: PluginSyncRepo) => {
      const base = `/repos/${account.login}/${repo.name}`;
      const current = eligible(await json(base));
      if (repo.id !== current.id || repo.name !== current.name || repo.branch !== current.branch)
        reject("scope_changed");
      const value = ref.parse(
        await json(`${base}/git/ref/heads/${repo.branch.split("/").map(encodeURIComponent).join("/")}`),
      );
      if (value.ref !== `refs/heads/${repo.branch}`) reject("scope_changed");
      return { base, head: value.object.sha, refId: value.node_id };
    };
    return {
      account,
      async repositories(page) {
        const list = z
          .array(z.unknown())
          .max(100)
          .parse(await json(`/user/repos?visibility=private&affiliation=owner&per_page=100&sort=updated&page=${page}`));
        const repositories = list.flatMap((item) => {
          try {
            return [eligible(item)];
          } catch {
            return [];
          }
        });
        return { repositories, more: list.length === 100 };
      },
      async create(check) {
        check();
        const created = eligible(
          await json("/user/repos", { name: "ramulus-plugins", private: true, auto_init: true }),
        );
        if (created.name !== "ramulus-plugins") reject("scope_changed");
        return created;
      },
      async open(repo, commit) {
        const { base, head: tip } = await assertRepo(repo);
        const head = commit ? sha.parse(commit) : tip;
        const history = async () =>
          z
            .array(z.object({ sha }))
            .max(30)
            .parse(await json(`${base}/commits?path=plugins&per_page=30&sha=${tip}`))
            .map((c) => c.sha);
        if (head !== tip && !(await history()).includes(head)) reject("scope_changed");
        const revision = z.object({ sha, tree: z.object({ sha }) }).parse(await json(`${base}/git/commits/${head}`));
        if (revision.sha !== head) reject("digest_mismatch");
        const tree = async (key: string, recursive = false) => {
          const item = z
            .object({ sha, truncated: z.literal(false), tree: z.array(node).max(4096) })
            .parse(await json(`${base}/git/trees/${key}${recursive ? "?recursive=1" : ""}`));
          if (item.sha !== key) reject("digest_mismatch");
          return item.tree;
        };
        const root = (await tree(revision.tree.sha)).filter((n) => n.path.toLowerCase() === "plugins");
        const folder = root[0];
        if (
          folder &&
          (root.length !== 1 || folder.type !== "tree" || folder.mode !== "040000" || folder.path !== "plugins")
        )
          reject("invalid_source");
        const entries = new Map<string, Node | null>();
        for (const entry of folder ? await tree(folder.sha) : []) {
          const id = entry.type === "tree" ? entry.path : entry.path.replace(/\.tsx?$/i, "");
          const key = id.toLowerCase();
          if (!pluginSourceTitle(key)) continue;
          if (
            id !== key ||
            entries.has(key) ||
            !(
              (entry.mode === "040000" && entry.type === "tree") ||
              (entry.type === "blob" && entry.mode === "100644" && /\.tsx?$/.test(entry.path))
            )
          )
            entries.set(key, null);
          else entries.set(key, entry);
        }
        return {
          head,
          history,
          entries: [...entries.keys()].filter((id) => entries.get(id)).sort(),
          async read(id) {
            const entry = entries.get(id);
            if (entry === null) reject("invalid_source");
            if (!entry) return;
            const directory = entry.type === "tree";
            const nodes = directory ? await tree(entry.sha, true) : [entry];
            const files = nodes.filter((n) => n.type !== "tree" || n.mode !== "040000");
            if (
              !pluginSourceEntry(
                files.map((f) => f.path),
                directory,
              ) ||
              files.length > pluginSourceLimits.files
            )
              reject("invalid_source");
            let remaining = pluginSourceLimits.bytes;
            for (const f of files) {
              if (
                f.mode !== "100644" ||
                f.type !== "blob" ||
                f.size === undefined ||
                f.size > pluginSourceLimits.fileBytes ||
                f.size > remaining
              )
                reject("invalid_source");
              remaining -= f.size;
            }
            const inputs: { path: string; source: string }[] = [];
            for (let i = 0; i < files.length; i += 4) {
              inputs.push(
                ...(await Promise.all(
                  files.slice(i, i + 4).map(async (f) => {
                    const blob = z
                      .object({ sha, size: z.int(), encoding: z.literal("base64"), content: z.string() })
                      .parse(await json(`${base}/git/blobs/${f.sha}`));
                    const bytes = Buffer.from(blob.content, "base64");
                    if (
                      blob.sha !== f.sha ||
                      bytes.length !== f.size ||
                      blob.size !== f.size ||
                      createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") !== f.sha
                    )
                      reject("digest_mismatch");
                    return { path: f.path, source: utf8.decode(bytes) };
                  }),
                )),
              );
            }
            return directory
              ? pluginDirectorySource(id, inputs, hash)
              : pluginSingleSource(entry.path, inputs[0]?.source ?? "", hash);
          },
        } satisfies SyncReader;
      },
      async commit(repo, head, items, check) {
        const fileChanges = changes(items);
        const current = await assertRepo(repo);
        if (current.head !== head) reject("draft_conflict");
        check();
        const response = await json("/graphql", {
          query: "mutation Plugins($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid}}}",
          variables: {
            input: {
              branch: { id: current.refId },
              expectedHeadOid: head,
              fileChanges,
              message: { headline: "Sync private Ramulus plugins" },
            },
          },
        });
        return z
          .object({ data: z.object({ createCommitOnBranch: z.object({ commit: z.object({ oid: sha }) }) }) })
          .parse(response).data.createCommitOnBranch.commit.oid;
      },
    };
  };
}
