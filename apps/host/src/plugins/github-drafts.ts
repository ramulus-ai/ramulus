import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIPv4 } from "node:net";
import type { TLSSocket } from "node:tls";
import { type HostCredential, PluginPullAccount, type PluginPullRequest, PluginPullTarget } from "@ramulus/core";
import { z } from "zod";
import { digestOf } from "../application/plugins/build.ts";
import { reject } from "../application/plugins/context.ts";
import { type DraftConnector, type DraftMatch, matchAccount } from "../application/plugins/pulls.ts";
import type { SecretVault } from "../security/vault.ts";
import { isPrivateOrReservedIp } from "../workspace/site-icon.ts";
import { localBase, localBranch, localComparison } from "./draft-repository.ts";
import { githubPush, type ReceivePack } from "./github-push.ts";
import { safePluginText } from "./source-policy.ts";

type AccountRequest = Pick<PluginPullRequest, "repo" | "head" | "base" | "accountId" | "revision">;
type Vault = Pick<SecretVault, "get" | "list" | "readSecrets">;
type Exchange = (
  path: string,
  authorize: () => string,
  signal: AbortSignal,
  payload?: string,
  git?: ReceivePack,
) => Promise<unknown>;

// Only fixed GitHub routes, never a request supplied by the plugin. Disable
// redirects, proxies, pooling and retries. Recheck authority after TLS and
// before committing any credential or body to the verified connection.
const exchange: Exchange = async (path, authorize, signal, payload, git) => {
  const origin = git ? "github.com" : "api.github.com";
  const body = git ? git.bytes : payload;
  const contentType = git ? `application/x-git-receive-pack-${body ? "result" : "advertisement"}` : "application/json";
  signal.throwIfAborted();
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  const abort = () => interrupt(timeout.reason);
  let interrupt: (reason: unknown) => void;
  const interrupted = new Promise<never>((_, fail) => {
    interrupt = fail;
  });
  timeout.addEventListener("abort", abort, { once: true });
  const records = await Promise.race([lookup(origin, { family: 4, all: true }), interrupted]).finally(() =>
    timeout.removeEventListener("abort", abort),
  );
  timeout.throwIfAborted();
  const address = records[0]?.address;
  if (!address || records.some((r) => !isIPv4(r.address) || isPrivateOrReservedIp(r.address)))
    reject("permission_denied");
  signal.throwIfAborted();
  return new Promise((resolve, fail) => {
    const req = httpsRequest(
      {
        hostname: address,
        port: 443,
        path,
        servername: origin,
        method: body ? "POST" : "GET",
        agent: false,
        rejectUnauthorized: true,
        signal: timeout,
        headers: {
          Host: origin,
          Accept: git ? contentType : "application/vnd.github+json",
          "User-Agent": "ramulus-host",
          ...(!git ? { "X-GitHub-Api-Version": "2026-03-10" } : {}),
          ...(body
            ? {
                "Content-Type": git ? "application/x-git-receive-pack-request" : "application/json",
                "Content-Length": Buffer.byteLength(body),
              }
            : {}),
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        let length = 0;
        const bad = () => {
          res.destroy();
          fail(Error("remote_unavailable"));
        };
        if (
          res.statusCode !== (payload ? 201 : 200) ||
          res.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== contentType
        )
          return bad();
        res.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > 1048576) return bad();
          parts.push(chunk);
        });
        res.on("error", bad);
        res.on("aborted", bad);
        res.once("end", () => {
          try {
            const bytes = Buffer.concat(parts);
            resolve(git ? bytes : JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
          } catch {
            bad();
          }
        });
      },
    );
    req.once("error", () => fail(Error("remote_unavailable")));
    req.once("socket", (socket) => {
      const tls = socket as TLSSocket;
      tls.once("secureConnect", async () => {
        try {
          signal.throwIfAborted();
          if (!tls.authorized || tls.remoteAddress !== address || tls.remotePort !== 443) throw Error();
          if (git?.recheck) await git.recheck();
          timeout.throwIfAborted();
          if (req.destroyed || tls.destroyed) throw Error();
          const token = authorize();
          req.setHeader(
            "Authorization",
            git ? `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` : `Bearer ${token}`,
          );
          req.end(body);
        } catch {
          req.destroy();
          fail(Error("permission_denied"));
        }
      });
    });
  });
};

const id = z.int().positive(),
  sha = z.string().regex(/^[a-f0-9]{40}$/);
const profile = z.object({ id, login: z.string().min(1).max(39) });
const repo = z.object({ id, full_name: z.string(), visibility: z.enum(["public", "private", "internal"]) });
const ref = z.object({ name: z.string(), commit: z.object({ sha }) });
const end = z.object({ ref: z.string(), sha, repo: z.object({ id }) });
const pull = z.object({
  number: id,
  user: z.object({ id }),
  head: end,
  base: end,
  body: z.string().nullable(),
  title: z.string(),
  draft: z.boolean().optional(),
});
const accounts = (credential: HostCredential) =>
  credential.provider === "github" &&
  safePluginText(credential.label) &&
  PluginPullAccount.shape.label.safeParse(credential.label).success &&
  credential.kind === "api_key" &&
  (!credential.baseUrl ||
    credential.baseUrl === "https://api.github.com" ||
    credential.baseUrl === "https://api.github.com/") &&
  !credential.headerNames.length;
