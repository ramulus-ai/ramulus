// Docked Browser DevTools Panel:
// - On Electron Desktop (bottom / right dock): hosts real Chromium DevTools via an isolated `<webview>`
//   attached through `webContents.setDevToolsWebContents(...)`, keeping the live session intact across dock switches.
// - On Web / Mobile / Synthetic fallback: provides an integrated Host-backed Inspector Drawer (Console + Eval,
//   Network trace, and Page diagnostics) sharing the exact same Ramulus docked header & resizable chrome.
import type { BrowserConsoleEntry, BrowserNetworkEntry } from "@ramulus/core";
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import type { BrowserDevToolsDock } from "../../platform.ts";
import { copyClientText } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { useResizeBoxFreeze } from "../../shell/use-resize-freeze.ts";
import { displayHost } from "./model.ts";

interface DevToolsWebviewElement extends HTMLElement {
  getWebContentsId(): number;
}

export interface BrowserDevToolsPanelProps {
  nativeDesktop: boolean;
  dock: BrowserDevToolsDock;
  mountGen: number;
  hidden?: boolean;
  url: string;
  title: string;
  profileId: string;
  viewportLabel: string | null;
  zoom: number;
  sessionId?: string | null;
  hostBackend?: string | null;
  errorCount: number;
  warningCount: number;
  canSendToAgent: boolean;
  synthetic?: boolean;
  onDockChange(next: BrowserDevToolsDock): void;
  onClose(): void;
  onDevToolsGuestReady(devToolsGuestId: number): void;
  onSendDiagnosticsToAgent?(summary: string): void;
}

interface LocalEvalLine {
  id: string;
  expr: string;
  result: string;
  isError?: boolean;
  ts: number;
}

function syntheticConsoleLogs(url: string): BrowserConsoleEntry[] {
  const now = Date.now();
  const host = displayHost(url || "http://127.0.0.1:4317");
  return [
    {
      seq: 1,
      timestamp: now - 4200,
      level: "info",
      text: `[vite] connected to ${host} (HMR active · 14ms)`,
      url: `${url || "http://127.0.0.1:4317"}/@vite/client`,
      lineNumber: 42,
    },
    {
      seq: 2,
      timestamp: now - 2800,
      level: "log",
      text: "Workbench runtime projections hydrated (3 workspaces, 1 browser session)",
      url: "workbench/store.ts",
      lineNumber: 118,
    },
    {
      seq: 3,
      timestamp: now - 1600,
      level: "warn",
      text: "Slow layout recalc detected on legacy badge container (18.4ms)",
      url: "workbench/browser.ts",
      lineNumber: 204,
    },
    {
      seq: 4,
      timestamp: now - 700,
      level: "error",
      text: "GET /api/preview/metrics 503 (Service Unavailable) — fallback cache served",
      url: `${url || "http://127.0.0.1:4317"}/src/metrics.ts`,
      lineNumber: 87,
    },
  ];
}

function syntheticNetworkLogs(url: string): BrowserNetworkEntry[] {
  const now = Date.now();
  const origin = URL.parse(url)?.origin ?? "http://127.0.0.1:4317";
  return [
    {
      seq: 1,
      requestId: "req-1",
      timestamp: now - 4600,
      method: "GET",
      url: `${origin}/`,
      status: 200,
      statusText: "OK",
      resourceType: "document",
      durationMs: 24,
      failed: false,
      errorText: null,
    },
    {
      seq: 2,
      requestId: "req-2",
      timestamp: now - 4100,
      method: "GET",
      url: `${origin}/api/workspace/tree`,
      status: 200,
      statusText: "OK",
      resourceType: "fetch",
      durationMs: 18,
      failed: false,
      errorText: null,
    },
    {
      seq: 3,
      requestId: "req-3",
      timestamp: now - 2300,
      method: "GET",
      url: `${origin}/assets/index-D4a8f.js`,
      status: 200,
      statusText: "OK",
      resourceType: "script",
      durationMs: 31,
      failed: false,
      errorText: null,
    },
    {
      seq: 4,
      requestId: "req-4",
      timestamp: now - 700,
      method: "GET",
      url: `${origin}/api/preview/metrics`,
      status: 503,
      statusText: "Service Unavailable",
      resourceType: "fetch",
      durationMs: 142,
      failed: true,
      errorText: "Service Unavailable",
    },
  ];
}

