import { execFile } from "node:child_process";
import {
  constants,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { PluginPatch } from "@ramulus/core";
import { digestOf } from "../application/plugins/build.ts";
import { type PluginStagePlan, reject } from "../application/plugins/context.ts";
import type { SelectedFile } from "../application/plugins/scripts.ts";
import { withWorkspaceGitWrite } from "../workspace/changes.ts";
import { readText, writeText } from "../workspace/files.ts";
import { hostGitLimiter } from "../workspace/git-limiter.ts";

const exec = promisify(execFile);

import { allowsStagedSource, safePluginText } from "./source-policy.ts";

export { allowsStagedSource, safePluginText } from "./source-policy.ts";

function git(root: string, signal: AbortSignal, index?: string, input?: string) {
  return async (...args: string[]) => {
    signal.throwIfAborted();
    try {
      const { stdout } = await hostGitLimiter.run(() => {
        const result = exec(
          "git",
          [
            "--no-optional-locks",
            "--no-pager",
            "--literal-pathspecs",
            "--no-replace-objects",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.splitIndex=false",
            "-c",
            "core.quotePath=false",
            "-c",
            "core.attributesFile=/dev/null",
            "-c",
            "protocol.allow=never",
            "-c",
            "submodule.recurse=false",
            ...args,
          ],
          {
            cwd: root,
            env: {
              PATH: "/usr/bin:/bin",
              LANG: "C",
              ...(index ? { GIT_INDEX_FILE: index } : {}),
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: "/dev/null",
              GIT_NO_LAZY_FETCH: "1",
              GIT_TERMINAL_PROMPT: "0",
              GIT_CEILING_DIRECTORIES: root,
            },
            signal,
            timeout: 4000,
            maxBuffer: 65536,
            encoding: "buffer",
          },
        );
        // A failed child can close stdin early. Its exit status and the returned
        // object ID determine success, never the stream's finish event.
        result.child.stdin?.on("error", () => {}).end(input);
        return result;
      }, signal);
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout);
    } catch {
      reject("scope_changed");
    }
  };
}

/** Read from immutable Git blobs. Never open a worktree path or invoke a project filter. */
export async function stagedPluginFile(
  root: string,
  path: string,
  scope: { text: boolean; diff: boolean; write?: boolean },
  signal: AbortSignal,
  bindIndex?: (guard: () => void, index: string, head: string, raw: string) => void,
): Promise<SelectedFile> {
  if (!allowsStagedSource(path) || !(scope.text || scope.diff)) reject("permission_denied");
  const run = git(root, signal);
  if ((await run("rev-parse", "--show-prefix")) !== "\n") reject("scope_changed");
  const index = scope.write ? await run("rev-parse", "--path-format=absolute", "--git-path", "index") : undefined;
  if (index && !/^\/[^\r\n]+\n$/.test(index)) reject("scope_changed");
  const indexPath = index?.slice(0, -1);
  const indexBefore = indexPath && indexIdentity(indexPath);
  const diff = [
    "diff",
    "--cached",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-renames",
    "--ignore-submodules=all",
  ];
  const identity = async () => {
    const raw = await run(...diff, "--raw", "-z", "--no-abbrev", "--", path);
    const [header, actual, tail, ...others] = raw.split("\0");
    const match =
      /^:(000000|100644|100755) (100644|100755) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) [AM]$/.exec(
        header ?? "",
      );
    if (!match || actual !== path || tail !== "" || others.length || !match[4]) reject("scope_changed");
    const head = await run("rev-parse", "--revs-only", "HEAD");
    if (head !== "" && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})\n$/.test(head)) reject("scope_changed");
    return { raw, head, blob: match[4] };
  };
  const before = await identity();
  const text = scope.text ? await run("cat-file", "blob", before.blob) : undefined;
  // Git appends a nearby source line to a hunk heading even with zero context.
  // A diff-only grant must not expose that line.
  const patch = scope.diff
    ? (await run(...diff, "--unified=0", "--no-indent-heuristic", "--inter-hunk-context=0", "--", path))
        .replace(/^[\s\S]*?(?=^@@ )/m, "")
        .replace(/^(@@ -[0-9,]+ \+[0-9,]+ @@)[^\n]*/gm, "$1")
    : undefined;
  if (
    (text !== undefined && !safePluginText(text)) ||
    (patch !== undefined && (!safePluginText(patch) || !/^@@ /m.test(patch) || /^Binary files /m.test(patch)))
  )
    reject("permission_denied");
  if (JSON.stringify(before) !== JSON.stringify(await identity())) reject("scope_changed");
  if (indexPath && indexBefore !== indexIdentity(indexPath)) reject("scope_changed");
  const disk = scope.write ? fileIdentity(root, path) : undefined;
  // Keep the index guard Host-local. Neither the index path nor the guard belongs in a guest payload.
  if (indexPath && bindIndex)
    bindIndex(
      () => {
        if (indexBefore !== indexIdentity(indexPath)) reject("scope_changed");
      },
      indexPath,
      before.head,
      before.raw,
    );
  const version = digestOf(JSON.stringify([before, path, text, patch, disk]));
  return { path, version, ...(text !== undefined ? { text } : {}), ...(patch !== undefined ? { diff: patch } : {}) };
}

function indexIdentity(index: string) {
  try {
    const st = lstatSync(index, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || realpathSync.native(index) !== index) reject("scope_changed");
    return digestOf([index, st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size].join("\n"));
  } catch {
    reject("scope_changed");
  }
}

function fileIdentity(root: string, path: string) {
  if (!allowsStagedSource(path)) reject("permission_denied");
  const target = join(realpathSync.native(root), path);
  if (realpathSync.native(target) !== target) reject("scope_changed");
  const st = lstatSync(target, { bigint: true });
  if (!st.isFile() || st.nlink !== 1n || st.size > 65536n || (st.mode & 0o7111n) !== 0n) reject("scope_changed");
  return digestOf([target, st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size, st.mode].join("\n"));
}

