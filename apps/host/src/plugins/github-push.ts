import { isDeepStrictEqual } from "node:util";
import { type PluginPushComparison, PluginPushRequest } from "@ramulus/core";
import { reject } from "../application/plugins/context.ts";
import type { DraftMatch } from "../application/plugins/pulls.ts";
import { localPush, verifyPushRefs } from "./push-repository.ts";

export type ReceivePack = { bytes?: Buffer; recheck?: () => Promise<void> };
type Metadata = Pick<PluginPushComparison, "userId" | "login" | "repositoryId" | "visibility">;
type Check = () => void;
interface GitHub {
  root(workspace: string): string;
  metadata(r: PluginPushRequest, signal: AbortSignal, check: Check): Promise<Metadata>;
  transfer(r: PluginPushRequest, signal: AbortSignal, check: Check, git: ReceivePack): Promise<unknown>;
}

// Only Git smart HTTP v0 with report-status. No side-band, push options,
// capabilities supplied by the workspace, or remote messages in the UI.
function packets(bytes: unknown) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 1024 * 1024) reject("scope_changed");
  const lines: string[] = [];
  for (let offset = 0; offset < bytes.length; ) {
    const header = bytes.toString("latin1", offset, offset + 4);
    if (!/^[a-f0-9]{4}$/.test(header)) reject("scope_changed");
    const size = Number.parseInt(header, 16);
    if (size !== 0 && (size <= 4 || size > 65520 || offset + size > bytes.length)) reject("scope_changed");
    lines.push(size ? bytes.toString("latin1", offset + 4, offset + size).replace(/\n$/, "") : "");
    offset += size || 4;
    if (lines.length > 16384) reject("quota_exceeded");
  }
  return lines;
}

function advertised(bytes: unknown, r: PluginPushRequest) {
  const lines = packets(bytes);
  if (lines.shift() !== "# service=git-receive-pack" || lines.shift() !== "" || lines.pop() !== "")
    reject("scope_changed");
  const first = lines[0]?.split("\0");
  const capabilities = first?.[1]?.split(" ");
  if (
    !first?.[0] ||
    first.length !== 2 ||
    !capabilities?.includes("report-status") ||
    capabilities.some((c) => c.startsWith("object-format=") && c !== "object-format=sha1")
  )
    reject("scope_changed");
  lines[0] = first[0];
  let base: string | undefined;
  let head: string | undefined;
  for (const line of lines) {
    const ref = /^([a-f0-9]{40}) (refs\/[^\s\0]+)$/.exec(line);
    if (!ref?.[2] || !ref[1]) reject("scope_changed");
    const name = ref[2];
    if (name === `refs/heads/${r.base}`) {
      if (base) reject("scope_changed");
      base = ref[1];
    }
    const target = `refs/heads/${r.head}`;
    if (
      name.toLowerCase().startsWith(`${target.toLowerCase()}/`) ||
      target.toLowerCase().startsWith(`${name.toLowerCase()}/`)
    )
      reject("scope_changed");
    if (name.toLowerCase() === target.toLowerCase()) {
      if (head || name !== target) reject("scope_changed");
      head = ref[1];
    }
  }
  return { base, head };
}

export function githubPush(github: GitHub) {
  async function prepare(workspace: string, request: PluginPushRequest, signal: AbortSignal, check: Check) {
    const r = PluginPushRequest.parse(request);
    const directory = github.root(workspace);
    check();
    const { comparison: local, bytes } = await localPush(directory, r, signal);
    check();
    const remote = await github.metadata(r, signal, check);
    check();
    const refs = advertised(await github.transfer(r, signal, check, {}), r);
    if (refs.head || refs.base !== local.baseSha) reject("scope_changed");
    const recheck = async () => {
      await verifyPushRefs(directory, r, local.baseSha, signal);
      if (github.root(workspace) !== directory) reject("scope_changed");
      signal.throwIfAborted();
      check();
    };
    await recheck();
    return { r, comparison: { ...local, ...remote }, bytes, recheck };
  }
  return {
    async comparePush(workspace: string, r: PluginPushRequest, signal: AbortSignal, check: Check) {
      return (await prepare(workspace, r, signal, check)).comparison;
    },
    async push(
      workspace: string,
      request: PluginPushRequest,
      comparison: PluginPushComparison,
      signal: AbortSignal,
      check: Check,
      beforeSend: (actual: PluginPushComparison) => void,
    ) {
      const current = await prepare(workspace, request, signal, check);
      if (!isDeepStrictEqual(current.comparison, comparison)) reject("scope_changed");
      // A zero old ID is a create-only compare-and-swap at the remote. No
      // advertised ref, local config or caller can provide a replacement ID.
      const { r } = current;
      const ref = `refs/heads/${r.head}`;
      const command = `${"0".repeat(40)} ${r.headSha} ${ref}\0report-status\n`;
      const length = (4 + Buffer.byteLength(command)).toString(16).padStart(4, "0");
      const bytes = Buffer.concat([Buffer.from(`${length}${command}0000`), current.bytes]);
      const reply = packets(
        await github.transfer(r, signal, () => beforeSend(current.comparison), { bytes, recheck: current.recheck }),
      );
      if (!isDeepStrictEqual(reply, ["unpack ok", `ok ${ref}`, ""])) reject("scope_changed");
    },
    async findPush(
      request: PluginPushRequest,
      match: Pick<DraftMatch, "repositoryId" | "userId" | "head" | "headSha">,
      signal: AbortSignal,
      check: Check,
    ) {
      const r = PluginPushRequest.parse(request);
      if (r.head !== match.head || r.headSha !== match.headSha) return false;
      const remote = await github.metadata(r, signal, check);
      if (remote.userId !== match.userId || remote.repositoryId !== match.repositoryId) reject("scope_changed");
      check();
      const refs = advertised(await github.transfer(r, signal, check, {}), r);
      check();
      return refs.head === match.headSha;
    },
  };
}
