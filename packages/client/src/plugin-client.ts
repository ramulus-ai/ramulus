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
  PluginGuide,
  PluginImportTicket,
  PluginMeasurementRequest,
  PluginMeasurementReviews,
  PluginModelInput,
  PluginModelReview,
  type PluginNode,
  PluginPageProgram,
  PluginProposal,
  PluginPullRequest,
  PluginPullReview,
  PluginPullTarget,
  PluginPushRequest,
  PluginPushReview,
  type PluginRegistryEntry,
  PluginRegistryMode,
  PluginRegistryPage,
  PluginRegistryReview,
  PluginRegistrySelection,
  PluginRevision,
  PluginRun,
  PluginSelectionRequest,
  PluginSelectionReview,
  PluginSourceAccess,
  PluginSourceBundle,
  type PluginSourceComparison,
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
  PluginWorkspacePreview,
  PluginWorkspaceReviewRequest,
  pluginRepository,
  presentPluginFrame,
  Receipt,
  Routes,
  remotePluginBuild,
  remotePluginInstallation,
  restrictedPluginBuild,
  storePluginSupport,
  storeRanking,
  verifyPluginBundle,
  WorkspaceChangesStreamEvent,
} from "@ramulus/core";
import { z } from "zod";
import { HostProtocolDecodeError, HostRequestError } from "./errors.ts";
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

