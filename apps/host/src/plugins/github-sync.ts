import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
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
import { fallbackToolchainPaths, mergePathLists } from "@ramulus/host-service/shell-env";
import { z } from "zod";
import { digestOf } from "../application/plugins/build.ts";
import { reject } from "../application/plugins/context.ts";
import type { PersonalGithub, SyncReader } from "../application/plugins/sync-port.ts";
import { nativeBinary, nativeRun } from "../runtime/native-tools.ts";
import { readBytes } from "./github-source.ts";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const pageSize = 30;
const maxPage = 2_147_483_647;
const historyPage = z
  .array(
    z.object({
      sha,
      commit: z
        .object({ committer: z.object({ date: z.iso.datetime({ offset: true }) }) })
        .optional()
        .catch(undefined),
    }),
  )
  .max(pageSize);
const comparison = z.object({
  status: z.string(),
  base_commit: z.object({ sha }),
  merge_base_commit: z.object({ sha }),
});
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
  // GUI launches may skip the login shell. Keep gh on the Host's absolute
  // search path, excluding project-local binaries and CI / enterprise secrets.
  const home = homedir();
  const windows = process.platform === "win32";
  const fallbacks = fallbackToolchainPaths(home).filter(
    (dir) => !dir.startsWith(home + sep) || dir === join(home, ".local", "bin"),
  );
  if (windows) fallbacks.push(join(process.env.ProgramFiles || "C:\\Program Files", "GitHub CLI"));
  const PATH = mergePathLists([process.env.PATH, ...fallbacks], delimiter, windows)
    .split(delimiter)
    .filter((dir) => isAbsolute(dir) && resolve(dir) !== process.cwd() && !dir.split(sep).includes("node_modules"))
    .join(delimiter);
  const env: NodeJS.ProcessEnv = { PATH, HOME: home, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
  // Keep gh's selected profile without inheriting credentials. Relative paths
  // could point to a different account when nativeRun changes the directory.
  for (const key of ["GH_CONFIG_DIR", "XDG_CONFIG_HOME"] as const) {
    const directory = process.env[key];
    if (directory === undefined) continue;
    if (!isAbsolute(directory)) reject("github_config_invalid");
    env[key] = directory;
  }
  const gh = nativeBinary("gh", env) ?? reject("github_cli_missing");
  const output = await nativeRun(env, gh.file, ["auth", "token", "--hostname", "github.com"], {
    signal,
    timeout: 6000,
    limit: 8192,
  }).catch(() => {
    signal.throwIfAborted();
    reject("github_login_required");
  });
  return output.toString("utf8").trim();
}
function changes(items: PluginSyncItem[]) {
  const additions: { path: string; contents: string }[] = [],
    deletions: { path: string }[] = [];
  for (const item of items) {
    if (item.action !== "push" || !item.local) continue;
    const previous = new Map(pluginSyncFiles(item, "remote").map((f) => [f.path, f.blobId]));
    for (const file of pluginSyncFiles(item, "local")) {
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
    if (!secret || /\s/.test(secret)) reject("github_login_required");
    const send = async (path: string, body?: unknown) => {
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
      }).catch(() => {
        signal.throwIfAborted();
        reject("github_unavailable");
      });
      if (response.status === 401 || response.status === 429 || response.status >= 500) {
        await response.body?.cancel();
        reject(response.status === 401 ? "github_login_required" : "github_unavailable");
      }
      return response;
    };
    const decode = async (response: Response, status = 200) =>
      JSON.parse(utf8.decode(await readBytes(response, status === 409 ? 8192 : 4 * 1024 * 1024, status))) as unknown;
    const json = async (path: string, body?: unknown) =>
      decode(await send(path, body), path === "/user/repos" && body ? 201 : 200);
    const account = PluginSyncAccount.strip().parse(await json("/user"));
    // A review can span many requests. Check the active gh login at each
    // transfer boundary without starting one process per file.
    const confirmCredential = async () => {
      const current = await token(signal).catch(() => reject("permission_denied"));
      signal.throwIfAborted();
      if (current !== secret) reject("scope_changed");
    };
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
      const branch = repo.branch.split("/").map(encodeURIComponent).join("/");
      let response = await send(`${base}/git/ref/heads/${branch}`);
      // A private ref can also return 404 when the token lacks Contents access.
      // Require a successful refs read before treating a missing branch as uninitialized.
      const missing = response.status === 404;
      if (missing) {
        await response.body?.cancel();
        response = await send(`${base}/git/matching-refs/heads/${branch}`);
      }
      if (response.status === 409) {
        const { message } = z.object({ message: z.string() }).parse(await decode(response, 409));
        if (/^git repository is empty\.?$/i.test(message)) reject("github_repo_empty");
        reject("source_ref_invalid");
      }
      const data = await decode(response);
      if (missing) {
        const matches = z.array(ref).parse(data);
        if (!matches.some((r) => r.ref === `refs/heads/${repo.branch}`)) reject("github_repo_empty");
        reject("scope_changed");
      }
      const value = ref.parse(data);
      if (value.ref !== `refs/heads/${repo.branch}`) reject("scope_changed");
      return { base, head: value.object.sha, refId: value.node_id };
    };
    return {
      account,
      confirmCredential,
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
        await confirmCredential();
        check();
        const created = eligible(
          await json("/user/repos", { name: "ramulus-plugins", private: true, auto_init: true }),
        );
        if (created.name !== "ramulus-plugins") reject("scope_changed");
        return created;
      },
      async open(repo, commit) {
        const { base, head: tip } = await assertRepo(repo);
        const head = commit === undefined ? tip : sha.parse(commit);
        // A pinned version can be older than any displayed page, or only
        // touch a README. Verify ancestry against the exact default branch
        // tip on each open, including when applying a reviewed restore.
        const assertAncestor = async (ancestor: string) => {
          if (ancestor === tip) return;
          // Request metadata outside the first page, which also contains file diffs.
          const response = await send(`${base}/compare/${ancestor}...${tip}?per_page=1&page=2`);
          if (response.status === 404 || response.status === 409 || response.status === 422) {
            await response.body?.cancel();
            reject("scope_changed");
          }
          const result = comparison.safeParse(await decode(response));
          if (
            !result.success ||
            result.data.status !== "ahead" ||
            result.data.base_commit.sha !== ancestor ||
            result.data.merge_base_commit.sha !== ancestor
          )
            reject("scope_changed");
        };
        await assertAncestor(head);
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
          // A directory called word.ts occupies the same Git path as a new
          // single-file plugin. Do not treat that path as available.
          const id = entry.path.replace(/\.tsx?$/i, "");
          const key = id.toLowerCase();
          if (!pluginSourceTitle(key)) continue;
          if (
            id !== key ||
            entries.has(key) ||
            !(
              (entry.mode === "040000" && entry.type === "tree" && entry.path === id) ||
              (entry.type === "blob" && entry.mode === "100644" && /\.tsx?$/.test(entry.path))
            )
          )
            entries.set(key, null);
          else entries.set(key, entry);
        }
        return {
          head,
          current: head === tip,
          async history(cursor) {
            const anchor = cursor ? sha.parse(cursor.tip) : tip;
            const page = cursor ? z.int().positive().max(maxPage).parse(cursor.page) : 1;
            if (anchor !== head) await assertAncestor(anchor);
            const response = await send(`${base}/commits?path=plugins&per_page=${pageSize}&sha=${anchor}&page=${page}`);
            const history = historyPage.parse(await decode(response)).map((row) => {
              const at = Date.parse(row.commit?.committer.date ?? "");
              return Number.isFinite(at) && at >= 0 ? { commit: row.sha, at } : { commit: row.sha };
            });
            // Only read the relation. Never send credentials to a URL from a header.
            const link = response.headers.get("link");
            const next =
              link === null ? history.length === pageSize : /;\s*rel\s*=\s*(?:"next"|next)\s*(?:[,;]|$)/i.test(link);
            const more = page < maxPage && history.length > 0 && next;
            return { history, cursor: { tip: anchor, page }, more };
          },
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
            return {
              remoteKind: directory ? "directory" : "file",
              remote: directory
                ? await pluginDirectorySource(id, inputs, hash)
                : await pluginSingleSource(entry.path, inputs[0]?.source ?? "", hash),
            };
          },
        } satisfies SyncReader;
      },
      async commit(repo, head, items, check) {
        const fileChanges = changes(items);
        const current = await assertRepo(repo);
        if (current.head !== head) reject("draft_conflict");
        await confirmCredential();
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
