import { setTimeout as delay } from "node:timers/promises";
import {
  type BrowserActInput,
  type BrowserConsoleEntry,
  type BrowserNetworkEntry,
  type BrowserRawInputAction,
  type BrowserWaitInput,
  buildBrowserActScript,
  buildBrowserSettleScript,
  buildBrowserSnapshotScript,
  buildBrowserWaitCheckScript,
} from "@ramulus/core";
import type {
  BrowserDriverActResult,
  BrowserDriverNavResult,
  BrowserDriverSnapshotRaw,
  BrowserDriverViewportSpec,
  BrowserDriverWaitResult,
} from "./driver.ts";
import type { FirefoxConnection } from "./firefox-bidi.ts";
import { resolveViewportPixels } from "./viewport.ts";

const keyValues: Record<string, string> = {
  Backspace: "\uE003",
  Tab: "\uE004",
  Enter: "\uE007",
  Shift: "\uE008",
  Control: "\uE009",
  Alt: "\uE00A",
  Escape: "\uE00C",
  Space: " ",
  PageUp: "\uE00E",
  PageDown: "\uE00F",
  End: "\uE010",
  Home: "\uE011",
  ArrowLeft: "\uE012",
  ArrowUp: "\uE013",
  ArrowRight: "\uE014",
  ArrowDown: "\uE015",
  Insert: "\uE016",
  Delete: "\uE017",
  Meta: "\uE03D",
};

export function firefoxInput(action: BrowserRawInputAction, viewport: { width: number; height: number }) {
  if (action.kind === "key_press" || action.kind === "text") {
    const modifiers =
      action.kind === "key_press"
        ? action.modifiers.map((m) => ({ meta: "\uE03D", ctrl: "\uE009", alt: "\uE00A", shift: "\uE008" })[m])
        : [];
    const keys = action.kind === "text" ? Array.from(action.text) : [keyValues[action.key] ?? action.key];
    if (keys.some((key) => typeof key !== "string" || Array.from(key).length !== 1)) throw new Error("Unsupported key");
    return {
      type: "key",
      id: "keys",
      actions: [
        ...modifiers.map((value) => ({ type: "keyDown", value })),
        ...keys.flatMap((value) => [
          { type: "keyDown", value: value === "\n" ? "\uE007" : value },
          { type: "keyUp", value: value === "\n" ? "\uE007" : value },
        ]),
        ...modifiers.reverse().map((value) => ({ type: "keyUp", value })),
      ],
    };
  }
  const x = Math.round(action.nx * (viewport.width - 1));
  const y = Math.round(action.ny * (viewport.height - 1));
  if (action.kind === "wheel") {
    return {
      type: "wheel",
      id: "wheel",
      actions: [
        { type: "scroll", x, y, deltaX: Math.round(action.deltaX), deltaY: Math.round(action.deltaY), duration: 0 },
      ],
    };
  }
  const actions: object[] = [{ type: "pointerMove", x, y, duration: 0 }];
  if (action.kind !== "pointer_move") {
    const button = action.button === "right" ? 2 : action.button === "middle" ? 1 : 0;
    for (let i = 0; i < (action.kind === "click" ? action.clicks : 1); i++) {
      if (action.kind !== "pointer_up") actions.push({ type: "pointerDown", button });
      if (action.kind !== "pointer_down") actions.push({ type: "pointerUp", button });
    }
  }
  return { type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions };
}

type NetworkEvent = {
  request: { request: string; method: string; url: string; destination?: string };
  response?: { status: number; statusText: string };
  errorText?: string;
};
type LogEvent = { level: string; text?: string; stackTrace?: { callFrames?: { url: string; lineNumber: number }[] } };

export class FirefoxPage {
  readonly browser: FirefoxConnection;
  readonly context: string;
  readonly console: BrowserConsoleEntry[] = [];
  readonly network: BrowserNetworkEntry[] = [];
  private seq = 0;
  private lastRequest = 0;
  private viewport = { width: 1440, height: 900 };
  private zoom = 1;

  constructor(browser: FirefoxConnection, context: string) {
    this.browser = browser;
    this.context = context;
  }

