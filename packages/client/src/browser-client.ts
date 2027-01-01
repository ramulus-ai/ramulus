// Typed Browser V1 Client SDK: session lifecycle, navigation, DOM/AX snapshots with incremental diffs,
// actions, JS eval, console/network logs, viewport/appearance, screenshots, waits, leases, and human handoff.
import {
  BROWSER_STREAM_TYPE,
  type BrowserActInput,
  BrowserActResult,
  type BrowserAppearanceOverride,
  BrowserBackendKind,
  BrowserBatchResult,
  type BrowserBatchStep,
  BrowserConsoleEntry,
  type BrowserCustomViewport,
  BrowserEvalResult,
  BrowserFrameReader,
  type BrowserHandoffKind,
  BrowserHandoffState,
  BrowserHarResult,
  BrowserInputLease,
  BrowserNetworkEntry,
  BrowserProfileInfo,
  type BrowserRawInputAction,
  BrowserRoutes,
  BrowserSession,
  BrowserSnapshotResult,
  BrowserStatus,
  type BrowserStreamMode,
  BrowserStreamTicket,
  type BrowserViewportPreset,
  type BrowserWaitInput,
  BrowserWaitResult,
  isLoopbackHostname,
  probeImageDimensionsFromBytes,
  type RouteKind,
  type RuntimeSessionLifecycle,
} from "@ramulus/core";
import { z } from "zod";
import { withBrowserReceipt } from "./browser-receipt.ts";
import { type BrowserVideoPlayback, browserVideoReceiver } from "./browser-video.ts";
import { WHEEL_PROGRESS_MS, wheelProgress } from "./browser-wheel.ts";
import { HostRequestError } from "./errors.ts";
import { viewerSocketBase, viewerSocketUrl } from "./viewer-websocket.ts";

export type { BrowserVideoPlayback } from "./browser-video.ts";

export type BrowserStreamFrame = {
  mime: string;
  width: number;
  height: number;
  viewportWidth?: number | undefined;
  viewportHeight?: number | undefined;
  timestamp: number;
} & (
  | {
      dataBase64: string;
      /** Local deadline for input on a polled screenshot. Change-driven streams may stay idle. */
      inputExpiresAt?: number;
      jpeg?: never;
      h264?: never;
      isKeyframe?: never;
    }
  | { jpeg: Uint8Array<ArrayBuffer>; dataBase64?: never; h264?: never; isKeyframe?: never }
  | { h264: Uint8Array<ArrayBuffer>; isKeyframe: boolean; dataBase64?: never; jpeg?: never }
);

const Screenshot = z.object({
  base64: z.string(),
  mime: z.string(),
  width: z.number().optional(),
  height: z.number().optional(),
  viewportWidth: z.number().optional(),
  viewportHeight: z.number().optional(),
  streamHttp: z.boolean().optional(),
});

const FIRST_FRAME_TIMEOUT_MS = 10_000;
const DIRECT_PREVIEW_DELAY_MS = 1_500;
const DIRECT_RETRY_DELAY_MS = 5_000;
// Allow one missed 2.5 s metered poll and time to deliver the following picture.
const SCREENSHOT_LIFETIME_MS = 6_000;
const DIRECT_ACTIVITY_RETRY_MS = 30_000;
const SCREENSHOT_FAILURE_LIMIT = 2;
const SOCKET_PROBE_MS = 3_000;
const TOUCH_PROBE_MS = 900;
const INPUT_BUFFER_LIMIT = 16 * 1024;
const INPUT_PREVIEW_MS = 180;
const InputAccepted = z.object({ ok: z.literal(true) });

function frameDimensions(data: string, mime: string) {
  try {
    const bytes = Uint8Array.from(atob(data.slice(0, 8192)), (ch) => ch.charCodeAt(0));
    return probeImageDimensionsFromBytes(bytes, mime);
  } catch {
    return null;
  }
}

export interface BrowserStreamCallbacks {
  getDisplayHz?(): 60 | 90 | 120 | undefined;
  /** A control grant or input write is still awaiting its HTTP response. */
  hasPendingInput?(): boolean;
  onFrame(frame: BrowserStreamFrame): void;
  onVideoTrack?(playback: BrowserVideoPlayback): void;
  onReconnecting?(): void;
  /** A rejected input does not invalidate the media stream. */
  onInputError?(error: Error): void;
  onReady?(info: { sessionId: string; backend: string }): void;
  onStreamMode?(info: { mode: BrowserStreamMode; fps: number }): void;
  onError?(error: Error): void;
  onClose?(reason?: string): void;
}

export interface BrowserStreamConnection {
  /** Claim control over HTTP, accepting a matching grant from this live stream. */
  takeControl?(): Promise<BrowserInputLease>;
  /** Check the control path during a touch, without claiming control or sending an action. */
  prepareInput?(): void;
  /** Only cumulative positions on the same live stream can safely overlap. */
  readonly canPipelineWheel?: boolean;
  /** The Host accepts up to three consecutive wheel samples per HTTP request. */
  readonly canBatchWheel?: boolean;
  sendInput(action: BrowserRawInputAction, signal?: AbortSignal): Promise<void>;
  sendCapabilities?(caps: { h264: boolean }): void;
  navigate(url: string): void;
  back(): void;
  forward(): void;
  reload(hard?: boolean): void;
  close(): void;
}

export interface BrowserOpenSessionOptions {
  hostKey?: string | null;
  workspaceId?: string | null;
  agentId?: string | null;
  url?: string;
  name?: string | null;
  customTitle?: string | null;
  profileId?: string;
  viewport?: BrowserViewportPreset;
  customViewport?: BrowserCustomViewport | null;
  rotated?: boolean;
  zoom?: number;
  appearance?: BrowserAppearanceOverride;
  lifecycle?: RuntimeSessionLifecycle;
  backend?: BrowserBackendKind | "auto";
  reuse?: boolean;
  lazy?: boolean;
}

export interface BrowserUpdateSessionPatch {
  workspaceId?: string | null;
  name?: string | null;
  customTitle?: string | null;
}

export interface BrowserSyncRendererStatePatch {
  url?: string;
  title?: string;
  favicon?: string | null;
  profileId?: string;
  viewport?: BrowserViewportPreset;
  customViewport?: BrowserCustomViewport | null;
  rotated?: boolean;
  zoom?: number;
  appearance?: BrowserAppearanceOverride;
  loading?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  audible?: boolean;
  muted?: boolean;
  consoleErrorCount?: number;
  networkErrorCount?: number;
  lastError?: string | null;
}

export interface BrowserSnapshotOptions {
  interactiveOnly?: boolean;
  selector?: string;
  maxNodes?: number;
  since?: number;
  screenshot?: "none" | "jpeg" | "png";
  fullPage?: boolean;
}