const publicAccount = (credential: HostCredential) => ({
  id: credential.id,
  label: credential.label,
  revision: digestOf(JSON.stringify([credential.id, credential.configRevision ?? credential.createdAt])),
});
function checkMatch(item: z.infer<typeof pull>, match: DraftMatch) {
  return (
    item.draft === true &&
    item.user.id === match.userId &&
    item.head.repo.id === match.repositoryId &&
    item.base.repo.id === match.repositoryId &&
    item.head.ref === match.head &&
    item.base.ref === match.base &&
    item.head.sha === match.headSha &&
    item.base.sha === match.baseSha &&
    digestOf(JSON.stringify([item.title, item.body])) === match.contentDigest &&
    item.body?.endsWith(`<!-- ramulus-draft:${match.marker} -->`)
  );
}

export function createGithubDrafts(
  vault: Vault,
  root: (workspace: string) => string,
  send: Exchange = exchange,
): DraftConnector {
  function authorize(r: AccountRequest, check: () => void) {
    return () => {
      const credential = vault.get(r.accountId);
      if (!credential || !accounts(credential) || !matchAccount([publicAccount(credential)], r))
        reject("scope_changed");
      const record = vault.readSecrets(r.accountId);
      const token = record?.secrets.apiKey ?? record?.secrets.token ?? record?.secrets.bearerToken;
      if (!token || !/^[A-Za-z0-9._-]{12,1024}$/.test(token) || Object.keys(record?.headers ?? {}).length)
        reject("permission_denied");
      check();
      return token;
    };
  }
  async function metadata(r: AccountRequest, signal: AbortSignal, check: () => void, push = false) {
    if (![r.repo, r.head, r.base].every(safePluginText)) reject("permission_denied");
    const call = (path: string) => {
      check();
      return send(path, authorize(r, check), signal);
    };
    const user = profile.parse(await call("/user"));
    const raw = await call(`/repos/${r.repo}`);
    const repository = repo.parse(raw);
    if (push) {
      const info = z
        .object({
          default_branch: z.string().min(1),
          archived: z.literal(false),
          disabled: z.literal(false),
          permissions: z.object({ push: z.literal(true) }),
        })
        .parse(raw);
      if (info.default_branch.toLowerCase() === r.head.toLowerCase()) reject("permission_denied");
    }
    if (repository.full_name !== r.repo) reject("scope_changed");
    return { userId: user.id, login: user.login, repositoryId: repository.id, visibility: repository.visibility };
  }
  return {
    ...githubPush({
      root,
      metadata: (r, signal, check) => metadata(r, signal, check, true),
      transfer: (r, signal, check, git) =>
        send(
          `/${r.repo}.git/${git.bytes ? "git-receive-pack" : "info/refs?service=git-receive-pack"}`,
          authorize(r, check),
          signal,
          undefined,
          git,
        ),
    }),
    async target(workspace, signal) {
      const branch = await localBranch(root(workspace), signal);
      return PluginPullTarget.parse({
        ...branch,
        accounts: vault.list().filter(accounts).map(publicAccount).slice(0, 64),
      });
    },
    async compare(workspace, r, signal, check) {
      if (![r.title, r.body, r.repo, r.head, r.base].every(safePluginText)) reject("permission_denied");
      const directory = root(workspace);
      const current = await localComparison(directory, r, signal);
      const remote = await metadata(r, signal, check);
      for (const [branch, expected] of [
        [r.base, current.baseSha],
        [r.head, current.headSha],
      ] as const) {
        const branchRef = ref.parse(
          await send(`/repos/${r.repo}/branches/${encodeURIComponent(branch)}`, authorize(r, check), signal),
        );
        if (branchRef.name !== branch || branchRef.commit.sha !== expected) reject("scope_changed");
      }
      // A fetch or workspace change while checking GitHub can invalidate
      // either end of the approved comparison, even when HEAD is unchanged.
      const latest = await localBranch(directory, signal);
      const baseSha = await localBase(directory, r.base, signal);
      if (
        root(workspace) !== directory ||
        baseSha !== current.baseSha ||
        latest.headSha !== current.headSha ||
        latest.repo !== current.repo ||
        latest.head !== current.head
      )
        reject("scope_changed");
      return { ...current, ...remote };
    },
    async find(r, match, signal, check) {
      const current = await metadata(r, signal, check);
      if (current.repositoryId !== match.repositoryId || current.userId !== match.userId) reject("scope_changed");
      const query = new URLSearchParams({
        state: "all",
        head: `${r.repo.split("/")[0]}:${match.head}`,
        base: match.base,
        per_page: "20",
      });
      const rows = z
        .array(z.unknown())
        .max(20)
        .parse(await send(`/repos/${r.repo}/pulls?${query}`, authorize(r, check), signal));
      const found = rows.flatMap((row) => {
        const info = pull.safeParse(row);
        return info.success && checkMatch(info.data, match) ? [info.data.number] : [];
      });
      return found.length === 1 ? (found[0] ?? null) : null;
    },
    async create(r, comparison, signal, beforeSend) {
      const payload = JSON.stringify({ draft: true, head: r.head, base: r.base, title: r.title, body: r.body });
      const created = pull.parse(await send(`/repos/${r.repo}/pulls`, authorize(r, beforeSend), signal, payload));
      if (
        created.draft !== true ||
        created.body !== r.body ||
        created.title !== r.title ||
        created.head.ref !== r.head ||
        created.base.ref !== r.base ||
        created.head.sha !== comparison.headSha ||
        created.base.sha !== comparison.baseSha ||
        created.user.id !== comparison.userId ||
        created.head.repo.id !== comparison.repositoryId ||
        created.base.repo.id !== comparison.repositoryId
      )
        reject("scope_changed");
      return created.number;
    },
  };
}
