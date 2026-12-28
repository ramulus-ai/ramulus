import {
  PluginCatalog as Catalog,
  HostAccessRoutes,
  PluginActivity,
  PluginAgentTools,
  PluginAutomationRequest,
  PluginAutomationReview,
  PluginAutomations,
  PluginChanges,
  PluginCommand,
  PluginDescription,
  PluginDetails,
  PluginDigest,
  PluginDirectoryListing,
  PluginDirectoryPage,
  PluginDirectoryReview,
  PluginDirectorySelection,
  PluginDraft,
  PluginDraftIndex,
  PluginEditingBase,
  PluginFrame,
  PluginGithubLink,
  PluginGithubReview,
  PluginImportTicket,
  PluginModelInput,
  PluginModelReview,
  type PluginNode,
  PluginProposal,
  PluginPullRequest,
  PluginPullReview,
  PluginPullTarget,
  PluginRegistryMode,
  PluginRegistryPage,
  PluginRegistryReview,
  PluginRegistrySelection,
  PluginRevision,
  PluginRun,
  PluginSelectionRequest,
  PluginSelectionReview,
  PluginSourceBundle,
  PluginSupport,
  PluginSyncQuery,
  PluginSyncReply,
  PluginTaskRequest,
  PluginTaskReview,
  PluginTextRequest,
  PluginTextResult,
  PluginTurnHookRequest,
  PluginTurnHookReview,
  PluginTurnHooks,
  PluginWorkspaceApplyRequest,
  PluginWorkspaceApplyResult,
  PluginWorkspaceBatchRequest,
  PluginWorkspacePreview,
  PluginWorkspaceRoot,
  PluginWorkspaceRootRequest,
  presentPluginFrame,
  Receipt,
  Routes,
  restrictedPluginBuild,
  storePluginSupport,
  storeRanking,
  WorkspaceChangesStreamEvent,
} from "@ramulus/core";
import { z } from "zod";
import { HostRequestError } from "./errors.ts";
import { readSse } from "./sse.ts";
import { StorePluginViews } from "./store-plugin-views.ts";