export interface BrowserViewportOptions {
  viewport?: BrowserViewportPreset;
  customViewport?: BrowserCustomViewport | null;
  rotated?: boolean;
  width?: number | null;
  height?: number | null;
  appearance?: BrowserAppearanceOverride;
  zoom?: number;
  settleMs?: number;
}

export interface BrowserClient {
  status(signal?: AbortSignal): Promise<BrowserStatus>;
  listProfiles?(signal?: AbortSignal): Promise<BrowserProfileInfo[]>;
  createProfile?(
    input: { id?: string; name: string; color?: string },
    signal?: AbortSignal,
  ): Promise<BrowserProfileInfo>;
  deleteProfile?(profileId: string, signal?: AbortSignal): Promise<void>;
  listSessions(workspaceId?: string | null, signal?: AbortSignal): Promise<BrowserSession[]>;
  getSession(sessionId: string, signal?: AbortSignal): Promise<BrowserSession>;
  openSession(opts?: BrowserOpenSessionOptions, signal?: AbortSignal): Promise<BrowserSession>;
  updateSession(sessionId: string, patch: BrowserUpdateSessionPatch, signal?: AbortSignal): Promise<BrowserSession>;
  syncState(sessionId: string, patch: BrowserSyncRendererStatePatch, signal?: AbortSignal): Promise<BrowserSession>;
  closeSession(sessionId: string, signal?: AbortSignal): Promise<void>;
  navigate(sessionId: string, url: string, signal?: AbortSignal): Promise<BrowserSession>;
  back(sessionId: string, signal?: AbortSignal): Promise<BrowserSession>;
  forward(sessionId: string, signal?: AbortSignal): Promise<BrowserSession>;
  reload(sessionId: string, opts?: { hard?: boolean }, signal?: AbortSignal): Promise<BrowserSession>;
  snapshot(sessionId: string, opts?: BrowserSnapshotOptions, signal?: AbortSignal): Promise<BrowserSnapshotResult>;
  act(sessionId: string, input: BrowserActInput, signal?: AbortSignal): Promise<BrowserActResult>;
  batch?(
    sessionId: string,
    steps: readonly BrowserBatchStep[],
    opts?: { includeSnapshot?: boolean },
    signal?: AbortSignal,
  ): Promise<BrowserBatchResult>;
  rawInput?(sessionId: string, action: BrowserRawInputAction, signal?: AbortSignal): Promise<{ ok: true }>;
  eval(sessionId: string, expression: string, signal?: AbortSignal): Promise<BrowserEvalResult>;
  console(
    sessionId: string,
    opts?: { level?: string; tail?: number; since?: number; signal?: AbortSignal },
  ): Promise<BrowserConsoleEntry[]>;
  network(
    sessionId: string,
    opts?: { failedOnly?: boolean; tail?: number; since?: number; signal?: AbortSignal },
  ): Promise<BrowserNetworkEntry[]>;
  har?(sessionId: string, signal?: AbortSignal): Promise<BrowserHarResult>;
  setViewport(sessionId: string, spec: BrowserViewportOptions, signal?: AbortSignal): Promise<BrowserSession>;
  screenshot(
    sessionId: string,
    opts?: { format?: "jpeg" | "png"; fullPage?: boolean; settleMs?: number; quality?: number; signal?: AbortSignal },
  ): Promise<z.infer<typeof Screenshot>>;
  wait(sessionId: string, input: BrowserWaitInput, signal?: AbortSignal): Promise<BrowserWaitResult>;
  emergencyStop?(sessionId: string, reason?: string, signal?: AbortSignal): Promise<BrowserSession>;
  issueStreamTicket?(sessionId: string, signal?: AbortSignal): Promise<BrowserStreamTicket>;
  connectStream?(
    sessionId: string,
    callbacks: BrowserStreamCallbacks,
    options?: { signal?: AbortSignal; WebSocketImpl?: typeof WebSocket },
  ): BrowserStreamConnection;
  takeControl(sessionId: string, signal?: AbortSignal): Promise<BrowserInputLease>;
  renewLease(sessionId: string, leaseId: string, signal?: AbortSignal): Promise<BrowserInputLease>;
  releaseControl(sessionId: string, leaseId: string, signal?: AbortSignal): Promise<void>;
  requestHandoff(
    sessionId: string,
    input: { reason: string; kind?: BrowserHandoffKind },
    signal?: AbortSignal,
  ): Promise<BrowserHandoffState>;
  resumeHandoff(
    sessionId: string,
    input?: { handoffId?: string; note?: string | null },
    signal?: AbortSignal,
  ): Promise<BrowserSession>;
  cancelHandoff(
    sessionId: string,
    input?: { handoffId?: string; note?: string | null },
    signal?: AbortSignal,
  ): Promise<BrowserSession>;
}

export interface BrowserClientDeps {
  baseUrl?: string;
  getBaseUrl?: () => string;
  getDirectBaseUrl?: () => string | null;
  getLanSocketOrigin?: () => string | null;
  /** Rebind live viewers only after a verified switch on the same Host instance. */
  onRouteChange?: (restart: () => void, lifetime: AbortSignal) => void;
  getRouteKind?: () => RouteKind | null;
  isRelayMetered?: () => boolean;
  request: (path: string, init?: RequestInit & { retry?: boolean; timeoutMs?: number }) => Promise<Response>;
}

