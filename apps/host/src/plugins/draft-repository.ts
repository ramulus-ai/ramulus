import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PluginBranch, type PluginPullRequest } from "@ramulus/core";
import { reject } from "../application/plugins/context.ts";
import { matchBranch } from "../application/plugins/pulls.ts";
import { hostGitLimiter } from "../workspace/git-limiter.ts";
import { allowsStagedSource, safePluginText } from "./source-policy.ts";

const execute = promisify(execFile);
const sha = /^[0-9a-f]{40}$/;
export async function readGitBytes(root: string, signal: AbortSignal, args: string[], input?: string) {
  signal.throwIfAborted();
  try {
    const { stdout } = await hostGitLimiter.run(() => {
      const result = execute(
        "git",
        [
          "--no-pager",
          "--no-optional-locks",
          "--no-replace-objects",
          "--literal-pathspecs",
          "-c",
          "protocol.allow=never",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.attributesFile=/dev/null",
          "-c",
          "core.quotePath=false",
          "-c",
          "submodule.recurse=false",
          "-c",
          "diff.noprefix=false",
          ...args,
        ],
        {
          env: {
            PATH: "/usr/bin:/bin",
            LANG: "C",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_NO_LAZY_FETCH: "1",
            GIT_ATTR_NOSYSTEM: "1",
          },
          cwd: root,
          encoding: "buffer",
          maxBuffer: input ? 1024 * 1024 : 65536,
          timeout: 3500,
          signal,
        },
      );
      if (input) {
        result.child.stdin?.on("error", () => {});
        result.child.stdin?.end(input);
      }
      return result;
    }, signal);
    return stdout;
  } catch {
    reject("scope_changed");
  }
}
function reader(root: string, signal: AbortSignal) {
  return async (...args: string[]) => {
    const bytes = await readGitBytes(root, signal, args);
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      reject("scope_changed");
    }
  };
}
export async function localBranch(root: string, signal: AbortSignal) {
  const read = reader(root, signal);
  if ((await read("rev-parse", "--show-prefix")) !== "\n") reject("scope_changed");
  const remote = await read("config", "--local", "--no-includes", "--get-all", "remote.origin.url");
  const origin =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?\n$/.exec(
      remote,
    );
  if (!origin) reject("scope_changed");
  const ref = await read("symbolic-ref", "--quiet", "HEAD");
  if (!ref.startsWith("refs/heads/")) reject("scope_changed");
  const result = PluginBranch.safeParse({
    repo: origin[1],
    head: ref.slice(11, -1),
    headSha: (await read("rev-parse", "--verify", "HEAD^{commit}")).trim(),
  });
  if (!result.success || !safePluginText(result.data.repo) || !safePluginText(result.data.head))
    reject("scope_changed");
  return result.data;
}

export async function localBase(root: string, base: string, signal: AbortSignal) {
  const read = reader(root, signal);
  const commit = (
    await read("rev-parse", "--verify", "--end-of-options", `refs/remotes/origin/${base}^{commit}`)
  ).trim();
  if (!sha.test(commit)) reject("scope_changed");
  return commit;
}

// Compare only local objects. No index, worktree content,
// external diff programs, checkout filters or project build steps.
export async function localComparison(
  root: string,
  r: Pick<PluginPullRequest, "repo" | "head" | "headSha" | "base">,
  signal: AbortSignal,
) {
  const target = await localBranch(root, signal);
  if (!matchBranch(target, r)) reject("scope_changed");
  const read = reader(root, signal);
  const baseSha = await localBase(root, r.base, signal);
  if (baseSha === target.headSha) reject("scope_changed");
  const mergeBase = (await read("merge-base", "--all", baseSha, target.headSha)).trim();
  if (!sha.test(mergeBase) || mergeBase === target.headSha) reject("scope_changed");
  if ((await read("rev-parse", "--is-shallow-repository")).trim() !== "false") reject("scope_changed");
  const commits = (await read("rev-list", "--max-count=33", "--reverse", target.headSha, "--not", baseSha))
    .trim()
    .split("\n");
  if (!commits.every((x) => sha.test(x)) || commits.length > 32 || commits.at(-1) !== target.headSha)
    reject("quota_exceeded");
  const args = [
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-renames",
    "--ignore-submodules=none",
    mergeBase,
    target.headSha,
    "--",
  ];
  const lines = (await read("diff", "--raw", "--no-abbrev", "-z", ...args)).split("\0");
  if (lines.pop() !== "" || !lines.length || lines.length > 64 || lines.length % 2) reject("quota_exceeded");
  for (let i = 0; i < lines.length; i += 2) {
    if (
      !/^:(?:000000|100644|100755) (?:000000|100644|100755) [a-f0-9]{40} [a-f0-9]{40} [AMD]$/.test(lines[i] ?? "") ||
      !allowsStagedSource(lines[i + 1] ?? "")
    )
      reject("permission_denied");
  }
  const diff = await read("diff", "--full-index", "--src-prefix=a/", "--dst-prefix=b/", "--unified=3", ...args);
  if (
    !safePluginText(diff) ||
    /^Binary files /m.test(diff) ||
    diff.match(/^diff --git /gm)?.length !== lines.length / 2
  )
    reject("permission_denied");
  return { ...target, base: r.base, baseSha, mergeBase, commits, diff };
}