/** An accepted edit replaces one existing, unmodified text file. No staging, creation or deletion. */
export async function applyStagedEdit(
  root: string,
  patch: PluginPatch,
  diff: boolean,
  check: () => void,
  signal: AbortSignal,
  offerStage = false,
): Promise<PluginStagePlan | undefined> {
  const { before, after, path } = patch;
  if (!safePluginText(before) || !safePluginText(after) || before === after || !after.trim())
    reject("permission_denied");
  const identity = fileIdentity(root, path);
  let verifyIndex: (() => void) | undefined;
  let stageBase: { index: string; head: string; raw: string } | undefined;
  const selected = await stagedPluginFile(
    root,
    path,
    { text: true, diff, write: true },
    signal,
    (guard, index, head, raw) => {
      verifyIndex = guard;
      if (offerStage) stageBase = { index, head, raw };
    },
  );
  if (!verifyIndex) reject("scope_changed");
  if (selected.version !== patch.version || selected.text !== before || fileIdentity(root, path) !== identity)
    reject("scope_changed");
  check();
  const current = await readText(root, path);
  if (current.truncated || current.text !== before || current.path !== path) reject("scope_changed");
  const target = join(realpathSync.native(root), path);
  const authorize = (actual: string, temp?: string) => {
    signal.throwIfAborted();
    if (actual !== target || fileIdentity(root, path) !== identity) reject("scope_changed");
    if (temp) {
      const st = lstatSync(temp);
      if (
        !st.isFile() ||
        st.nlink !== 1 ||
        st.size !== Buffer.byteLength(after) ||
        realpathSync.native(temp) !== temp ||
        !readFileSync(temp).equals(Buffer.from(after))
      )
        reject("scope_changed");
    }
    check();
    if (!verifyIndex) reject("scope_changed");
    verifyIndex();
  };
  authorize(target);
  await writeText(root, path, after, current.version, authorize);
  // Staging is optional. An unavailable ref, a detached HEAD or a concurrent
  // change must not turn an already completed working-copy edit into a failure.
  if (!stageBase || !/^:\d{6} 100644 /.test(stageBase.raw)) return;
  try {
    return await stagePlan(root, path, after, stageBase, verifyIndex, signal);
  } catch {
    return;
  }
}

/** Stage exactly the approved bytes in a private copy of the index. Never ask
 * git add to re-read the worktree, expand paths, run clean filters or hooks.
 * The ordinary Git lock only spans the final synchronous compare and rename. */
async function stagePlan(
  root: string,
  path: string,
  after: string,
  base: { index: string; head: string },
  verifyIndex: () => void,
  signal: AbortSignal,
): Promise<PluginStagePlan> {
  const { index, head } = base;
  const dir = dirname(index);
  const headFile = join(dir, "HEAD");
  const branchVersion = indexIdentity(headFile);
  const disk = fileIdentity(root, path);
  const checkFiles = () => {
    verifyIndex();
    if (
      indexIdentity(headFile) !== branchVersion ||
      fileIdentity(root, path) !== disk ||
      !readFileSync(join(root, path)).equals(Buffer.from(after))
    )
      reject("scope_changed");
  };
  const readTarget = async (signal: AbortSignal) => {
    const run = git(root, signal);
    const ref = await run("symbolic-ref", "HEAD");
    const branch = /^refs\/heads\/([^\r\n]{1,255})\n$/.exec(ref)?.[1];
    if (
      !branch ||
      !safePluginText(branch) ||
      (await run("rev-parse", "--revs-only", "HEAD")) !== head ||
      (await run("rev-parse", "--path-format=absolute", "--git-path", "index")) !== `${index}\n`
    )
      reject("scope_changed");
    checkFiles();
    return branch;
  };
  const branch = await readTarget(signal);
  return {
    branch,
    head: head.trim() || null,
    version: digestOf(JSON.stringify([indexIdentity(index), branchVersion, branch, head, disk])),
    apply: (check, signal) =>
      withWorkspaceGitWrite(root, async () => {
        check();
        if ((await readTarget(signal)) !== branch) reject("scope_changed");
        const run = git(root, signal);
        if ((await run("ls-files", "--unmerged", "-z")) || (await run("rev-parse", "--shared-index-path")))
          reject("scope_changed");
        checkFiles();
        check();
        const temp = mkdtempSync(join(dir, "ramulus-stage-"));
        const copy = join(temp, "index");
        const lock = `${index}.lock`;
        let held = false;
        try {
          copyFileSync(index, copy, constants.COPYFILE_EXCL);
          checkFiles();
          check();
          const oid = (await git(root, signal, copy, after)("hash-object", "-w", "--no-filters", "--stdin")).trim();
          if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) || (await run("cat-file", "blob", oid)) !== after)
            reject("scope_changed");
          const isolated = git(root, signal, copy);
          await isolated("update-index", "--cacheinfo", "100644", oid, path);
          if (
            (await isolated("ls-files", "--stage", "-z", "--", path)) !== `100644 ${oid} 0\t${path}\0` ||
            (await readTarget(signal)) !== branch
          )
            reject("scope_changed");
          // Do not overwrite an existing lock or remove one owned by another writer.
          try {
            linkSync(copy, lock);
          } catch {
            reject("scope_changed");
          }
          held = true;
          unlinkSync(copy);
          signal.throwIfAborted();
          check();
          checkFiles();
          renameSync(lock, index);
          held = false;
        } finally {
          if (held) unlinkSync(lock);
          rmSync(temp, { recursive: true, force: true });
        }
      }),
  };
}