export function createBrowserClient(deps: BrowserClientDeps): BrowserClient {
  async function json<S extends z.ZodType>(
    schema: S,
    path: string,
    init?: RequestInit & { retry?: boolean; timeoutMs?: number },
  ): Promise<z.infer<S>> {
    const res = await deps.request(path, init);
    return schema.parse(await res.json());
  }

  async function postJson<S extends z.ZodType>(
    schema: S,
    path: string,
    body: unknown,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<z.infer<S>> {
    return json(schema, path, {
      method: "POST",
      body: JSON.stringify(body),
      signal: signal ?? null,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  }

  function screenshot(sessionId: string, opts?: Parameters<BrowserClient["screenshot"]>[1], polling = false) {
    const qs = new URLSearchParams();
    if (opts?.format) qs.set("format", opts.format);
    if (opts?.fullPage) qs.set("fullPage", "1");
    if (opts?.settleMs !== undefined && opts.settleMs > 0) {
      qs.set("settleMs", String(Math.min(5_000, Math.round(opts.settleMs))));
    }
    if (opts?.quality !== undefined && Number.isFinite(opts.quality)) {
      qs.set("quality", String(Math.max(30, Math.min(95, Math.round(opts.quality)))));
    }
    const suffix = qs.size ? `?${qs.toString()}` : "";
    return json(Screenshot, `${BrowserRoutes.screenshot(sessionId)}${suffix}`, {
      signal: opts?.signal ?? null,
      ...(polling && { retry: false, timeoutMs: FIRST_FRAME_TIMEOUT_MS }),
    });
  }

  const client: BrowserClient = {
    status: (signal) => json(BrowserStatus, BrowserRoutes.status, { signal: signal ?? null }),
    async listProfiles(signal) {
      const res = await json(z.object({ profiles: z.array(BrowserProfileInfo) }), BrowserRoutes.profiles, {
        signal: signal ?? null,
      });
      return res.profiles;
    },
    createProfile: (input, signal) => postJson(BrowserProfileInfo, BrowserRoutes.profiles, input, signal),
    async deleteProfile(profileId, signal) {
      await deps.request(BrowserRoutes.profile(profileId), {
        method: "DELETE",
        signal: signal ?? null,
      });
    },
    listSessions(workspaceId, signal) {
      const suffix = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
      return json(z.array(BrowserSession), `${BrowserRoutes.sessions}${suffix}`, { signal: signal ?? null });
    },
    getSession: (sessionId, signal) =>
      json(BrowserSession, BrowserRoutes.session(sessionId), { signal: signal ?? null }),
    openSession: async (opts = {}, signal) => {
      const { hostKey: _hostKey, ...body } = opts;
      if (body.backend !== undefined && body.backend !== "auto") BrowserBackendKind.parse(body.backend);
      return postJson(BrowserSession, BrowserRoutes.sessions, body, signal);
    },
    updateSession: (sessionId, patch, signal) =>
      json(BrowserSession, BrowserRoutes.session(sessionId), {
        method: "PATCH",
        body: JSON.stringify(patch),
        signal: signal ?? null,
      }),
    syncState: (sessionId, patch, signal) =>
      postJson(BrowserSession, BrowserRoutes.syncState(sessionId), patch, signal),
    async closeSession(sessionId, signal) {
      await deps.request(BrowserRoutes.session(sessionId), {
        method: "DELETE",
        signal: signal ?? null,
      });
    },
    navigate: (sessionId, url, signal) => postJson(BrowserSession, BrowserRoutes.navigate(sessionId), { url }, signal),
    back: (sessionId, signal) => postJson(BrowserSession, BrowserRoutes.back(sessionId), {}, signal),
    forward: (sessionId, signal) => postJson(BrowserSession, BrowserRoutes.forward(sessionId), {}, signal),
    reload: (sessionId, opts = {}, signal) => postJson(BrowserSession, BrowserRoutes.reload(sessionId), opts, signal),
    snapshot: (sessionId, opts = {}, signal) =>
      postJson(BrowserSnapshotResult, BrowserRoutes.snapshot(sessionId), opts, signal),
    act: (sessionId, input, signal) => postJson(BrowserActResult, BrowserRoutes.act(sessionId), input, signal),
    batch: (sessionId, steps, opts = {}, signal) =>
      postJson(BrowserBatchResult, BrowserRoutes.batch(sessionId), { steps, ...opts }, signal, 130_000),
    rawInput: (sessionId, action, signal) => postJson(InputAccepted, BrowserRoutes.input(sessionId), action, signal),
    eval: (sessionId, expression, signal) =>
      postJson(BrowserEvalResult, BrowserRoutes.eval(sessionId), { expression }, signal),
    async console(sessionId, opts) {
      const qs = new URLSearchParams();
      if (opts?.level) qs.set("level", opts.level);
      if (opts?.tail != null) qs.set("tail", String(opts.tail));
      if (opts?.since != null) qs.set("since", String(opts.since));
      const suffix = qs.size ? `?${qs.toString()}` : "";
      const res = await json(
        z.object({ entries: z.array(BrowserConsoleEntry) }),
        `${BrowserRoutes.console(sessionId)}${suffix}`,
        { signal: opts?.signal ?? null },
      );
      return res.entries;
    },
    async network(sessionId, opts) {
      const qs = new URLSearchParams();
      if (opts?.failedOnly) qs.set("failedOnly", "1");
      if (opts?.tail != null) qs.set("tail", String(opts.tail));
      if (opts?.since != null) qs.set("since", String(opts.since));
      const suffix = qs.size ? `?${qs.toString()}` : "";
      const res = await json(
        z.object({ entries: z.array(BrowserNetworkEntry) }),
        `${BrowserRoutes.network(sessionId)}${suffix}`,
        { signal: opts?.signal ?? null },
      );
      return res.entries;
    },
    har: (sessionId, signal) => json(BrowserHarResult, BrowserRoutes.har(sessionId), { signal: signal ?? null }),
    setViewport: (sessionId, spec, signal) => postJson(BrowserSession, BrowserRoutes.viewport(sessionId), spec, signal),
    screenshot,
    wait: (sessionId, input, signal) =>
      postJson(
        BrowserWaitResult,
        BrowserRoutes.wait(sessionId),
        input,
        signal,
        Math.max(30_000, (input.timeoutMs ?? 15_000) + 15_000),
      ),
    emergencyStop: (sessionId, reason, signal) =>
      postJson(BrowserSession, BrowserRoutes.emergencyStop(sessionId), reason ? { reason } : {}, signal),
    issueStreamTicket: (sessionId, signal) =>
      postJson(BrowserStreamTicket, BrowserRoutes.streamTicket(sessionId), {}, signal),
    connectStream(sessionId, callbacks, options = {}) {
      const lifetime = new AbortController();
      const parentSignal = options.signal;
      const onParentAbort = () => close();
      if (parentSignal) {
        if (parentSignal.aborted) lifetime.abort(parentSignal.reason);
        else parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }
      const WsCtor = options.WebSocketImpl ?? (typeof WebSocket !== "undefined" ? WebSocket : undefined);
      let ws: WebSocket | null = null;
      let video: ReturnType<typeof browserVideoReceiver> | null = null;
      let firstFrameTimer: ReturnType<typeof setTimeout> | null = null;
      let ticketAbort: AbortController | null = null;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let probeInput: (() => void) | null = null;
      let wheel: ReturnType<typeof wheelProgress> | undefined;
      let receiptStream: string | undefined;
      let nextReceipt = 0;
      const receipts = new Map<number, (result: unknown) => boolean>();
      let inputDeadline: ReturnType<typeof setTimeout> | null = null;
      let awaitingInputEcho = false;
      let retryNeedsEcho = false;
      let controlCheckedAt = -Infinity;
      const clearInputProbe = () => {
        if (inputDeadline !== null) clearTimeout(inputDeadline);
        inputDeadline = null;
        awaitingInputEcho = false;
      };
      let previewTimer: ReturnType<typeof setTimeout> | null = null;
      const clearFirstFrameTimer = () => {
        if (firstFrameTimer !== null) clearTimeout(firstFrameTimer);
        if (previewTimer !== null) clearTimeout(previewTimer);
        firstFrameTimer = null;
        previewTimer = null;
      };
      let pollTimer: ReturnType<typeof setTimeout> | null = null;
      let actionRefreshTimer: ReturnType<typeof setTimeout> | null = null;
      let triggerFallbackTick: (() => void) | null = null;
      let removeVisibilityListener: (() => void) | null = null;
      let closed = lifetime.signal.aborted;

      let httpActive = false;
      const postControl = <S extends z.ZodType>(schema: S, path: string, body: object, signal?: AbortSignal) => {
        if (!receiptStream || httpActive || ws?.readyState !== 1) return postJson(schema, path, body, signal);
        const receipt = { streamId: receiptStream, id: ++nextReceipt };
        return withBrowserReceipt<z.infer<S>>(
          signal,
          WHEEL_PROGRESS_MS,
          (confirm) => {
            receipts.set(receipt.id, (result) => {
              const parsed = schema.safeParse(result);
              if (!parsed.success || signal?.aborted) return false;
              confirm(parsed.data);
              return true;
            });
            return () => receipts.delete(receipt.id);
          },
          (transport) => postJson(schema, path, { ...body, receipt }, transport),
        );
      };
      let page: AbortController | null = null;
      let retryTimer: ReturnType<typeof setTimeout> | null = null;
      let nextActivityRetry: number | null = null;
      let generation = 0;
      let cancelFeedback: (() => void) | null = null;
      const stopSocket = () => {
        cancelFeedback?.();
        generation++;
        ticketAbort?.abort();
        ticketAbort = null;
        if (heartbeat !== null) clearInterval(heartbeat);
        heartbeat = null;
        probeInput = null;
        wheel?.close();
        wheel = undefined;
        receiptStream = undefined;
        receipts.clear();
        controlCheckedAt = -Infinity;
        clearInputProbe();
        video?.close();
        video = null;
        clearFirstFrameTimer();
        const previous = ws;
        ws = null;
        try {
          previous?.close();
        } catch {}
      };
      const stopHttp = () => {
        removeVisibilityListener?.();
        removeVisibilityListener = null;
        httpActive = false;
      };
      const forbidden = (err: unknown): err is HostRequestError =>
        err instanceof HostRequestError && (err.status === 401 || err.status === 403);
      const deny = (error: HostRequestError) => {
        callbacks.onError?.(error);
        close();
      };

      const showPreview = (shot: z.infer<typeof Screenshot>, inputExpiresAt?: number) => {
        const dimensions = shot.width && shot.height ? shot : frameDimensions(shot.base64, shot.mime);
        callbacks.onFrame({
          dataBase64: shot.base64,
          ...(inputExpiresAt !== undefined && { inputExpiresAt }),
          mime: shot.mime,
          width: dimensions?.width ?? 0,
          height: dimensions?.height ?? 0,
          viewportWidth: shot.viewportWidth,
          viewportHeight: shot.viewportHeight,
          timestamp: Date.now(),
        });
      };
      // A completed HTTP action can outrun a stalled push connection. Allow
      // one preview per burst. A real frame supersedes even an in-flight read.
      const previewAfterInput = () => {
        if (
          cancelFeedback ||
          globalThis.document?.hidden ||
          deps.isRelayMetered?.() ||
          deps.getRouteKind?.() === "relay"
        )
          return;
        const controller = new AbortController();
        const { signal } = controller;
        const timer = setTimeout(async () => {
          try {
            if ((!httpActive && !awaitingInputEcho) || globalThis.document?.hidden) return;
            const shot = await screenshot(sessionId, { format: "jpeg", signal }, true);
            if (!signal.aborted && shot.base64) showPreview(shot);
          } catch (error) {
            if (!signal.aborted && forbidden(error)) deny(error);
          } finally {
            if (!signal.aborted) cancelFeedback = null;
          }
        }, INPUT_PREVIEW_MS);
        cancelFeedback = () => {
          cancelFeedback = null;
          clearTimeout(timer);
          controller.abort();
        };
      };

      const scheduleActionRefresh = (kind?: BrowserRawInputAction["kind"]) => {
        if (closed) return;
        if (!triggerFallbackTick) {
          if (httpActive || (awaitingInputEcho && !video?.playing && !receivingVideo)) previewAfterInput();
          // A paired HTTP stream stops polling. New input can still recover
          // the control socket after the first retry, without idle traffic.
          if (
            httpActive &&
            !ws &&
            nextActivityRetry !== null &&
            Date.now() >= nextActivityRetry &&
            !globalThis.document?.hidden
          )
            void retrySocket();
          return;
        }
        const direct = deps.getRouteKind?.() !== "relay" && !deps.isRelayMetered?.();
        // Leave a short press for the release to capture. A hold still
        // refreshes, and the first drag movement can bring it forward.
        if (direct && kind === "pointer_down") {
          if (pollTimer) clearTimeout(pollTimer);
          pollTimer = setTimeout(triggerFallbackTick, 180);
          return;
        }
        if (direct && (kind === "pointer_up" || kind === "click")) return triggerFallbackTick();
        if (actionRefreshTimer) return;
        // Coalesce a burst from its first action. Continuous typing must not
        // keep pushing the refresh deadline into the future.
        actionRefreshTimer = setTimeout(
          () => {
            actionRefreshTimer = null;
            triggerFallbackTick?.();
          },
          direct || deps.isRelayMetered?.() === false ? 50 : 250,
        );
      };

      const retrySocket = async () => {
        // Do not ask for another ticket while the current request is pending.
        nextActivityRetry = Infinity;
        await start();
        if (nextActivityRetry === Infinity) nextActivityRetry = Date.now() + DIRECT_ACTIVITY_RETRY_MS;
      };
      const scheduleRetry = (delay = DIRECT_RETRY_DELAY_MS) => {
        if (closed || ws || nextActivityRetry !== null || retryTimer !== null || globalThis.document?.hidden) return;
        retryTimer = setTimeout(() => {
          retryTimer = null;
          void retrySocket();
        }, delay);
      };

      const startHttpFallback = (relay: boolean, mode?: "resolve" | "retry" | "resume") => {
        if (closed) return;
        const retryDirect = mode === "retry" || mode === "resume";
        if (httpActive) {
          if (!relay && retryDirect) scheduleRetry();
          return;
        }
        httpActive = true;
        const resolving = mode === "resolve";
        let resumeUntil = mode === "resume" && !relay ? Date.now() + FIRST_FRAME_TIMEOUT_MS : 0;
        const metered = () => resolving || (relay && deps.isRelayMetered?.() !== false);
        let polling: AbortController | null = null;
        let pushing = false;
        let nextStreamAt = 0;
        let retryMs = 750;
        const stopPoll = () => {
          polling?.abort();
          polling = null;
          triggerFallbackTick = null;
          if (pollTimer) clearTimeout(pollTimer);
          if (actionRefreshTimer) clearTimeout(actionRefreshTimer);
          pollTimer = actionRefreshTimer = null;
        };
        const stopPage = () => {
          cancelFeedback?.();
          if (retryTimer !== null) clearTimeout(retryTimer);
          retryTimer = null;
          page?.abort();
          page = null;
          pushing = false;
          stopPoll();
        };

        const poll = (lifetime: AbortSignal) => {
          if (lifetime.aborted || polling) return;
          cancelFeedback?.();
          polling = new AbortController();
          const signal = polling.signal;
          let inFlight = false;
          let refreshPending = false;
          let missed = 0;
          let probedAfterRecovery = false;
          const tick = async (afterAction = false) => {
            if (signal.aborted) return;
            // A capture starting now includes all previously completed inputs.
            // Retire the hold deadline even when the release capture is slow.
            if (pollTimer) clearTimeout(pollTimer);
            if (actionRefreshTimer) clearTimeout(actionRefreshTimer);
            pollTimer = actionRefreshTimer = null;
            if (inFlight) {
              refreshPending ||= afterAction;
              return;
            }
            refreshPending = false;
            inFlight = true;
            const started = Date.now();
            const inputExpiresAt = started + SCREENSHOT_LIFETIME_MS;
            try {
              // The polling loop owns retries. Avoid stacking transport retries on top.
              const shot = await screenshot(
                sessionId,
                {
                  format: "jpeg",
                  ...(metered() ? { quality: 52 } : {}),
                  signal: AbortSignal.any([signal, AbortSignal.timeout(SCREENSHOT_LIFETIME_MS)]),
                },
                true,
              );
              if (!shot.base64 || Date.now() >= inputExpiresAt)
                throw new Error("Missing or expired browser screenshot");
              if (!signal.aborted) {
                resumeUntil = 0;
                showPreview(shot, inputExpiresAt);
                // A verified direct route can serve the same continuous pictures
                // when the page cannot use plain WS. Never probe older Hosts.
                const route = deps.getRouteKind?.();
                if (resolving && route && !signal.aborted) {
                  stopHttp();
                  void start();
                  return;
                }
                const canPush = relay
                  ? route === "relay" && !metered()
                  : (route === "lan" || route === "tailscale") &&
                    shot.streamHttp &&
                    !ws &&
                    !previewTimer &&
                    nextActivityRetry !== Infinity;
                if (canPush && !pushing && Date.now() >= nextStreamAt && !signal.aborted) {
                  void stream(lifetime);
                }
                // No periodic socket retries on idle pages. An active operator or
                // the first recovery from an outage can try again in the background.
                const recovered = missed >= SCREENSHOT_FAILURE_LIMIT && !probedAfterRecovery;
                if (
                  !relay &&
                  !pushing &&
                  nextActivityRetry !== null &&
                  nextActivityRetry !== Infinity &&
                  !ws &&
                  !signal.aborted &&
                  !globalThis.document?.hidden &&
                  (recovered || (afterAction && Date.now() >= nextActivityRetry))
                ) {
                  if (recovered) probedAfterRecovery = true;
                  void retrySocket();
                }
                missed = 0;
              }
            } catch (error) {
              if (signal.aborted) return;
              if (forbidden(error)) return deny(error);
              // Keep the last picture through brief drops. Only repeated failed
              // captures (never a quiet page) suspend input until a fresh paint.
              if (++missed === SCREENSHOT_FAILURE_LIMIT) callbacks.onReconnecting?.();
            } finally {
              inFlight = false;
              if (refreshPending) void tick(true);
              else schedulePoll(started);
            }
          };
          triggerFallbackTick = () => void tick(true);
          const schedulePoll = (started: number) => {
            if (signal.aborted || pollTimer) return;
            const interval = relay ? (metered() ? 2_500 : 750) : ws ? DIRECT_PREVIEW_DELAY_MS : 450;
            // Give a fresh picture a full interval. After a failed capture resume
            // on the next tick, skipping any periods spent waiting for a timeout.
            // A short restart can end just after a failed preview. Bound that
            // blind spot only for a previously live direct stream, using the
            // same single in-flight read and no additional ticket retries.
            const limit = !ws && resumeUntil > Date.now() ? 750 : 2_500;
            const period = Math.min(limit, interval * Math.max(1, missed));
            const elapsed = missed ? Math.max(0, Date.now() - started) : 0;
            pollTimer = setTimeout(() => void tick(), period - (elapsed % period));
          };
          callbacks.onReady?.({ sessionId, backend: "http_fallback" });
          void tick();
        };

        const stream = async (signal: AbortSignal) => {
          pushing = true;
          // An HTTP picture can bridge a socket retry. Only the replacement
          // socket's first usable frame retires the HTTP stream and its input.
          const abort = new AbortController();
          let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
          let ready = false;
          let unsupported = false;
          const cancel = () => {
            abort.abort();
            void reader?.cancel().catch(() => {});
          };
          signal.addEventListener("abort", cancel, { once: true });
          // Use one read deadline, independent of chunk and frame rates.
          let lastData = performance.now();
          const check = () => {
            // Direct HTTP Hosts advertise support on the first preview and
            // send empty packets when idle. Older Relay Hosts need a longer grace period.
            const remaining = (ready && relay ? 35_000 : FIRST_FRAME_TIMEOUT_MS) - (performance.now() - lastData);
            if (remaining > 0) deadline = setTimeout(check, remaining);
            else {
              if (ready && !signal.aborted) callbacks.onReconnecting?.();
              cancel();
            }
          };
          let deadline = setTimeout(check, FIRST_FRAME_TIMEOUT_MS);
          try {
            const res = await deps.request(BrowserRoutes.streamHttp(sessionId), {
              signal: abort.signal,
              retry: false,
            });
            if (
              abort.signal.aborted ||
              !res.body ||
              !res.ok ||
              res.headers.get("content-type") !== BROWSER_STREAM_TYPE
            ) {
              unsupported = res.ok || res.status === 404 || res.status === 405;
              await res.body?.cancel().catch(() => {});
              return;
            }
            reader = res.body.getReader();
            const parser = new BrowserFrameReader();
            while (!abort.signal.aborted) {
              const { done, value } = await reader.read();
              if (done || abort.signal.aborted || metered()) break;
              parser.push(value, (jpeg, viewportWidth, viewportHeight) => {
                if (abort.signal.aborted) return;
                const size = probeImageDimensionsFromBytes(jpeg, "image/jpeg");
                if (!size) throw new Error("Invalid browser stream JPEG");
                cancelFeedback?.();
                if (!ready) {
                  ready = true;
                  retryMs = 750;
                  stopPoll();
                  callbacks.onReady?.({ sessionId, backend: "cdp" });
                }
                callbacks.onFrame({
                  jpeg,
                  mime: "image/jpeg",
                  ...size,
                  viewportWidth,
                  viewportHeight,
                  timestamp: Date.now(),
                });
              });
              if (ready && value.byteLength) lastData = performance.now();
            }
          } catch (error) {
            if (!signal.aborted && forbidden(error)) deny(error);
            unsupported = error instanceof HostRequestError && (error.status === 404 || error.status === 405);
          } finally {
            clearTimeout(deadline);
            signal.removeEventListener("abort", cancel);
            abort.abort();
            void reader?.cancel().catch(() => {});
            if (!signal.aborted) {
              pushing = false;
              // A successful preview drives the next attempt. Leave polling in
              // place until a complete new frame arrives, even on a slow link.
              nextStreamAt = unsupported ? Infinity : Date.now() + retryMs;
              retryMs = Math.min(15_000, retryMs * 2);
              poll(signal);
              if (!relay && retryDirect && unsupported) scheduleRetry();
            }
          }
        };

        const onVisibility = () => {
          if (closed) return;
          if (globalThis.document?.hidden) {
            if (!relay) stopSocket();
            stopPage();
            return;
          }
          if (page) return;
          page = new AbortController();
          nextStreamAt = 0;
          retryMs = 750;
          if (relay && !metered()) void stream(page.signal);
          else poll(page.signal);
          if (!relay && retryDirect) scheduleRetry();
        };
        globalThis.document?.addEventListener?.("visibilitychange", onVisibility);
        removeVisibilityListener = () => {
          globalThis.document?.removeEventListener?.("visibilitychange", onVisibility);
          stopPage();
        };
        onVisibility();
      };

      let advertisedCaps: { h264: boolean } | null = null;
      let receivingVideo = false;
      const start = async () => {
        if (closed) return;
        receivingVideo = false;
        const attempt = ++generation;
        const stale = () => closed || generation !== attempt;
        const route = deps.getRouteKind?.();
        const direct = deps.getDirectBaseUrl?.();
        // On network recovery the paired Host may still be selecting a route.
        // Let an authenticated preview resolve it before creating a ticket.
        if (route === null && deps.getDirectBaseUrl && !direct) {
          startHttpFallback(false, "resolve");
          return;
        }
        const directBase = direct ?? deps.getBaseUrl?.() ?? deps.baseUrl ?? "";
        const streamBase = viewerSocketBase(
          directBase || globalThis.location?.origin || "",
          deps.getLanSocketOrigin?.(),
        );
        const isRelay = route === "relay";
        if (!WsCtor || isRelay || !streamBase) {
          startHttpFallback(isRelay);
          return;
        }
        try {
          // A slow ticket request is part of the same first-picture wait.
          if (!httpActive) {
            previewTimer = setTimeout(() => {
              if (!stale()) startHttpFallback(false, ws ? "retry" : undefined);
            }, DIRECT_PREVIEW_DELAY_MS);
          }
          ticketAbort = new AbortController();
          firstFrameTimer = setTimeout(() => {
            if (stale()) return;
            stopSocket();
            if (nextActivityRetry === Infinity) nextActivityRetry = Date.now() + DIRECT_ACTIVITY_RETRY_MS;
            startHttpFallback(deps.getRouteKind?.() === "relay", "retry");
          }, FIRST_FRAME_TIMEOUT_MS);
          const ticket = await client.issueStreamTicket?.(
            sessionId,
            AbortSignal.any([page?.signal ?? lifetime.signal, ticketAbort.signal]),
          );
          if (!ticket || stale()) return;
          ticketAbort = null;
          clearTimeout(firstFrameTimer);
          const wsUrl = viewerSocketUrl(streamBase, ticket.wsPath);
          wsUrl.searchParams.set("ticket", ticket.id);
          const sock = new WsCtor(wsUrl.toString());
          sock.binaryType = "arraybuffer";
          ws = sock;
          let opened = false;
          let heard = true;
          let ping = 0;
          let echoes = false;
          let pingAt: number | undefined;
          let retransmitted = false;
          let repeatAt = 0;
          let backend = "cdp";
          const probe = (repeat = false) => {
            const now = performance.now();
            if (repeat) {
              // A live return path during HTTP scrolling gives us a chance
              // to recover earlier. Reuse the probe ID and its deadline so
              // a slow pong still counts. Never add traffic to a backed-up socket.
              if (
                pingAt === undefined ||
                now < repeatAt ||
                now - pingAt >= TOUCH_PROBE_MS ||
                sock.bufferedAmount > INPUT_BUFFER_LIMIT
              )
                return;
            } else {
              heard = false;
              pingAt = now;
              ping++;
            }
            retransmitted = repeat;
            // A slow HTTP batch confirms multiple moves at once. Use its
            // receipt to try the faster path again within the same swipe.
            repeatAt = now + (wheel?.batchable ? 100 : 300);
            try {
              sock.send(JSON.stringify({ type: "ping", id: ping }));
            } catch {
              fallback();
            }
          };
          // The finger is normally down for longer than a round trip. When
          // it isn't, route the action once over HTTP without waiting for a pong.
          probeInput = () => {
            if (heartbeat === null || httpActive || inputDeadline !== null) return;
            awaitingInputEcho = true;
            const expire = () => {
              inputDeadline = null;
              if (!heard && !globalThis.document?.hidden) fallback();
            };
            inputDeadline = setTimeout(() => {
              // A static page may not produce a picture until the first
              // grant arrives. Allow that request one heartbeat in total.
              if (!heard && callbacks.hasPendingInput?.()) {
                inputDeadline = setTimeout(expire, SOCKET_PROBE_MS - TOUCH_PROBE_MS);
              } else expire();
            }, TOUCH_PROBE_MS);
            probe();
          };
          const acceptFrame = () => {
            if (stale() || ws !== sock) return;
            // HTTP already owns input during a touch probe. Keep the gesture
            // and the healthy picture path until both it and the echo go quiet.
            // Only a matching pong can give input back to this socket.
            if (awaitingInputEcho) heard = true;
            cancelFeedback?.();
            clearFirstFrameTimer();
            // Static pages need no captures. Probe the control socket even
            // when video is playing over a separate WebRTC connection.
            if (heartbeat === null) controlCheckedAt = performance.now();
            heartbeat ??= setInterval(() => {
              if (inputDeadline !== null) return;
              if (globalThis.document?.hidden) {
                heard = true;
                return;
              }
              if (!heard || sock.readyState !== 1) return fallback();
              probe();
            }, SOCKET_PROBE_MS);
            if (httpActive) {
              nextActivityRetry = null;
              stopHttp();
              callbacks.onReady?.({ sessionId, backend });
              // A fresh picture alone cannot prove that a broken uplink recovered.
              if (retryNeedsEcho) {
                awaitingInputEcho = true;
                probe();
              }
            }
          };
          const fallback = () => {
            if (stale() || ws !== sock) return;
            const interrupted = heartbeat !== null;
            stopSocket();
            if (interrupted) callbacks.onReconnecting?.();
            const relay = deps.getRouteKind?.() === "relay";
            // A known-good socket gets one fast retry. A socket which never
            // managed to deliver a picture keeps the slower compatibility path.
            if (interrupted && !relay) {
              // A one-way socket can supply its first picture forever. After
              // one failed replacement keep HTTP until the next active retry.
              if (retryNeedsEcho) nextActivityRetry = Date.now() + DIRECT_ACTIVITY_RETRY_MS;
              else scheduleRetry(600);
              retryNeedsEcho ||= !heard;
            }
            startHttpFallback(relay, interrupted ? "resume" : "retry");
          };
          firstFrameTimer = setTimeout(fallback, FIRST_FRAME_TIMEOUT_MS);
          const binaryParser = new BrowserFrameReader();
          let reportedHz = 60;
          if (
            callbacks.onVideoTrack &&
            !isLoopbackHostname(streamBase.hostname) &&
            typeof RTCPeerConnection !== "undefined"
          ) {
            video = browserVideoReceiver(
              (message) => {
                if (!stale() && ws === sock && sock.readyState === 1) sock.send(JSON.stringify(message));
              },
              callbacks.onVideoTrack,
              acceptFrame,
            );
          }
          sock.addEventListener("open", () => {
            opened = true;
            if ((advertisedCaps || video) && ws === sock && sock.readyState === 1) {
              sock.send(
                JSON.stringify({
                  type: "capabilities",
                  h264: advertisedCaps?.h264 ?? false,
                  ...(video && { webrtc: true }),
                }),
              );
            }
          });
          sock.addEventListener("message", (ev) => {
            if (stale() || ws !== sock) return;
            if (!echoes && !awaitingInputEcho) heard = true;
            // Unified binary Browser frame path (8-byte BE header + raw JPEG or H.264 Annex-B).
            if (ev.data instanceof ArrayBuffer || ArrayBuffer.isView(ev.data)) {
              if (video?.playing) return;
              const displayHz = callbacks.getDisplayHz?.();
              if (displayHz && displayHz !== reportedHz && sock.readyState === 1) {
                reportedHz = displayHz;
                sock.send(JSON.stringify({ type: "display", displayHz }));
              }
              try {
                const receive: Parameters<BrowserFrameReader["pushMessage"]>[1] = (
                  payload,
                  viewportWidth,
                  viewportHeight,
                  meta,
                ) => {
                  if (stale() || ws !== sock || payload.byteLength === 0) return;
                  if (meta.codec === "h264") {
                    if (advertisedCaps?.h264 === false) return;
                    if (!meta.isKeyframe && httpActive) return;
                    if (meta.isKeyframe || receivingVideo) acceptFrame();
                    receivingVideo = true;
                    callbacks.onFrame({
                      h264: payload,
                      isKeyframe: meta.isKeyframe,
                      mime: "video/h264",
                      width: viewportWidth,
                      height: viewportHeight,
                      viewportWidth,
                      viewportHeight,
                      timestamp: Date.now(),
                    });
                    return;
                  }
                  const size = probeImageDimensionsFromBytes(payload, "image/jpeg");
                  if (!size) return;
                  receivingVideo = false;
                  acceptFrame();
                  callbacks.onFrame({
                    jpeg: payload,
                    mime: "image/jpeg",
                    width: size.width,
                    height: size.height,
                    viewportWidth: viewportWidth || size.width,
                    viewportHeight: viewportHeight || size.height,
                    timestamp: Date.now(),
                  });
                };
                if (ev.data instanceof ArrayBuffer) binaryParser.pushMessage(ev.data, receive);
                else
                  binaryParser.pushWithMeta(
                    new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength),
                    receive,
                  );
              } catch {
                // ignore malformed binary frame
              }
              return;
            }
            try {
              const msg = JSON.parse(String(ev.data));
              if (msg?.type === "pong") {
                if (msg.id === ping && pingAt !== undefined) {
                  heard = echoes = true;
                  controlCheckedAt = performance.now();
                  // The same ID can answer either transmission. It proves
                  // liveness but gives no unambiguous round-trip sample.
                  if (!retransmitted) wheel?.observeRtt(controlCheckedAt - pingAt);
                  pingAt = undefined;
                  retryNeedsEcho = false;
                  clearInputProbe();
                }
              } else if (msg?.type === "rtc_start" || msg?.type === "rtc_answer" || msg?.type === "rtc_stop") {
                video?.signal(msg);
              } else if (msg?.type === "frame" && typeof msg.dataBase64 === "string") {
                if (video?.playing) return;
                const dimensions = frameDimensions(msg.dataBase64, msg.mime || "image/jpeg");
                if (dimensions) {
                  receivingVideo = false;
                  acceptFrame();
                } else if (httpActive) return;
                callbacks.onFrame({
                  dataBase64: msg.dataBase64,
                  mime: msg.mime || "image/jpeg",
                  width: dimensions?.width ?? Number(msg.width ?? 0),
                  height: dimensions?.height ?? Number(msg.height ?? 0),
                  viewportWidth: Number(msg.viewportWidth ?? msg.width) || undefined,
                  viewportHeight: Number(msg.viewportHeight ?? msg.height) || undefined,
                  timestamp: Number(msg.timestamp) || Date.now(),
                });
              } else if (msg?.type === "ready") {
                backend = String(msg.backend || "cdp");
                if (!wheel && typeof msg.wheelStream === "string" && msg.wheelStream) {
                  if (msg.controlReceipts === true) receiptStream = msg.wheelStream;
                  wheel = wheelProgress(msg.wheelStream, {
                    samples: msg.wheelSamples === true,
                    write: (position, signal) =>
                      postJson(InputAccepted, BrowserRoutes.input(sessionId), position, signal),
                    probe: () => probeInput?.(),
                    error: (error) => callbacks.onInputError?.(error),
                    refresh: () => {
                      // HTTP can finish while socket receipts are still queued.
                      // Recheck the same probe without extending its deadline.
                      if (wheel?.batchable && inputDeadline !== null) probe(true);
                      scheduleActionRefresh("wheel");
                    },
                  });
                }
                if (!httpActive) callbacks.onReady?.({ sessionId, backend });
              } else if (msg?.type === "control_ack" || msg?.type === "wheel_ack") {
                // Actions on a static page may produce no frames. Only a
                // matching pong can restore input on this socket.
                const confirmed =
                  msg.type === "control_ack" ? receipts.get(msg.id)?.(msg.result) : wheel?.receive(msg.seq);
                if (confirmed && msg.type === "wheel_ack") video?.scrollConfirmed();
                if (confirmed && awaitingInputEcho) {
                  heard = true;
                  if (inputDeadline !== null) probe(true);
                }
              } else if (msg?.type === "stream_mode" && (msg.mode === "still_jpeg" || msg.mode === "dynamic_h264")) {
                if (!httpActive) callbacks.onStreamMode?.({ mode: msg.mode, fps: Number(msg.fps ?? 0) });
              } else if (msg?.type === "input_error") {
                wheel?.reset();
                callbacks.onInputError?.(new Error(String(msg.message || "Input failed")));
              } else if (msg?.type === "error") {
                if (httpActive) return fallback();
                callbacks.onError?.(new Error(String(msg.message || "Browser stream error")));
              }
            } catch {
              // ignore malformed frame
            }
          });
          sock.addEventListener("error", () => {
            if (!opened) fallback();
          });
          sock.addEventListener("close", (ev) => {
            if (stale() || ws !== sock) return;
            if (httpActive || !opened || ev.code === 1006 || ev.code === 1011 || ev.code === 1012 || ev.code === 1013)
              return fallback();
            stopSocket();
            if (!closed) callbacks.onClose?.("closed");
          });
        } catch (error) {
          if (stale()) return;
          ticketAbort = null;
          clearFirstFrameTimer();
          if (forbidden(error)) return deny(error);
          const transient =
            error instanceof TypeError ||
            (error instanceof Error && error.name === "TimeoutError") ||
            (error instanceof HostRequestError && error.status >= 500);
          startHttpFallback(deps.getRouteKind?.() === "relay", transient ? "retry" : undefined);
        }
      };

      const close = () => {
        if (closed) return;
        closed = true;
        if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
        lifetime.abort();
        stopSocket();
        stopHttp();
        callbacks.onClose?.("closed");
      };

      deps.onRouteChange?.(() => {
        if (closed) return;
        stopSocket();
        stopHttp();
        nextActivityRetry = null;
        retryNeedsEcho = false;
        callbacks.onReconnecting?.();
        void start();
      }, lifetime.signal);
      // A same-turn unmount or route change can retire a viewer before it
      // sends a ticket request or starts the first screenshot.
      queueMicrotask(() => {
        if (generation === 0) void start();
      });

      const controlSocket = () => (!httpActive && !awaitingInputEcho && ws?.readyState === 1 ? ws : null);
      return {
        takeControl() {
          // A grant which outlives the gesture still needs to be released.
          if (!receiptStream) return client.takeControl(sessionId);
          return postControl(
            BrowserInputLease.refine((lease) => lease.sessionId === sessionId && lease.holderKind === "human"),
            BrowserRoutes.lease(sessionId),
            {},
          );
        },
        prepareInput() {
          wheel?.prepare();
          probeInput?.();
        },
        get canPipelineWheel() {
          // An echoed probe can restore the socket before older HTTP
          // positions finish. They still share this swipe's sequence.
          return (
            !!wheel && !wheel.boundary && !httpActive && (awaitingInputEcho || wheel.posting) && ws?.readyState === 1
          );
        },
        get canBatchWheel() {
          return wheel?.batchable === true && this.canPipelineWheel === true;
        },
        async sendInput(action, signal) {
          if (closed) return;
          signal?.throwIfAborted();
          const boundary = wheel?.boundary;
          if (boundary) {
            if (!(await boundary) || closed) return;
            signal?.throwIfAborted();
          }
          const blocked = ws && ws.bufferedAmount > INPUT_BUFFER_LIMIT;
          // Mouse presses, releases and keyboard input have no touch-start
          // probe. Send the first action after a quiet stretch over HTTP
          // while checking the socket, never replaying an ambiguous write.
          // Keep checking a recovering swipe on its touch deadline instead
          // of waiting for the next three-second idle heartbeat.
          const scrolling = action.kind === "wheel" && !!wheel;
          const check = awaitingInputEcho
            ? scrolling
            : !scrolling && performance.now() - controlCheckedAt >= WHEEL_PROGRESS_MS;
          if (blocked || check) {
            probeInput?.();
            signal?.throwIfAborted();
          }
          if (action.kind !== "wheel") wheel?.reset();
          const socket = blocked ? null : controlSocket();
          const position =
            action.kind === "wheel" && !httpActive && ws?.readyState === 1
              ? wheel?.advance(action, !!socket, signal ?? lifetime.signal)
              : undefined;
          if (socket) {
            socket.send(JSON.stringify({ type: "input", action: position ?? action }));
            return;
          }
          const activePage = page;
          if (position && wheel) return wheel.post(position, signal ?? lifetime.signal);
          const inputSignal = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
          await postControl(InputAccepted, BrowserRoutes.input(sessionId), action, inputSignal);
          if (inputSignal.aborted) return;
          if (!activePage?.signal.aborted) scheduleActionRefresh(action.kind);
        },
        sendCapabilities(caps) {
          if (closed) return;
          advertisedCaps = { h264: Boolean(caps.h264) };
          if (ws && ws.readyState === 1) {
            ws.send(
              JSON.stringify({ type: "capabilities", h264: advertisedCaps.h264, ...(video && { webrtc: true }) }),
            );
            if (receivingVideo && !advertisedCaps.h264) {
              receivingVideo = false;
              startHttpFallback(false, "retry");
            }
          }
        },
        navigate(url) {
          if (closed) return;
          const socket = controlSocket();
          if (socket) socket.send(JSON.stringify({ type: "navigate", url }));
          else
            void client
              .navigate(sessionId, url, lifetime.signal)
              .then(() => scheduleActionRefresh())
              .catch(() => {});
        },
        back() {
          if (closed) return;
          const socket = controlSocket();
          if (socket) socket.send(JSON.stringify({ type: "back" }));
          else
            void client
              .back(sessionId, lifetime.signal)
              .then(() => scheduleActionRefresh())
              .catch(() => {});
        },
        forward() {
          if (closed) return;
          const socket = controlSocket();
          if (socket) socket.send(JSON.stringify({ type: "forward" }));
          else
            void client
              .forward(sessionId, lifetime.signal)
              .then(() => scheduleActionRefresh())
              .catch(() => {});
        },
        reload(hard) {
          if (closed) return;
          const socket = controlSocket();
          if (socket) socket.send(JSON.stringify({ type: "reload", hard: Boolean(hard) }));
          else
            void client
              .reload(sessionId, { hard: Boolean(hard) }, lifetime.signal)
              .then(() => scheduleActionRefresh())
              .catch(() => {});
        },
        close,
      };
    },
    takeControl: (sessionId, signal) => postJson(BrowserInputLease, BrowserRoutes.lease(sessionId), {}, signal),
    renewLease: (sessionId, leaseId, signal) =>
      postJson(BrowserInputLease, BrowserRoutes.leaseRenew(sessionId, leaseId), {}, signal),
    async releaseControl(sessionId, leaseId, signal) {
      await deps.request(BrowserRoutes.releaseLease(sessionId, leaseId), {
        method: "DELETE",
        signal: signal ?? null,
      });
    },
    requestHandoff: (sessionId, input, signal) =>
      postJson(
        BrowserHandoffState,
        BrowserRoutes.handoff(sessionId),
        { reason: input.reason, kind: input.kind ?? "custom" },
        signal,
      ),
    resumeHandoff: (sessionId, input = {}, signal) =>
      postJson(BrowserSession, BrowserRoutes.handoffResume(sessionId), input, signal),
    cancelHandoff: (sessionId, input = {}, signal) =>
      postJson(BrowserSession, BrowserRoutes.handoffCancel(sessionId), input, signal),
  };

  return client;
}
