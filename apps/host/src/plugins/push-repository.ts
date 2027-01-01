import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import type { PluginPushRequest } from "@ramulus/core";
import { reject } from "../application/plugins/context.ts";
import { localBase, localBranch, localComparison, readGitBytes } from "./draft-repository.ts";
import { allowsStagedSource, safePluginText } from "./source-policy.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const types = { commit: 1, tree: 2, blob: 3 };
type Kind = keyof typeof types;

function text(data: Buffer) {
  try {
    return utf8.decode(data);
  } catch {
    reject("permission_denied");
  }
}

function reviewable(value: string) {
  return (
    safePluginText(value) &&
    !/\p{Cf}|\b(?:token|secret|passwd|client[-_]?secret)\s*[:=]\s*['"]?[^\s'"]{6,}|\b(?:https?|ssh):\/\/[^/\s@]*:[^/\s@]+@/iu.test(
      value,
    )
  );
}

function verifyObject(id: string, kind: Kind, data: Buffer) {
  const digest = createHash("sha1").update(`${kind} ${data.length}\0`).update(data).digest("hex");
  if (digest !== id) reject("digest_mismatch");
}

// PACK v2, no deltas. Encode only the bytes checked here. No negotiation,
// revision traversal, tags, pack reuse, Git transport helpers or local hooks.
function packObject(kind: Kind, data: Buffer) {
  let size = data.length;
  let value = (types[kind] << 4) | (size & 15);
  const header: number[] = [];
  for (size >>>= 4; size; size >>>= 7) {
    header.push(value | 128);
    value = size & 127;
  }
  header.push(value);
  return Buffer.concat([Buffer.from(header), deflateSync(data, { level: 1 })]);
}

async function pack(root: string, signal: AbortSignal, commit: Buffer, objects: Map<string, Kind>) {
  if (objects.size > 128) reject("quota_exceeded");
  const raw = await readGitBytes(root, signal, ["cat-file", "--batch"], `${[...objects.keys()].join("\n")}\n`);
  const header = Buffer.alloc(12);
  header.write("PACK");
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(1 + objects.size, 8);
  const parts = [header, packObject("commit", commit)];
  let offset = 0;
  for (const [id, kind] of objects) {
    const end = raw.indexOf(10, offset);
    if (end < 0 || end - offset > 80) reject("invalid_source");
    const line = raw.toString("latin1", offset, end);
    const size = Number(line.split(" ")[2]);
    if (!Number.isSafeInteger(size) || size < 0 || line !== `${id} ${kind} ${size}`) reject("invalid_source");
    const data = raw.subarray(end + 1, end + 1 + size);
    offset = end + 2 + size;
    if (data.length !== size || raw[offset - 1] !== 10) reject("invalid_source");
    verifyObject(id, kind, data);
    if (kind === "blob" && !reviewable(text(data))) reject("permission_denied");
    parts.push(packObject(kind, data));
  }
  if (offset !== raw.length) reject("invalid_source");
  const bytes = Buffer.concat(parts);
  if (bytes.length > 1024 * 1024) reject("quota_exceeded");
  return Buffer.concat([bytes, createHash("sha1").update(bytes).digest()]);
}

export async function verifyPushRefs(root: string, r: PluginPushRequest, baseSha: string, signal: AbortSignal) {
  const target = await localBranch(root, signal);
  if (
    target.repo !== r.repo ||
    target.head !== r.head ||
    target.headSha !== r.headSha ||
    (await localBase(root, r.base, signal)) !== baseSha
  )
    reject("scope_changed");
}

export async function localPush(root: string, r: PluginPushRequest, signal: AbortSignal) {
  if (
    r.lookupOnly ||
    /^(?:main|master|head|release)(?:\/|$)/i.test(r.head) ||
    r.head.toLowerCase() === r.base.toLowerCase() ||
    !safePluginText(r.base)
  )
    reject("permission_denied");
  const names = text(await readGitBytes(root, signal, ["config", "--local", "--no-includes", "--name-only", "--list"]));
  if (
    /^(?:remote\.origin\.(?:pushurl|receivepack|mirror)|url\..+\.(?:insteadof|pushinsteadof)|include(?:if\..+)?\.path)$/im.test(
      names,
    )
  )
    reject("scope_changed");
  const comparison = await localComparison(root, r, signal);
  const { baseSha, headSha, mergeBase, commits } = comparison;
  if (baseSha !== mergeBase || commits.length !== 1 || commits[0] !== headSha) reject("scope_changed");
  const commit = await readGitBytes(root, signal, ["cat-file", "commit", headSha]);
  verifyObject(headSha, "commit", commit);
  const commitText = text(commit);
  const [tree, parent, author, committer, blank, ...message] = commitText.split("\n");
  const treeId = /^tree ([a-f0-9]{40})$/.exec(tree ?? "")?.[1];
  const identity = /^(?:author|committer) [^<>\t]{1,256} <[^<>\s@]+@[^<>\s@]+> [0-9]{1,11} [+-]\d{4}$/;
  if (
    !treeId ||
    parent !== `parent ${baseSha}` ||
    !author?.startsWith("author ") ||
    !identity.test(author) ||
    !committer?.startsWith("committer ") ||
    !identity.test(committer) ||
    blank !== "" ||
    !message.join("\n").trim() ||
    commit.length > 16384 ||
    commitText.includes("\r") ||
    !reviewable(commitText) ||
    !reviewable(comparison.diff)
  )
    reject("permission_denied");
  const objects = new Map<string, Kind>([[treeId, "tree"]]);
  // Include only the changed tree chain and post-image blobs. Reject an
  // empty or otherwise invisible directory that has no file in the patch.
  const raw = text(
    await readGitBytes(root, signal, [
      "diff-tree",
      "--no-commit-id",
      "-r",
      "-t",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "--ignore-submodules=none",
      "--no-ext-diff",
      "--no-textconv",
      "-z",
      baseSha,
      headSha,
      "--",
    ]),
  ).split("\0");
  if (raw.pop() !== "" || !raw.length || raw.length % 2 || raw.length > 256) reject("quota_exceeded");
  const files: string[] = [],
    directories: string[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    const row = /^:(000000|040000|100644|100755) (000000|040000|100644|100755) [a-f0-9]{40} ([a-f0-9]{40}) [AMD]$/.exec(
      raw[i] ?? "",
    );
    const path = raw[i + 1] ?? "";
    if (!row?.[3]) reject("permission_denied");
    const folder = row[1] === "040000" || row[2] === "040000";
    if (!folder && !allowsStagedSource(path)) reject("permission_denied");
    (folder ? directories : files).push(path);
    if (row[2] !== "000000") objects.set(row[3], folder ? "tree" : "blob");
  }
  if (
    files.length !== comparison.diff.match(/^diff --git /gm)?.length ||
    directories.some((dir) => !files.some((file) => file.startsWith(`${dir}/`)))
  )
    reject("permission_denied");
  const bytes = await pack(root, signal, commit, objects);
  return {
    comparison: { ...comparison, commitText, packDigest: createHash("sha256").update(bytes).digest("hex") },
    bytes,
  };
}