  record(method: string, event: Record<string, unknown>) {
    const timestamp = Date.now();
    if (method === "log.entryAdded") {
      const { level, text, stackTrace } = event as LogEvent;
      const frame = stackTrace?.callFrames?.[0];
      this.console.push({
        seq: ++this.seq,
        timestamp,
        level: level === "error" || level === "info" || level === "debug" ? level : level === "warn" ? "warn" : "log",
        text: (text ?? "").slice(0, 4096),
        url: frame?.url.slice(0, 2048) ?? null,
        lineNumber: frame?.lineNumber ?? null,
      });
      if (this.console.length > 256) this.console.shift();
    } else if (method.startsWith("network.")) {
      const { request, response, errorText } = event as NetworkEvent;
      this.lastRequest = timestamp;
      if (method === "network.beforeRequestSent") {
        this.network.push({
          requestId: request.request,
          timestamp,
          seq: ++this.seq,
          method: request.method,
          url: request.url.slice(0, 4096),
          resourceType: request.destination ?? null,
          status: null,
          statusText: null,
          errorText: null,
          failed: false,
          durationMs: null,
        });
        if (this.network.length > 512) this.network.shift();
      } else {
        const entry = this.network.findLast((r) => r.requestId === request.request);
        if (!entry) return;
        entry.durationMs = Math.max(0, timestamp - entry.timestamp);
        entry.status = response?.status ?? null;
        entry.statusText = response?.statusText ?? null;
        entry.errorText = errorText ?? null;
        entry.failed = method === "network.fetchError" || (entry.status ?? 0) >= 400;
      }
    }
  }

  private async script<T>(expression: string, signal: AbortSignal): Promise<T> {
    const result = await this.browser.call<{ type: string; result?: { value?: string } }>(
      "script.evaluate",
      {
        expression: `(async () => JSON.stringify((await (${expression})) ?? null))()`,
        target: { context: this.context },
        awaitPromise: true,
      },
      signal,
    );
    if (result.type !== "success" || typeof result.result?.value !== "string")
      throw new Error("Firefox page evaluation failed");
    return JSON.parse(result.result.value) as T;
  }

  async evaluate(expression: string, signal: AbortSignal) {
    const result = await this.browser.call<{ type: string; result?: { type: string; value?: unknown } }>(
      "script.evaluate",
      {
        expression,
        target: { context: this.context },
        awaitPromise: true,
        serializationOptions: { maxObjectDepth: 12 },
      },
      signal,
    );
    if (result.type !== "success" || !result.result) throw new Error("Firefox page evaluation failed");
    return { ok: true, type: result.result.type, value: remoteValue(result.result) };
  }

  info(signal: AbortSignal) {
    return this.script<BrowserDriverNavResult>(
      `({
      url: location.href, title: document.title, loading: document.readyState === "loading",
      canGoBack: window.navigation?.canGoBack ?? history.length > 1,
      canGoForward: window.navigation?.canGoForward ?? false
    })`,
      signal,
    );
  }

  async navigate(url: string, signal: AbortSignal) {
    if (url !== "about:blank" && !["http:", "https:"].includes(new URL(url).protocol)) {
      throw new Error("Unsupported browser URL");
    }
    await this.browser.call("browsingContext.navigate", { context: this.context, url, wait: "complete" }, signal);
    return this.info(signal);
  }

  async history(action: "back" | "forward" | "reload", hard: boolean, signal: AbortSignal) {
    if (action === "reload") {
      // Firefox ESR rejects ignoreCache even when false. Scope cache bypass to this tab.
      const cache = (cacheBehavior: "default" | "bypass") =>
        this.browser.call(
          "network.setCacheBehavior",
          { contexts: [this.context], cacheBehavior },
          AbortSignal.timeout(3000),
        );
      signal.throwIfAborted();
      try {
        if (hard) await cache("bypass");
        await this.browser.call("browsingContext.reload", { context: this.context, wait: "complete" }, signal);
      } finally {
        if (hard) await cache("default");
      }
    } else {
      await this.browser.call(
        "browsingContext.traverseHistory",
        { context: this.context, delta: action === "back" ? -1 : 1 },
        signal,
      );
    }
    return this.info(signal);
  }