function formatClock(ts: number, locale?: string): string {
  try {
    return new Date(ts).toLocaleTimeString(locale, {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

export function BrowserDevToolsPanel(p: BrowserDevToolsPanelProps) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const dtWebviewRef = useRef<DevToolsWebviewElement | null>(null);
  const attachDtWebview = useCallback((el: Element | null) => {
    dtWebviewRef.current = el as DevToolsWebviewElement | null;
  }, []);
  useResizeBoxFreeze(dtWebviewRef, p.nativeDesktop && !p.hidden && p.dock !== "detach");
  const readyCallbackRef = useRef(p.onDevToolsGuestReady);
  readyCallbackRef.current = p.onDevToolsGuestReady;

  // Non-native fallback inspector state
  const [subTab, setSubTab] = useState<"console" | "network" | "page">("console");
  const [consoleFilter, setConsoleFilter] = useState<"all" | "error" | "warn">("all");
  const [networkFilter, setNetworkFilter] = useState<"all" | "failed">("all");
  const [consoleItems, setConsoleItems] = useState<BrowserConsoleEntry[]>([]);
  const [networkItems, setNetworkItems] = useState<BrowserNetworkEntry[]>([]);
  const [evalLines, setEvalLines] = useState<LocalEvalLine[]>([]);
  const [evalDraft, setEvalDraft] = useState("");
  const [evalBusy, setEvalBusy] = useState(false);
  const [loadingTelemetry, setLoadingTelemetry] = useState(false);
  const [snapshotSummary, setSnapshotSummary] = useState<{ nodes: number; title: string } | null>(null);

  // Attach native Electron DevTools host <webview> once per mountGen
  // biome-ignore lint/correctness/useExhaustiveDependencies: p.mountGen intentionally remounts a clean unnavigated DevTools webview
  useEffect(() => {
    if (!p.nativeDesktop || p.dock === "detach") return;
    const wv = dtWebviewRef.current;
    if (!wv) return;
    let notified = false;
    const notify = () => {
      if (notified) return;
      try {
        const id = wv.getWebContentsId();
        if (typeof id === "number" && Number.isInteger(id) && id > 0) {
          notified = true;
          readyCallbackRef.current(id);
        }
      } catch {
        // wait for dom-ready
      }
    };
    wv.addEventListener("dom-ready", notify);
    return () => {
      wv.removeEventListener("dom-ready", notify);
    };
  }, [p.nativeDesktop, p.dock, p.mountGen]);

  const refreshTelemetry = useCallback(async () => {
    if (p.nativeDesktop) return;
    const browserClient = api.host.client.browser;
    if (p.sessionId && browserClient) {
      setLoadingTelemetry(true);
      try {
        const [conRes, netRes] = await Promise.all([
          browserClient.console(p.sessionId, { tail: 120 }).catch(() => [] as BrowserConsoleEntry[]),
          browserClient.network(p.sessionId, { tail: 120 }).catch(() => [] as BrowserNetworkEntry[]),
        ]);
        const cList = Array.isArray(conRes) ? conRes : [];
        const nList = Array.isArray(netRes) ? netRes : [];
        if (p.synthetic && cList.length === 0 && nList.length === 0) {
          setConsoleItems(syntheticConsoleLogs(p.url));
          setNetworkItems(syntheticNetworkLogs(p.url));
        } else {
          setConsoleItems(cList);
          setNetworkItems(nList);
        }
      } finally {
        setLoadingTelemetry(false);
      }
      return;
    }
    if (p.synthetic) {
      setConsoleItems(syntheticConsoleLogs(p.url));
      setNetworkItems(syntheticNetworkLogs(p.url));
    }
  }, [api.host.client.browser, p.nativeDesktop, p.sessionId, p.synthetic, p.url]);

  useEffect(() => {
    if (p.nativeDesktop) return;
    void refreshTelemetry();
  }, [p.nativeDesktop, refreshTelemetry]);

  const runEval = async () => {
    const expr = evalDraft.trim();
    if (!expr || evalBusy) return;
    setEvalDraft("");
    const lineId = `ev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const browserClient = api.host.client.browser;
    if (p.sessionId && browserClient) {
      setEvalBusy(true);
      try {
        const res = await browserClient.eval(p.sessionId, expr);
        const formatted =
          res.value === undefined
            ? "undefined"
            : typeof res.value === "string"
              ? res.value
              : JSON.stringify(res.value, null, 2);
        setEvalLines((prev) => [...prev.slice(-40), { id: lineId, expr, result: formatted, ts: Date.now() }]);
      } catch (err) {
        setEvalLines((prev) => [
          ...prev.slice(-40),
          { id: lineId, expr, result: err instanceof Error ? err.message : String(err), isError: true, ts: Date.now() },
        ]);
      } finally {
        setEvalBusy(false);
      }
      return;
    }
    // Synthetic safe preview response
    const preview =
      expr === "document.title"
        ? JSON.stringify(p.title || displayHost(p.url))
        : expr === "location.href"
          ? JSON.stringify(p.url)
          : `Evaluated in preview: ${expr}`;
    setEvalLines((prev) => [...prev.slice(-40), { id: lineId, expr, result: preview, ts: Date.now() }]);
  };

  const filteredConsole = useMemo(() => {
    if (consoleFilter === "error") return consoleItems.filter((c) => c.level === "error");
    if (consoleFilter === "warn") return consoleItems.filter((c) => c.level === "warn" || c.level === "error");
    return consoleItems;
  }, [consoleFilter, consoleItems]);

  const filteredNetwork = useMemo(() => {
    if (networkFilter === "failed") return networkItems.filter((n) => n.failed || (n.status ?? 0) >= 400);
    return networkItems;
  }, [networkFilter, networkItems]);

  const localErrorCount = useMemo(
    () =>
      consoleItems.filter((c) => c.level === "error").length +
      networkItems.filter((n) => n.failed || (n.status ?? 0) >= 400).length,
    [consoleItems, networkItems],
  );
  const displayErrors = p.nativeDesktop ? p.errorCount : Math.max(p.errorCount, localErrorCount);

  const sendDiagnostics = () => {
    if (!p.onSendDiagnosticsToAgent) return;
    const errs = consoleItems.filter((c) => c.level === "error").slice(-8);
    const failed = networkItems.filter((n) => n.failed || (n.status ?? 0) >= 400).slice(-8);
    const lines = [
      `Browser diagnostics for ${p.title || displayHost(p.url)} (${p.url})`,
      ...(errs.length ? ["", "Console errors:", ...errs.map((e) => `- ${e.text}`)] : []),
      ...(failed.length
        ? ["", "Failed requests:", ...failed.map((f) => `- ${f.method} ${f.status ?? "ERR"} ${f.url}`)]
        : []),
    ];
    p.onSendDiagnosticsToAgent(lines.join("\n"));
  };

  return (
    <section className="wbb-dt-pane" aria-label={t("browser.devtoolsTitle")}>
      <header className="wbb-dt-head">
        <div className="wbb-dt-head-l">
          <span className="wbb-dt-title">
            <Icon name="code" cls="xs" />
            <b>{t("browser.devtoolsTitle")}</b>
          </span>
          {!p.nativeDesktop ? (
            <div className="wbb-dt-tabs" role="tablist" aria-label={t("browser.devtoolsTitle")}>
              <button
                type="button"
                role="tab"
                aria-selected={subTab === "console"}
                className={`wbb-dt-tab${subTab === "console" ? " is-active" : ""}`}
                onClick={() => setSubTab("console")}
              >
                <span>{t("browser.devtoolsTabConsole")}</span>
                {consoleItems.some((c) => c.level === "error") ? (
                  <span className="wbb-dt-pill is-err num">
                    {consoleItems.filter((c) => c.level === "error").length}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={subTab === "network"}
                className={`wbb-dt-tab${subTab === "network" ? " is-active" : ""}`}
                onClick={() => setSubTab("network")}
              >
                <span>{t("browser.devtoolsTabNetwork")}</span>
                {networkItems.some((n) => n.failed || (n.status ?? 0) >= 400) ? (
                  <span className="wbb-dt-pill is-err num">
                    {networkItems.filter((n) => n.failed || (n.status ?? 0) >= 400).length}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={subTab === "page"}
                className={`wbb-dt-tab${subTab === "page" ? " is-active" : ""}`}
                onClick={() => setSubTab("page")}
              >
                <span>{t("browser.devtoolsTabPage")}</span>
              </button>
            </div>
          ) : displayErrors > 0 ? (
            <span className="wbb-dt-pill is-err num">{t("browser.devtoolsErrors", { n: displayErrors })}</span>
          ) : null}
        </div>

        <div className="wbb-dt-head-r">
          {!p.nativeDesktop ? (
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("browser.reload")}
              data-tip={t("browser.reload")}
              disabled={loadingTelemetry}
              onClick={() => void refreshTelemetry()}
            >
              <Icon name="reload" cls={loadingTelemetry ? "xs wbb-spin" : "xs"} />
            </button>
          ) : null}
          <div className="wbb-dt-dock-group" role="toolbar" aria-label={t("browser.devtoolsDock")}>
            <button
              type="button"
              className={`ibtn sm${p.dock === "bottom" ? " is-active" : ""}`}
              aria-pressed={p.dock === "bottom"}
              aria-label={t("browser.devtoolsDockBottom")}
              data-tip={t("browser.devtoolsDockBottom")}
              onClick={() => p.onDockChange("bottom")}
            >
              <Icon name="splitD" cls="xs" />
            </button>
            <button
              type="button"
              className={`ibtn sm${p.dock === "right" ? " is-active" : ""}`}
              aria-pressed={p.dock === "right"}
              aria-label={t("browser.devtoolsDockRight")}
              data-tip={t("browser.devtoolsDockRight")}
              onClick={() => p.onDockChange("right")}
            >
              <Icon name="splitR" cls="xs" />
            </button>
            {p.nativeDesktop ? (
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("browser.devtoolsDetach")}
                data-tip={t("browser.devtoolsDetach")}
                onClick={() => p.onDockChange("detach")}
              >
                <Icon name="externalLink" cls="xs" />
              </button>
            ) : null}
          </div>
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("browser.devtoolsClose")}
            data-tip={t("browser.devtoolsClose")}
            onClick={p.onClose}
          >
            <Icon name="x" cls="xs" />
          </button>
        </div>
      </header>

      {p.nativeDesktop ? (
        <div className="wbb-dt-native-host">
          {createElement("webview", {
            key: `dt-${p.mountGen}`,
            ref: attachDtWebview,
            className: "wbb-dt-webview",
            src: "about:blank",
            partition: "persist:ramulus-devtools",
          })}
        </div>
      ) : subTab === "console" ? (
        <div className="wbb-dt-body">
          <div className="wbb-dt-subbar">
            <div className="wbb-pill-row">
              {(["all", "error", "warn"] as const).map((lvl) => (
                <button
                  key={lvl}
                  type="button"
                  className={`wbb-choice-pill sm${consoleFilter === lvl ? " is-active" : ""}`}
                  onClick={() => setConsoleFilter(lvl)}
                >
                  {lvl === "all"
                    ? t("browser.devtoolsFilterAll")
                    : lvl === "error"
                      ? t("browser.devtoolsFilterErrors")
                      : t("browser.devtoolsFilterWarnings")}
                </button>
              ))}
            </div>
            <div className="wbb-dt-subbar-r">
              {p.canSendToAgent && p.onSendDiagnosticsToAgent && displayErrors > 0 ? (
                <button type="button" className="btn xs" onClick={sendDiagnostics}>
                  <Icon name="agent" cls="xs" />
                  <span>{t("browser.devtoolsSendErrors")}</span>
                </button>
              ) : null}
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("browser.drawClear")}
                data-tip={t("browser.drawClear")}
                onClick={() => {
                  setConsoleItems([]);
                  setEvalLines([]);
                }}
              >
                <Icon name="trash" cls="xs" />
              </button>
            </div>
          </div>

          <div className="wbb-dt-list mono">
            {filteredConsole.length === 0 && evalLines.length === 0 ? (
              <p className="wbb-dt-empty">{t("browser.devtoolsConsoleEmpty")}</p>
            ) : (
              <>
                {filteredConsole.map((row) => (
                  <div key={`c-${row.seq}`} className={`wbb-dt-row lvl-${row.level}`}>
                    <span className={`wbb-dt-lvl lvl-${row.level}`}>{row.level}</span>
                    <span className="wbb-dt-msg">{row.text}</span>
                    {row.url ? (
                      <span className="wbb-dt-src ell">
                        {row.url.split("/").pop()}
                        {row.lineNumber ? `:${row.lineNumber}` : ""}
                      </span>
                    ) : null}
                    <time className="wbb-dt-time num">{formatClock(row.timestamp, locale)}</time>
                  </div>
                ))}
                {evalLines.map((ev) => (
                  <div key={ev.id} className="wbb-dt-eval-block">
                    <div className="wbb-dt-row lvl-eval-in">
                      <span className="wbb-dt-lvl">&gt;</span>
                      <span className="wbb-dt-msg">{ev.expr}</span>
                      <time className="wbb-dt-time num">{formatClock(ev.ts, locale)}</time>
                    </div>
                    <div className={`wbb-dt-row ${ev.isError ? "lvl-error" : "lvl-eval-out"}`}>
                      <span className="wbb-dt-lvl">&lt;</span>
                      <span className="wbb-dt-msg">{ev.result}</span>
                    </div>
                  </div>
                ))}
              </>
            )}
          </div>

          <form
            className="wbb-dt-eval"
            onSubmit={(e) => {
              e.preventDefault();
              void runEval();
            }}
          >
            <span className="wbb-dt-eval-prompt mono" aria-hidden="true">
              &gt;
            </span>
            <input
              type="text"
              className="wbb-dt-eval-input mono"
              value={evalDraft}
              disabled={evalBusy}
              placeholder={t("browser.devtoolsEvalPlaceholder")}
              aria-label={t("browser.devtoolsEvalPlaceholder")}
              onChange={(e) => setEvalDraft(e.currentTarget.value)}
            />
          </form>
        </div>
      ) : subTab === "network" ? (
        <div className="wbb-dt-body">
          <div className="wbb-dt-subbar">
            <div className="wbb-pill-row">
              <button
                type="button"
                className={`wbb-choice-pill sm${networkFilter === "all" ? " is-active" : ""}`}
                onClick={() => setNetworkFilter("all")}
              >
                {t("browser.devtoolsFilterAll")} ({networkItems.length})
              </button>
              <button
                type="button"
                className={`wbb-choice-pill sm${networkFilter === "failed" ? " is-active" : ""}`}
                onClick={() => setNetworkFilter("failed")}
              >
                {t("browser.devtoolsFilterFailed")} (
                {networkItems.filter((n) => n.failed || (n.status ?? 0) >= 400).length})
              </button>
            </div>
          </div>
          <div className="wbb-dt-list mono">
            {filteredNetwork.length === 0 ? (
              <p className="wbb-dt-empty">{t("browser.devtoolsNetworkEmpty")}</p>
            ) : (
              filteredNetwork.map((req) => {
                const failed = req.failed || (req.status ?? 0) >= 400;
                const parsed = URL.parse(req.url);
                const shortUrl = parsed ? `${parsed.pathname}${parsed.search}` || parsed.host : req.url;
                return (
                  <div key={`n-${req.seq}`} className={`wbb-dt-row${failed ? " lvl-error" : ""}`}>
                    <span className={`wbb-dt-status num${failed ? " is-err" : " is-ok"}`}>{req.status ?? "ERR"}</span>
                    <span className="wbb-dt-method">{req.method}</span>
                    <span className="wbb-dt-msg ell" title={req.url}>
                      {shortUrl}
                    </span>
                    {typeof req.durationMs === "number" ? (
                      <span className="wbb-dt-time num">{Math.round(req.durationMs)}ms</span>
                    ) : null}
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("common.copy")}
                      onClick={() => void copyClientText(req.url)}
                    >
                      <Icon name="copy" cls="xs" />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>
      ) : (
        <div className="wbb-dt-body wbb-dt-page-info">
          <dl className="wbb-dt-facts">
            <div>
              <dt>URL</dt>
              <dd className="mono ell">{p.url}</dd>
            </div>
            <div>
              <dt>{t("browser.profile")}</dt>
              <dd>{p.profileId}</dd>
            </div>
            <div>
              <dt>{t("browser.viewport")}</dt>
              <dd className="num">
                {p.viewportLabel || t("browser.viewportResponsive")} · {Math.round(p.zoom * 100)}%
              </dd>
            </div>
            {p.sessionId ? (
              <div>
                <dt>{t("browser.devtoolsSession")}</dt>
                <dd className="mono">
                  {p.sessionId}
                  {p.hostBackend ? ` · ${p.hostBackend}` : ""}
                </dd>
              </div>
            ) : null}
            {snapshotSummary ? (
              <div>
                <dt>DOM</dt>
                <dd className="num">{t("browser.devtoolsInteractiveNodes", { n: snapshotSummary.nodes })}</dd>
              </div>
            ) : null}
          </dl>
          <div className="wbb-dt-page-acts">
            {p.sessionId && api.host.client.browser ? (
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  if (!p.sessionId || !api.host.client.browser) return;
                  void api.host.client.browser
                    .snapshot(p.sessionId, { maxNodes: 200 })
                    .then((snap) => setSnapshotSummary({ nodes: snap.nodes.length, title: snap.title }))
                    .catch(() => {});
                }}
              >
                <Icon name="inspect" cls="xs" />
                <span>{t("browser.devtoolsInspectSnapshot")}</span>
              </button>
            ) : null}
            {p.canSendToAgent && p.onSendDiagnosticsToAgent ? (
              <button type="button" className="btn sm primary" onClick={sendDiagnostics}>
                <Icon name="agent" cls="xs" />
                <span>{t("browser.devtoolsSendErrors")}</span>
              </button>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}