type Json = <S extends z.ZodType>(schema: S, path: string, init?: RequestInit) => Promise<z.infer<S>>;
type Stream = (path: string, signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>;
type PluginCommandType = PluginCommand["type"];
type PluginCommandInput<T extends PluginCommandType> = Omit<
  Extract<PluginCommand, { type: T }>,
  "type" | "commandId" | "workspaceId"
>;
const query = (route: string, workspaceId: string, params: Record<string, string> = {}) =>
  `${route}?${new URLSearchParams({ workspaceId, ...params })}`;

function checkedChanges(changes: PluginChanges, workspaceId: string, since: number) {
  if (changes.reset ? changes.events.length > 0 : changes.seq < since) throw new Error("Invalid plugin projection");
  let cursor = since;
  for (const event of changes.events) {
    if (event.workspaceId !== workspaceId || event.seq <= cursor || event.seq > changes.seq)
      throw new Error("Invalid plugin projection");
    cursor = event.seq;
  }
  return changes;
}

/** Bound to one authenticated Host client. Never persist frames, source, approvals or inputs. */
export function createPluginClient(
  json: Json,
  stream: Stream,
  viewNodes?: readonly PluginNode["kind"][],
  store = restrictedPluginBuild ? new StorePluginViews() : undefined,
) {
  const nodes = !restrictedPluginBuild && viewNodes ? new Set(viewNodes) : undefined;
  const availability = {
    ...(nodes ? { viewNodes: [...nodes].join(",") } : {}),
  };
  // Preserve a validated run envelope when a newer renderer is required.
  // Never pass unrecognized nodes, input handles or half a view to a consumer.
  const viewRun = restrictedPluginBuild
    ? PluginRun
    : PluginRun.extend({ frame: z.unknown().optional() }).transform<PluginRun>(({ frame: wire, ...run }) => {
        if (wire === undefined) return run;
        const decoded = PluginFrame.safeParse(wire).data;
        if (decoded && decoded.instance === run.runId && decoded.generation === run.generation) {
          const frame = nodes ? presentPluginFrame(decoded, nodes) : decoded;
          if (frame) return { ...run, frame };
        }
        const { runId, workspaceId, installationId, generation, actionId, status, mode, seq } = run;
        return {
          runId,
          workspaceId,
          installationId,
          generation,
          actionId,
          status,
          mode,
          seq,
          diagnostic: { code: "incompatible_contract", retry: "none" },
        };
      });
  const activity = PluginActivity.extend({ run: viewRun.nullable() });
  let scope = new AbortController();
  let author = new AbortController();
  function clearAuthor() {
    const previous = author;
    author = new AbortController();
    previous.abort();
  }
  let activityHint: boolean | null = null;
  const listeners = new Set<() => void>();
  const setActivityHint = (session: AbortSignal, value: boolean | null) => {
    if (session !== scope.signal || session.aborted || activityHint === value || activityHint === true) return;
    activityHint = value;
    for (const notify of listeners) notify();
  };
  // Only unsaved local text can survive a process replacement. Every
  // authorization change also invalidates the editing context.
  let editing = new AbortController();
  // Only this client's event stream can signal an active generation change.
  // A transport AbortError or a caller cancellation must not trigger another read.
  const generationChanged = new DOMException("Aborted", "AbortError");
  type Read = { workspace: string | null; promise: Promise<unknown>; controller: AbortController; readers: number };
  const reads = new Map<string, Read>();
  // Do not keep the result after settlement. Only the underlying request is shared.
  // Defer dispatch one microtask so a view detached during mount performs no I/O.
  const read: Json = async <S extends z.ZodType>(schema: S, path: string, init?: RequestInit): Promise<z.infer<S>> => {
    const signal = init?.signal ?? scope.signal;
    signal.throwIfAborted();
    let entry = reads.get(path);
    if (!entry) {
      const controller = new AbortController();
      const active = signalOf(controller.signal);
      const pending: Read = {
        workspace: new URLSearchParams(path.split("?")[1]).get("workspaceId"),
        controller,
        readers: 0,
        promise: Promise.resolve()
          .then(() => {
            active.throwIfAborted();
            if (!pending.readers) throw new DOMException("Aborted", "AbortError");
            return json(schema, path, { signal: active });
          })
          .finally(() => {
            if (reads.get(path) === pending) reads.delete(path);
          }),
      };
      reads.set(path, pending);
      entry = pending;
    }
    const request = entry;
    const readerSignal = AbortSignal.any([signal, request.controller.signal]);
    request.readers++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (--request.readers === 0 && reads.get(path) === request) {
        reads.delete(path);
        request.controller.abort();
      }
    };
    let abort: () => void = () => {};
    const interruption = new Promise<never>((_, reject) => {
      abort = () => {
        release();
        reject(readerSignal.reason);
      };
      readerSignal.addEventListener("abort", abort, { once: true });
    });
    try {
      const result = await Promise.race([request.promise, interruption]);
      readerSignal.throwIfAborted();
      return result as z.infer<S>;
    } finally {
      readerSignal.removeEventListener("abort", abort);
      release();
    }
  };
  function clear(reason?: "process-restart") {
    clearAuthor();
    if (reason !== "process-restart") {
      const old = editing;
      editing = new AbortController();
      old.abort();
    }
    const previous = scope;
    scope = new AbortController();
    reads.clear();
    store?.clear();
    activityHint = null;
    previous.abort();
    for (const notify of listeners) notify();
  }
  function signalOf(signal?: AbortSignal) {
    return signal ? AbortSignal.any([scope.signal, signal]) : scope.signal;
  }
  // Only for idempotent, identity-bound reads. Activation can race the next
  // GET and a catalog refresh can itself quarantine a release. Keep the original session
  // and caller signal, and never repeat the command or retry a second time.
  async function readCurrent<S extends z.ZodType>(schema: S, path: string, signal?: AbortSignal) {
    const active = signalOf(signal);
    const load = () => read(schema, path, { signal: active });
    const value = await load().catch((error: unknown) => {
      if (error !== generationChanged || active.aborted) throw error;
      return load();
    });
    active.throwIfAborted();
    return value;
  }
  const unavailable = (): Promise<never> => Promise.reject(new Error("unsupported_channel"));
  const newPluginCommandId = () => {
    const uuid = globalThis.crypto?.randomUUID?.();
    return `pplugin-${uuid ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`}`;
  };
  /** Send one validated plugin command through the normal Host command route.
   * The generated command ID is returned with the receipt so callers can
   * recover an interrupted response through their HostClient without ever
   * replaying a potentially effectful command. */
  const sendPluginCommand = async <T extends PluginCommandType>(
    workspaceId: string,
    type: T,
    input: PluginCommandInput<T>,
    signal?: AbortSignal,
    requestedCommandId?: string,
  ) => {
    const active = signalOf(signal);
    active.throwIfAborted();
    const id = requestedCommandId ?? newPluginCommandId();
    const command = PluginCommand.parse({ ...input, workspaceId, type, commandId: id });
    const receipt = await json(Receipt, Routes.commands, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(command),
      signal: active,
    });
    active.throwIfAborted();
    if (receipt.commandId !== id) throw new Error("scope_changed");
    return receipt;
  };
  const pluginCommand = async <T extends PluginCommandType>(
    workspaceId: string,
    type: T,
    input: PluginCommandInput<T>,
    signal?: AbortSignal,
  ) => {
    const receipt = await sendPluginCommand(workspaceId, type, input, signal);
    if (receipt.status !== "accepted" || !receipt.result) throw new Error(receipt.error?.code ?? "command_rejected");
    return receipt.result;
  };
  const catalog = (workspaceId: string) =>
    restrictedPluginBuild
      ? Catalog.transform<Catalog>(({ retained: _retained, ...page }) => ({
          ...page,
          items: page.items.filter((item) => storeRanking(item, workspaceId)),
          canManage: false,
          cursor: null,
        }))
      : Catalog;
  return {
    clear,
    clearAuthor,
    /** Typed command transport for plugin-only clients. This validates the
     * complete command against the current distribution schema before any
     * request is sent. The Host remains authoritative for authorization and
     * effects, and the receipt's command ID is never silently replaced. */
    command: <T extends PluginCommandType>(
      workspaceId: string,
      type: T,
      input: PluginCommandInput<T>,
      signal?: AbortSignal,
      requestedCommandId?: string,
    ) => sendPluginCommand(workspaceId, type, input, signal, requestedCommandId),
    /** Recover a command receipt after a transport interruption. A missing
     * receipt is represented as null so callers can keep the outcome unknown
     * instead of replaying a potentially effectful plugin command. */
    async getReceipt(commandId: string, signal?: AbortSignal) {
      try {
        const receipt = await json(Receipt, HostAccessRoutes.receipt(commandId), { signal: signalOf(signal) });
        if (receipt.commandId !== commandId) throw new Error("scope_changed");
        return receipt;
      } catch (error) {
        if (error instanceof HostRequestError && error.status === 404 && error.code === "receipt_not_found")
          return null;
        throw error;
      }
    },
    get authorSession() {
      return author.signal;
    },
    authoring: {
      snapshot: () => activityHint,
      observe(notify: () => void) {
        listeners.add(notify);
        return () => {
          listeners.delete(notify);
        };
      },
      receive: setActivityHint,
    },
    get editingSession() {
      return editing.signal;
    },
    get session() {
      return scope.signal;
    },
    textTrial: restrictedPluginBuild
      ? unavailable
      : async (workspaceId: string, request: PluginTextRequest, signal?: AbortSignal) =>
          json(PluginTextResult, query(Routes.pluginTextTrial, workspaceId), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(PluginTextRequest.parse(request)),
            signal: signalOf(signal),
          }),
    reviewModel: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, request: PluginModelInput, signal?: AbortSignal) =>
          json(PluginModelReview, query(Routes.pluginModelReview, workspaceId), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(PluginModelInput.parse(request)),
            signal: signalOf(signal),
          }),
    pullTarget: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, runId: string, signal?: AbortSignal) =>
          json(PluginPullTarget, query(Routes.pluginPullTarget, workspaceId), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(PluginTaskRequest.parse({ runId })),
            signal: signalOf(signal),
          }),
    reviewPull: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, request: PluginPullRequest, signal?: AbortSignal) =>
          json(PluginPullReview, query(Routes.pluginPullReview, workspaceId), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(PluginPullRequest.parse(request)),
            signal: signalOf(signal),
          }),
    reviewTest: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, runId: string, signal?: AbortSignal) =>
          json(PluginTaskReview, query(Routes.pluginTaskReview, workspaceId), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(PluginTaskRequest.parse({ runId })),
            signal: signalOf(signal),
          }),
    reviewTurnHook: restrictedPluginBuild
      ? unavailable
      : async (workspaceId: string, request: PluginTurnHookRequest, signal?: AbortSignal) => {
          const input = PluginTurnHookRequest.parse(request);
          const review = await json(PluginTurnHookReview, query(Routes.pluginTurnHookReview, workspaceId), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(input),
            signal: signalOf(signal),
          });
          if (
            review.workspaceId !== workspaceId ||
            review.agentId !== input.agentId ||
            review.hookId !== input.hookId ||
            review.installationId !== input.installationId ||
            review.actionId !== input.actionId ||
            review.maxRuns !== input.maxRuns ||
            review.hours !== input.hours ||
            Object.keys(review.input).length !== Object.keys(input.input).length ||
            Object.entries(input.input).some(([k, v]) => review.input[k] !== v)
          )
            throw new Error("scope_changed");
          return review;
        },
    openWorkspaceRoot: restrictedPluginBuild
      ? unavailable
      : async (workspaceId: string, rootPath: string, signal?: AbortSignal) => {
          const request = PluginWorkspaceRootRequest.parse({ rootPath });
          const result = await pluginCommand(workspaceId, "plugin.workspace.root.open", request, signal);
          const raw = result.workspaceRoot;
          if (!raw) throw new Error("incompatible_contract");
          const root = PluginWorkspaceRoot.parse(JSON.parse(raw));
          if (root.workspaceId !== workspaceId) throw new Error("scope_changed");
          return root;
        },
    previewWorkspaceBatch: restrictedPluginBuild
      ? unavailable
      : async (
          workspaceId: string,
          request: Omit<PluginWorkspaceBatchRequest, "handle"> & { handle: string },
          signal?: AbortSignal,
        ) => {
          const parsed = PluginWorkspaceBatchRequest.parse(request);
          const result = await pluginCommand(workspaceId, "plugin.workspace.batch.preview", parsed, signal);
          const raw = result.workspacePreview;
          if (!raw) throw new Error("incompatible_contract");
          const preview = PluginWorkspacePreview.parse(JSON.parse(raw));
          if (preview.workspaceId !== workspaceId || preview.handle !== parsed.handle) throw new Error("scope_changed");
          return preview;
        },
    applyWorkspaceBatch: restrictedPluginBuild
      ? unavailable
      : async (workspaceId: string, request: PluginWorkspaceApplyRequest, signal?: AbortSignal) => {
          const parsed = PluginWorkspaceApplyRequest.parse(request);
          const result = await pluginCommand(workspaceId, "plugin.workspace.batch.apply", parsed, signal);
          const applied = PluginWorkspaceApplyResult.parse(result);
          if (applied.requestDigest !== parsed.requestDigest || applied.handle !== parsed.handle)
            throw new Error("scope_changed");
          return applied;
        },
    turnHooks: restrictedPluginBuild
      ? unavailable
      : async (workspaceId: string, signal?: AbortSignal) => {
          const items = await read(PluginTurnHooks, query(Routes.pluginTurnHooks, workspaceId), {
            signal: signalOf(signal),
          });
          if (items.some((item) => item.workspaceId !== workspaceId)) throw new Error("scope_changed");
          return items;
        },
    reviewAutomation: restrictedPluginBuild
      ? unavailable
      : async (workspaceId: string, request: PluginAutomationRequest, signal?: AbortSignal) => {
          const input = PluginAutomationRequest.parse(request);
          const review = await json(PluginAutomationReview, query(Routes.pluginAutomationReview, workspaceId), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(input),
            signal: signalOf(signal),
          });
          if (
            review.workspaceId !== workspaceId ||
            review.scheduleId !== input.scheduleId ||
            review.installationId !== input.installationId ||
            review.actionId !== input.actionId ||
            review.maxRuns !== input.maxRuns ||
            review.hours !== input.hours ||
            Object.keys(review.input).length !== Object.keys(input.input).length ||
            Object.entries(input.input).some(([k, v]) => review.input[k] !== v)
          )
            throw new Error("scope_changed");
          return review;
        },
    automations: restrictedPluginBuild
      ? unavailable
      : async (workspaceId: string, signal?: AbortSignal) => {
          const items = await read(PluginAutomations, query(Routes.pluginAutomations, workspaceId), {
            signal: signalOf(signal),
          });
          if (items.some((item) => item.workspaceId !== workspaceId)) throw new Error("scope_changed");
          return items;
        },
    reviewSelection: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, request: PluginSelectionRequest, signal?: AbortSignal) =>
          json(PluginSelectionReview, query(Routes.pluginSelectionReview, workspaceId), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(PluginSelectionRequest.parse(request)),
            signal: signalOf(signal),
          }),
    activity: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, agentId: string, signal?: AbortSignal) =>
          read(
            activity,
            query(Routes.pluginActivity, workspaceId, {
              agentId,
            }),
            {
              signal: signalOf(signal),
            },
          ),
    capabilities: (signal?: AbortSignal) =>
      read(
        restrictedPluginBuild ? PluginSupport.transform(storePluginSupport) : PluginSupport,
        Routes.pluginCapabilities,
        { signal: signalOf(signal) },
      ),
    tools: (workspaceId: string, signal?: AbortSignal) =>
      read(PluginAgentTools, query(Routes.pluginTools, workspaceId), { signal: signalOf(signal) }),
    list(workspaceId: string, cursor?: string, signal?: AbortSignal) {
      const path = query(Routes.pluginInstallations, workspaceId, {
        ...(cursor ? { cursor } : {}),
        ...availability,
      });
      return read(catalog(workspaceId), path, { signal: signalOf(signal) });
    },
    details: restrictedPluginBuild
      ? unavailable
      : async (workspaceId: string, id: string, signal?: AbortSignal) => {
          const details = await readCurrent(
            PluginDetails,
            query(Routes.pluginDetails(id), workspaceId, {
              ...availability,
            }),
            signal,
          );
          if (details.installation.workspaceId !== workspaceId || details.installation.installationId !== id)
            throw new Error("scope_changed");
          return details;
        },
    describe: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, id: string, action: string, signal?: AbortSignal) =>
          read(PluginDescription, query(Routes.pluginAction(id, action), workspaceId, availability), {
            signal: signalOf(signal),
          }),
    async run(workspaceId: string, id: string, signal?: AbortSignal) {
      const path = query(Routes.pluginRun(id), workspaceId);
      const run = await readCurrent(viewRun, path, signal);
      if (store) return store.observe(run, workspaceId, id);
      if (run.workspaceId !== workspaceId || run.runId !== id) throw new Error("unsupported_channel");
      return run;
    },
    conversationDrafts: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, agentId: string, signal?: AbortSignal) =>
          read(PluginDraftIndex, query(`${Routes.pluginActivity}/${encodeURIComponent(agentId)}/drafts`, workspaceId), {
            signal: signalOf(signal),
          }),
    drafts: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, signal?: AbortSignal) =>
          read(PluginDraftIndex, query(Routes.pluginDrafts, workspaceId), { signal: signalOf(signal) }),
    editingBase: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, id: string, signal?: AbortSignal) =>
          read(PluginEditingBase, query(`${Routes.pluginDraft(id)}/editing`, workspaceId), {
            signal: signalOf(signal),
          }),
    draftActivity: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, id: string, signal?: AbortSignal, agentId?: string) =>
          read(
            activity,
            query(`${Routes.pluginDraft(id)}/activity`, workspaceId, {
              ...(agentId !== undefined ? { agentId } : {}),
            }),
            {
              signal: signalOf(signal),
            },
          ),
    exportSource: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, id: string, revision: number, signal?: AbortSignal) =>
          read(PluginSourceBundle, query(`${Routes.pluginDraft(id)}/revisions/${revision}/source`, workspaceId), {
            signal: signalOf(signal),
          }),
    personalSync: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, request: PluginSyncQuery, signal?: AbortSignal) =>
          json(PluginSyncReply, query(Routes.pluginSync, workspaceId), {
            method: "POST",
            body: JSON.stringify(PluginSyncQuery.parse(request)),
            headers: { "content-type": "application/json" },
            signal: signalOf(signal),
          }),
    directory: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, after?: string, signal?: AbortSignal) =>
          json(PluginDirectoryPage, query(Routes.pluginDirectory, workspaceId), {
            method: "POST",
            body: JSON.stringify(PluginDirectoryListing.parse({ list: true, after })),
            headers: { "content-type": "application/json" },
            signal: signalOf(signal),
          }),
    prepareDirectory: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, ref: PluginDirectorySelection, signal?: AbortSignal) =>
          json(PluginDirectoryReview, query(Routes.pluginDirectory, workspaceId), {
            method: "POST",
            body: JSON.stringify(PluginDirectorySelection.parse(ref)),
            headers: { "content-type": "application/json" },
            signal: signalOf(signal),
          }),
    registry: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, mode: PluginRegistryMode, signal?: AbortSignal) =>
          json(PluginRegistryPage, query(Routes.pluginRegistry, workspaceId), {
            method: "POST",
            body: JSON.stringify(PluginRegistryMode.parse(mode)),
            headers: { "content-type": "application/json" },
            signal: signalOf(signal),
          }),
    prepareRegistry: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, ref: PluginRegistrySelection, signal?: AbortSignal) =>
          json(PluginRegistryReview, query(Routes.pluginRegistry, workspaceId), {
            method: "POST",
            body: JSON.stringify(PluginRegistrySelection.parse(ref)),
            headers: { "content-type": "application/json" },
            signal: signalOf(signal),
          }),
    prepareGithub: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, link: string, signal?: AbortSignal) =>
          json(PluginGithubReview, query(Routes.pluginGithubSource, workspaceId), {
            method: "POST",
            body: JSON.stringify(PluginGithubLink.parse(link)),
            headers: { "content-type": "application/json" },
            signal: signalOf(signal),
          }),
    prepareSource: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, raw: string, signal?: AbortSignal) =>
          json(PluginImportTicket, query(Routes.pluginSourceImport, workspaceId), {
            method: "POST",
            body: raw,
            headers: { "content-type": "application/json" },
            signal: signalOf(signal),
          }),
    revision: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, id: string, revision: number, path?: string, signal?: AbortSignal) =>
          read(
            PluginRevision,
            query(`${Routes.pluginDraft(id)}/revisions/${revision}`, workspaceId, path ? { path } : {}),
            { signal: signalOf(signal) },
          ),
    draft: restrictedPluginBuild
      ? unavailable
      : async (workspaceId: string, id: string, signal?: AbortSignal) => {
          const draft = await readCurrent(PluginDraft, query(Routes.pluginDraft(id), workspaceId), signal);
          if (draft.workspaceId !== workspaceId || draft.draftId !== id) throw new Error("scope_changed");
          return draft;
        },
    proposal: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, id: string, signal?: AbortSignal) =>
          read(PluginProposal, query(Routes.pluginProposal(id), workspaceId), {
            signal: signalOf(signal),
          }),
    upload: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, id: string, source: string, signal?: AbortSignal) =>
          json(z.strictObject({ blobId: PluginDigest }), query(Routes.pluginBlob(id), workspaceId), {
            method: "POST",
            body: source,
            // Preserve the author's UTF-8 bytes. Browser cookie sessions require
            // a non-simple content type for this raw upload.
            headers: { "content-type": "application/octet-stream" },
            signal: signalOf(signal),
          }),
    changes: (workspaceId: string, since: number, signal?: AbortSignal) =>
      read(PluginChanges, query(Routes.pluginChanges, workspaceId, { since: String(since) }), {
        signal: signalOf(signal),
      }).then((changes) => {
        const checked = checkedChanges(changes, workspaceId, since);
        return store?.project(workspaceId, checked) ?? checked;
      }),
    async *events(workspaceId: string, since: number, signal: AbortSignal) {
      const active = signalOf(signal);
      const path = query(Routes.events, workspaceId, { plugins: "1", stream: "plugins", since: String(since) });
      const body = await stream(path, active);
      for await (const msg of readSse(body, active, { readTimeoutMs: 45000 })) {
        if (msg.event !== "plugins") continue;
        const checked = checkedChanges(PluginChanges.parse(JSON.parse(msg.data)), workspaceId, since);
        const changes = store?.project(workspaceId, checked) ?? checked;
        since = changes.seq;
        let activated = false;
        let withdrawn = changes.reset;
        let expiredRuns: Set<string> | undefined;
        for (const event of changes.events) {
          if (event.type === "plugin.installation.changed") {
            if (event.status === "active") activated = true;
            else {
              withdrawn = true;
            }
          } else if (event.type === "plugin.access.changed") {
            // The activation transaction can also expire a previous frame.
            // Only a known run expiry can be scoped to an individual read.
            if (event.status === "expired" && event.resourceId.startsWith("prun-")) {
              expiredRuns ??= new Set();
              expiredRuns.add(Routes.pluginRun(event.resourceId));
            } else {
              withdrawn = true;
            }
          }
        }
        if (withdrawn || activated || expiredRuns) {
          // A response started before the policy or generation changed must
          // never reach a mounted consumer, even if the transport ignores abort.
          for (const [key, entry] of reads) {
            if (entry.workspace !== workspaceId) continue;
            reads.delete(key);
            const path = key.split("?")[0] ?? key;
            const refresh = !store && activated && !withdrawn && !expiredRuns?.has(path);
            entry.controller.abort(refresh ? generationChanged : undefined);
          }
        }
        yield changes;
      }
    },
    /**
     * Subscribe to the Host's existing authorized workspace change stream.
     * This only emits invalidation metadata. Callers must perform an explicit
     * read through Host APIs before using a changed path.
     */
    async *watchWorkspaceFiles(workspaceId: string, since?: number, signal?: AbortSignal) {
      const active = signalOf(signal);
      const streamId = newPluginCommandId();
      const params = new URLSearchParams({ streamId, workspaceId, workspaceFiles: "1" });
      if (since !== undefined) params.set("since", String(since));
      const path = `${Routes.events}?${params}`;
      const body = await stream(path, active);
      for await (const msg of readSse(body, active, { readTimeoutMs: 45_000 })) {
        if (msg.event !== "workspace") continue;
        let raw: unknown;
        try {
          raw = JSON.parse(msg.data);
        } catch {
          throw new Error("incompatible_contract");
        }
        const event = WorkspaceChangesStreamEvent.safeParse(raw);
        if (!event.success || event.data.workspaceId !== workspaceId) throw new Error("scope_changed");
        yield event.data;
      }
    },
  };
}
export type PluginClient = ReturnType<typeof createPluginClient>;