  async resize(spec: BrowserDriverViewportSpec, signal: AbortSignal) {
    const zoom = spec.zoom ?? this.zoom;
    const dims = resolveViewportPixels(spec) ?? (spec.viewport ? { width: 1440, height: 900 } : null);
    const width = Math.round((dims?.width ?? this.viewport.width * this.zoom) / zoom);
    const height = Math.round((dims?.height ?? this.viewport.height * this.zoom) / zoom);
    if (!(zoom >= 0.25 && zoom <= 3 && width > 0 && height > 0 && width * height * zoom ** 2 <= 16_000_000)) {
      throw new Error("Invalid viewport size");
    }
    const viewport = { width, height };
    await this.browser.call(
      "browsingContext.setViewport",
      { context: this.context, viewport, devicePixelRatio: zoom },
      signal,
    );
    this.viewport = viewport;
    this.zoom = zoom;
    if (spec.settleMs) await this.script(buildBrowserSettleScript(spec.settleMs), signal);
  }

  async screenshot(options: { format?: string; fullPage?: boolean; quality?: number }, signal: AbortSignal) {
    const mime = options.format === "png" ? "image/png" : "image/jpeg";
    const quality = Math.max(0.3, Math.min(0.95, (options.quality ?? 82) / 100));
    const { data } = await this.browser.call<{ data: string }>(
      "browsingContext.captureScreenshot",
      {
        context: this.context,
        origin: options.fullPage ? "document" : "viewport",
        format: mime === "image/png" ? { type: mime } : { type: mime, quality },
      },
      signal,
    );
    return { base64: data, mime, viewportWidth: this.viewport.width, viewportHeight: this.viewport.height };
  }

  async snapshot(
    options: Parameters<typeof buildBrowserSnapshotScript>[0] & { screenshot?: string; fullPage?: boolean },
    signal: AbortSignal,
  ) {
    const result = await this.script<BrowserDriverSnapshotRaw>(buildBrowserSnapshotScript(options), signal);
    result.consoleErrorCount = this.console.filter((entry) => entry.level === "error").length;
    result.networkErrorCount = this.network.filter((entry) => entry.failed).length;
    if (options.screenshot === "jpeg" || options.screenshot === "png") {
      const shot = await this.screenshot({ format: options.screenshot, fullPage: options.fullPage === true }, signal);
      result.screenshotBase64 = shot.base64;
      result.screenshotMime = shot.mime;
    }
    return result;
  }

  act(input: BrowserActInput, options: { blockPasswordFields?: boolean }, signal: AbortSignal) {
    return this.script<BrowserDriverActResult>(buildBrowserActScript(input, options), signal);
  }

  async wait(input: BrowserWaitInput, signal: AbortSignal) {
    const until = Date.now() + Math.min(120_000, input.timeoutMs ?? 15_000);
    const expression = buildBrowserWaitCheckScript(input);
    for (;;) {
      const result = await this.script<BrowserDriverWaitResult>(expression, signal);
      if (
        input.until === "networkidle" &&
        (Date.now() - this.lastRequest < 500 || this.network.some((r) => r.durationMs === null))
      ) {
        result.matched = false;
      }
      if (result.errorCode || result.matched || Date.now() >= until) return result;
      await delay(100, undefined, { signal });
    }
  }

  async input(action: BrowserRawInputAction, signal: AbortSignal) {
    await this.browser.call(
      "input.performActions",
      { context: this.context, actions: [firefoxInput(action, this.viewport)] },
      signal,
    );
  }
}

type RemoteValue = { type: string; value?: unknown };
function remoteValue({ type, value }: RemoteValue): unknown {
  if (type === "object" && Array.isArray(value)) {
    return Object.fromEntries(value.map(([key, item]) => [key, remoteValue(item)]));
  }
  if (type === "array" && Array.isArray(value)) return value.map(remoteValue);
  return value ?? null;
}
