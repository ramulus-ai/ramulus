import { join } from "node:path";
import { type HostClient, newCommandId } from "@ramulus/client";
import {
  type PluginDraft,
  type PluginDraftProgress,
  type PluginEditingBase,
  pluginSourceLimits,
  pluginSourceManifest,
  validPluginPaths,
} from "@ramulus/core";
import { resolveRamulusPaths } from "@ramulus/host-service/paths";
import { assertReceiptAccepted, CliError, EXIT_CONFLICT, EXIT_ERROR, EXIT_UNKNOWN } from "../framework/envelope.ts";
import { cliText } from "../i18n.ts";
import { DraftFiles, sourceHash } from "./plugin-files.ts";

type Source = Pick<DraftFiles, "observe" | "read" | "fingerprint">;
type Batch = ReadonlyMap<string, string>;

// One active checkpoint plus one pending rescan. Never queue file contents or
// trust a platform watcher to report every rename or intermediate write.
export function followDraftFiles(
  files: Source,
  duration: number,
  signal: AbortSignal,
  save: (input: Batch) => Promise<void>,
) {
  return new Promise<void>((resolve, reject) => {
    let first: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let scanning = false;
    let retries = 0;
    let closing = false;
    let stopped = false;
    let fingerprint = files.fingerprint();
    const notify = () => {
      if (stopped || closing) return;
      const now = performance.now();
      first ??= now;
      clearTimeout(timer);
      timer = setTimeout(scan, Math.max(0, Math.min(150, 500 - (now - first))));
    };
    const finish = (failure?: unknown) => {
      if (stopped) return;
      stopped = true;
      close();
      clearTimeout(timer);
      clearInterval(rescan);
      clearTimeout(deadline);
      signal.removeEventListener("abort", cancel);
      if (failure) reject(failure);
      else resolve();
    };
    async function scan() {
      if (stopped || scanning) return;
      scanning = true;
      const finalPass = closing;
      clearTimeout(timer);
      first = undefined;
      try {
        let batch: Batch;
        try {
          const current = files.fingerprint();
          batch = files.read();
          if (files.fingerprint() !== current) throw Error("source_changed");
          fingerprint = current;
          retries = 0;
        } catch (error) {
          // Atomic saves may replace the inode while it is being read. Retry
          // only the local read, never an upload or uncertain command.
          if (
            error instanceof Error &&
            (error.message === "source_changed" || ("code" in error && error.code === "ENOENT")) &&
            !signal.aborted &&
            retries++ < 3
          ) {
            timer = setTimeout(scan, 150);
            return;
          }
          throw error;
        }
        if (!signal.aborted) await save(batch);
      } catch (error) {
        finish(error);
        return;
      } finally {
        scanning = false;
      }
      if (signal.aborted || finalPass) finish();
      else if (closing) void scan();
      else if (first !== undefined) notify();
    }
    function cancel() {
      closing = true;
      clearTimeout(timer);
      if (!scanning) finish();
    }
    const close = files.observe(notify);
    const rescan = setInterval(() => {
      if (closing || scanning || first !== undefined) return;
      try {
        if (files.fingerprint() !== fingerprint) notify();
      } catch (error) {
        finish(error);
      }
    }, 1000);
    const deadline = setTimeout(() => {
      closing = true;
      if (!scanning) void scan();
    }, duration);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    else notify();
  });
}

type Options = {
  client: HostClient;
  env: NodeJS.ProcessEnv;
  workspaceId: string;
  draftId: string;
  baseRevision: number;
  paths: string[];
  seconds: number;
  emit: (
    event:
      | { type: "ready"; directory: string; revision: number }
      | { type: "saved"; revision: number; commandId: string }
      | {
          type: "progress";
          revision: number;
          status: PluginDraft["status"];
          detail?: PluginDraftProgress["detail"];
        },
  ) => void;
  signal: AbortSignal;
};