/** Only the known expiry of one run can leave unrelated draft reviews open. */
export function isPluginRunExpiry(event: PluginChanges["events"][number]) {
  return event.type === "plugin.access.changed" && event.status === "expired" && event.resourceId.startsWith("prun-");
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
    ...(!restrictedPluginBuild ? { extensions: "1" } : {}),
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
  type Read = {
    workspace: string | null;
    promise: Promise<unknown>;
    controller: AbortController;
    invalidate: AbortController;
    readers: number;
  };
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
      // Android WebView can exit when successive access events cancel catalog
      // fetches. Reject all readers immediately, but let the obsolete GET finish
      // under the normal session and request deadline. No consumer receives it.
      const invalidate =
        remotePluginBuild && path.startsWith(`${Routes.pluginInstallations}?`) ? new AbortController() : controller;
      const pending: Read = {
        workspace: new URLSearchParams(path.split("?")[1]).get("workspaceId"),
        controller,
        invalidate,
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
    const readerSignal = AbortSignal.any([signal, request.invalidate.signal]);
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
  const branchTarget = (route: string) => (workspaceId: string, runId: string, signal?: AbortSignal) =>
    json(PluginPullTarget, query(route, workspaceId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(PluginTaskRequest.parse({ runId })),
      signal: signalOf(signal),
    });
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
    const body = JSON.stringify(command);
    store?.checkCommand(type, id, body);
    const receipt = await json(Receipt, Routes.commands, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: active,
    });
    active.throwIfAborted();
    if (receipt.commandId !== id) throw new Error("scope_changed");
    return receipt;
  };
  const catalog = (workspaceId: string) =>
    restrictedPluginBuild
      ? Catalog.transform<Catalog>(({ retained: _retained, ...page }) => ({
          ...page,
          items: page.items.filter(
            (item) =>
              storeRanking(item, workspaceId) || (remotePluginBuild && remotePluginInstallation(item, workspaceId)),
          ),
          canManage: false,
          cursor: remotePluginBuild ? page.cursor : null,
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
    measureTargets: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, installationId: string, actionId: string, signal?: AbortSignal) =>
          json(PluginMeasurementReviews, query(Routes.pluginMeasureTargets, workspaceId), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(PluginMeasurementRequest.parse({ installationId, actionId })),
            signal: signalOf(signal),
          }),
    pullTarget: restrictedPluginBuild ? unavailable : branchTarget(Routes.pluginPullTarget),
    pushTarget: restrictedPluginBuild ? unavailable : branchTarget(Routes.pluginPushTarget),
    reviewPush: restrictedPluginBuild
      ? unavailable
      : async (workspaceId: string, request: PluginPushRequest, signal?: AbortSignal) => {
          const input = PluginPushRequest.parse(request);
          const review = await json(PluginPushReview, query(Routes.pluginPushReview, workspaceId), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(input),
            signal: signalOf(signal),
          });
          if (
            review.status === "review" &&
            (input.lookupOnly ||
              review.repo !== input.repo ||
              review.base !== input.base ||
              review.head !== input.head ||
              review.headSha !== input.headSha)
          )
            throw new Error("scope_changed");
          return review;
        },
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
    reviewWorkspaceBatch: restrictedPluginBuild
      ? unavailable
      : async (workspaceId: string, request: PluginWorkspaceReviewRequest, signal?: AbortSignal) => {
          const input = PluginWorkspaceReviewRequest.parse(request);
          const preview = await json(PluginWorkspacePreview, query(Routes.pluginWorkspaceReview, workspaceId), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(input),
            signal: signalOf(signal),
          });
          if (
            preview.workspaceId !== workspaceId ||
            preview.runId !== input.runId ||
            preview.rootPath !== input.rootPath
          )
            throw new Error("scope_changed");
          return preview;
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
      : async (workspaceId: string, request: PluginSelectionRequest, signal?: AbortSignal) => {
          const input = PluginSelectionRequest.parse(request);
          const review = await json(PluginSelectionReview, query(Routes.pluginSelectionReview, workspaceId), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(input),
            signal: signalOf(signal),
          });
          const paths = [input.path, ...(input.paths ?? []).filter((path) => path !== input.path)];
          const first = review.files[0];
          if (
            !first ||
            review.path !== input.path ||
            first.version !== review.version ||
            first.text !== review.text ||
            first.diff !== review.diff ||
            review.files.length !== paths.length ||
            review.files.some((file, index) => file.path !== paths[index])
          )
            throw Error("scope_changed");
          return review;
        },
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
    tools: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, signal?: AbortSignal) =>
          read(PluginAgentTools, query(Routes.pluginTools, workspaceId, { actionDocs: "1" }), {
            signal: signalOf(signal),
          }),
    guide: restrictedPluginBuild
      ? unavailable
      : async (
          workspaceId: string,
          installationId: string,
          actionId: string,
          generation: number,
          signal?: AbortSignal,
        ) => {
          const result = await read(
            PluginGuide,
            query(Routes.pluginGuide, workspaceId, {
              installationId,
              actionId,
              generation: String(generation),
            }),
            { signal: signalOf(signal) },
          );
          if (
            result.workspaceId !== workspaceId ||
            result.installationId !== installationId ||
            result.actionId !== actionId ||
            result.generation !== generation
          )
            throw new Error("scope_changed");
          return result;
        },
    list(workspaceId: string, cursor?: string, signal?: AbortSignal) {
      const path = query(Routes.pluginInstallations, workspaceId, {
        ...(cursor ? { cursor } : {}),
        ...(remotePluginBuild ? { remoteViews: "1" } : {}),
        ...availability,
      });
      const remember = remotePluginBuild ? store?.catalogReader(workspaceId, cursor) : undefined;
      return read(catalog(workspaceId), path, { signal: signalOf(signal) }).then(remember);
    },
    details: restrictedPluginBuild
      ? unavailable
      : async (workspaceId: string, id: string, signal?: AbortSignal) => {
          const details = await readCurrent(
            PluginDetails,
            query(Routes.pluginDetails(id), workspaceId, {
              ...availability,
              remoteViews: "1",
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
          read(
            PluginDescription,
            query(Routes.pluginAction(id, action), workspaceId, { ...availability, actionDocs: "1" }),
            {
              signal: signalOf(signal),
            },
          ),
    pageProgram: restrictedPluginBuild
      ? unavailable
      : (workspaceId: string, frame: Pick<PluginFrame, "instance" | "generation" | "revision">, signal?: AbortSignal) =>
          read(
            PluginPageProgram,
            query(Routes.pluginPageProgram, workspaceId, {
              runId: frame.instance,
              generation: String(frame.generation),
              revision: String(frame.revision),
            }),
            { signal: signalOf(signal) },
          ),
    async run(workspaceId: string, id: string, signal?: AbortSignal) {
      const path = query(Routes.pluginRun(id), workspaceId);
      const run = await readCurrent(viewRun, path, signal).catch((error: unknown) => {
        // Protocol failures can occur before observe() sees the new frame.
        if (
          store &&
          (error instanceof HostProtocolDecodeError || error instanceof z.ZodError || error instanceof SyntaxError)
        )
          store.invalidate(workspaceId, id);
        throw error;
      });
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
    releaseSource: restrictedPluginBuild
      ? unavailable
      : (
          workspaceId: string,
          { handle, sourceDigest }: Pick<PluginImportTicket, "handle" | "sourceDigest">,
          signal?: AbortSignal,
        ) =>
          json(z.literal(true), query(Routes.pluginSourceImport, workspaceId), {
            method: "DELETE",
            body: JSON.stringify({ handle, sourceDigest }),
            headers: { "content-type": "application/json" },
            signal: signalOf(signal),
          }),
    compareSource: restrictedPluginBuild
      ? unavailable
      : async (workspaceId: string, ref: PluginSourceComparison, signal?: AbortSignal) => {
          const result = await json(PluginSourceAccess, query(Routes.pluginSourceComparison, workspaceId), {
            method: "POST",
            body: JSON.stringify(ref),
            headers: { "content-type": "application/json" },
            signal: signalOf(signal),
          });
          if (
            result.draftId !== ref.draftId ||
            result.revision !== ref.revision ||
            result.baseDigest !== ref.baseDigest ||
            result.sourceDigest !== ref.sourceDigest
          )
            throw Error("scope_changed");
          return result;
        },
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
            if (isPluginRunExpiry(event)) {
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
            entry.invalidate.abort(refresh ? generationChanged : undefined);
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
      if (restrictedPluginBuild) throw new Error("unsupported_channel");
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

/** Verify the exact selected source before offering an import. The caller owns the returned ticket. */
export async function reviewPluginRegistry(
  target: { api: PluginClient; workspaceId: string; session: AbortSignal },
  page: PluginRegistryPage,
  entry: PluginRegistryEntry,
  hashSource: (value: string) => Promise<string>,
  signal = target.session,
) {
  if (restrictedPluginBuild) throw Error("unsupported_channel");
  signal.throwIfAborted();
  const { registry } = page;
  if (
    !registry.entries.some(
      (item) => item.id === entry.id && item.bundleDigest === entry.bundleDigest && item.path === entry.path,
    )
  )
    throw Error("scope_changed");
  const result = await target.api.prepareRegistry(
    target.workspaceId,
    { revision: registry.revision, id: entry.id, bundleDigest: entry.bundleDigest },
    signal,
  );
  const { ticket, origin, bundle } = result;
  try {
    if (
      entry.sourceDigest !== bundle.sourceDigest ||
      entry.title !== bundle.title ||
      entry.files !== bundle.files.length ||
      ticket.files !== entry.files ||
      ticket.sourceDigest !== entry.sourceDigest ||
      ticket.title !== entry.title ||
      (registry.revision === 0
        ? origin !== undefined
        : !origin ||
          origin.kind !== "registry" ||
          origin.repository !== pluginRepository ||
          origin.repositoryId !== registry.repositoryId ||
          origin.ownerId !== registry.ownerId ||
          origin.commit !== registry.commit ||
          origin.sourceDigest !== entry.sourceDigest ||
          origin.path !== entry.id)
    )
      throw Error("scope_changed");
    await verifyPluginBundle(bundle, hashSource);
    if ((await hashSource(JSON.stringify(bundle))) !== entry.bundleDigest) throw Error("digest_mismatch");
    signal.throwIfAborted();
    return result;
  } catch (error) {
    void target.api.releaseSource(target.workspaceId, ticket, target.session).catch(() => {});
    throw error;
  }
}

/** A contribution needs the published bytes but never imports them into a draft. */
export async function readPublishedPlugin(
  api: PluginClient,
  workspaceId: string,
  page: PluginRegistryPage,
  entry: PluginRegistryEntry,
  hashSource: (value: string) => Promise<string>,
  signal = api.session,
) {
  if (!page.catalog || !page.registry.commit || page.status !== "current") throw Error("scope_changed");
  const session = api.session;
  const { ticket, bundle } = await reviewPluginRegistry({ api, workspaceId, session }, page, entry, hashSource, signal);
  await api.releaseSource(workspaceId, ticket, session).catch(() => {});
  signal.throwIfAborted();
  session.throwIfAborted();
  return bundle;
}