export async function watchDraft({
  client,
  env,
  workspaceId,
  draftId,
  baseRevision,
  paths,
  seconds,
  emit,
  signal,
}: Options) {
  const api = client.plugins;
  const conflict = () =>
    new CliError({
      exitCode: EXIT_CONFLICT,
      code: "draft_conflict",
      message: cliText(
        "The saved draft changed. Review it before saving again.",
        "已保存的草稿发生了变化。请先对比，再保存。",
        env,
      ),
    });
  const invalid = () =>
    new CliError({
      exitCode: EXIT_ERROR,
      code: "invalid_source",
      message: cliText(
        "Check the private edit folder and the selected UTF-8 files. Links and oversized files cannot be saved.",
        "请检查私人编辑目录和选定的 UTF-8 文件。链接和超限文件无法保存。",
        env,
      ),
    });
  if (!api) throw invalid();
  const support = await api.capabilities(signal);
  if (!support.features.includes("draft-watch"))
    throw new CliError({
      exitCode: EXIT_ERROR,
      code: "unsupported",
      message: cliText("This Host supports explicit checkpoints only.", "此 Host 仅支持显式保存。", env),
    });
  const head = await api.editingBase(workspaceId, draftId, signal);
  let revision = baseRevision;
  const digests = new Map(head.files.map((f) => [f.path, f.blobId]));
  const manifestDigest = () =>
    sourceHash(pluginSourceManifest([...digests].map(([path, blobId]) => ({ path, blobId }))));
  const check = (next: PluginEditingBase) => {
    if (
      next.hostId !== head.hostId ||
      next.dataEpoch !== head.dataEpoch ||
      next.draftId !== draftId ||
      next.workspaceId !== workspaceId ||
      next.revision !== revision ||
      next.files.length !== digests.size ||
      sourceHash(pluginSourceManifest(next.files)) !== manifestDigest() ||
      (next.sourceDigest !== undefined && next.sourceDigest !== manifestDigest()) ||
      (next.sourceDigest === undefined && revision > 0)
    )
      throw conflict();
  };
  check(head);
  if (!validPluginPaths([...new Set([...digests.keys(), ...paths])])) throw invalid();
  const initial = new Map<string, string>();
  let bytes = 0;
  for (const path of paths) {
    const hash = digests.get(path);
    if (hash === undefined) continue;
    const item = await api.revision(workspaceId, draftId, revision, path, signal);
    if (item.revision !== revision || item.source === undefined || sourceHash(item.source) !== hash) throw invalid();
    bytes += Buffer.byteLength(item.source);
    if (bytes > pluginSourceLimits.bytes) throw invalid();
    initial.set(path, item.source);
  }
  signal.throwIfAborted();
  let saved = 0;
  let folder: DraftFiles;
  try {
    folder = new DraftFiles(join(resolveRamulusPaths(env, undefined, "cli").cliDir, "plugin-drafts"), paths, initial);
  } catch {
    throw invalid();
  }
  emit({ type: "ready", directory: folder.root, revision });
  const eventStop = new AbortController();
  const eventSignal = AbortSignal.any([signal, eventStop.signal]);
  // Keep local file watching independent from the event stream. A transient
  // reconnect failure must not discard a source change, while successful
  // events provide the same bounded build detail that the Workbench displays.
  const eventTask = (async () => {
    try {
      // The CLI can be newer than the Host it is paired with. Older clients
      // may expose draft-watch in capability metadata without having the
      // event helpers yet. Treat that as an optional enhancement and leave
      // the local watcher fully functional.
      const eventApi = api as typeof api & {
        drafts?: typeof api.drafts;
        events?: typeof api.events;
        draft?: typeof api.draft;
      };
      if (
        typeof eventApi.drafts !== "function" ||
        typeof eventApi.events !== "function" ||
        typeof eventApi.draft !== "function"
      )
        return;
      const snapshot = await eventApi.drafts(workspaceId, eventSignal);
      let cursor = snapshot.seq;
      for await (const changes of eventApi.events(workspaceId, cursor, eventSignal)) {
        cursor = changes.seq;
        for (const event of changes.events) {
          if (event.type !== "plugin.draft.changed" || event.resourceId !== draftId) continue;
          const current = await eventApi.draft(workspaceId, draftId, eventSignal);
          emit({
            type: "progress",
            revision: current.revision,
            status: current.status,
            ...(current.progress?.detail ? { detail: current.progress.detail } : {}),
          });
        }
      }
    } catch {
      // File watching remains useful offline. The next explicit checkpoint
      // still has its normal receipt and recovery path.
    }
  })();
  const save = async (batch: Batch) => {
    const edits = [...batch].filter(([name, source]) => sourceHash(source) !== digests.get(name));
    if (!edits.length || signal.aborted) return;
    const files: Array<{ path: string; blobId: string }> = [];
    try {
      check(await api.editingBase(workspaceId, draftId, signal));
      for (const [path, source] of edits) {
        if (signal.aborted) return;
        const { blobId } = await api.upload(workspaceId, draftId, source, signal);
        if (blobId !== sourceHash(source)) throw invalid();
        files.push({ path, blobId });
      }
    } catch (error) {
      if (signal.aborted && !(error instanceof CliError) && !(error instanceof Error && "status" in error)) return;
      throw error;
    }
    if (signal.aborted) return;
    const commandId = newCommandId();
    const receipt = await client
      .command(
        "plugin.draft.checkpoint",
        {
          workspaceId,
          draftId,
          baseRevision: revision,
          editingBase: { hostId: head.hostId, dataEpoch: head.dataEpoch, sourceDigest: manifestDigest() },
          files,
          deletes: [],
        },
        commandId,
      )
      .catch(() => client.getReceipt?.(commandId).catch(() => null));
    if (!receipt || receipt.commandId !== commandId)
      throw new CliError({
        exitCode: EXIT_UNKNOWN,
        code: "outcome_unknown",
        commandId,
        message: cliText("Check the checkpoint receipt before saving again.", "请先核对保存回执，再次保存。", env),
      });
    assertReceiptAccepted(receipt, "plugin draft watch");
    if (receipt.result?.draftId !== draftId || receipt.result.revision !== String(revision + 1)) throw conflict();
    for (const file of files) digests.set(file.path, file.blobId);
    if (receipt.result.sourceDigest !== manifestDigest()) throw conflict();
    saved++;
    revision++;
    emit({ type: "saved", revision, commandId });
  };
  try {
    await followDraftFiles(folder, seconds * 1000, signal, save);
    const unsaved = [...folder.read()].some(([path, source]) => sourceHash(source) !== digests.get(path));
    return { draftId, revision, saved, directory: folder.root, unsaved, stopped: signal.aborted };
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (error instanceof Error && "status" in error) throw error;
    throw invalid();
  } finally {
    eventStop.abort();
    await eventTask;
  }
}
