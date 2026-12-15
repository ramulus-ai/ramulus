// Focusless floating Live Capsule window for Ramulus Computer Live mode.
// Uses `focusable: false`, `alwaysOnTop: true`, `transparent: true`, `frame: false`, `skipTaskbar: true`,
// `hasShadow: true`, isolated ephemeral partition, strict nonce CSP, and sender-pinned IPC so users can
// monitor Live status + voice waveform, toggle Guide ↔ Act, move a session to Background (`handoff-bg`),
// or trigger Emergency Stop (`Esc × 2`) without ever stealing focus from their active application.
import { randomBytes } from "node:crypto";
import { isLocale, type Locale } from "@ramulus/i18n/locales";
import { BrowserWindow, ipcMain, nativeTheme, type Rectangle, screen } from "electron";
import { LIVE_CAPSULE_COPY, normalizeDesktopLocale } from "./i18n.ts";

export const LIVE_CAPSULE_WIDTH = 584;
export const LIVE_CAPSULE_HEIGHT = 68;
export const LIVE_CAPSULE_PRELOAD_ARG = "--ramulus-live-capsule";
export const LIVE_CAPSULE_WINDOW_TITLE = "Ramulus Live";
export const LIVE_CAPSULE_PARTITION = "ramulus-live-capsule";

export const LIVE_CAPSULE_INTERNAL_CHANNELS = {
  getState: "ramulus:live-capsule-get-state",
  action: "ramulus:live-capsule-action",
  statePush: "ramulus:live-capsule-state",
  themePush: "ramulus:live-capsule-theme",
} as const;

export const LIVE_CAPSULE_RENDERER_CHANNELS = {
  show: "computer:live-capsule-show",
  hide: "computer:live-capsule-hide",
  update: "computer:live-capsule-update",
  action: "computer:live-capsule-action",
} as const;

export type LiveCapsuleStatus = "guide" | "act" | "preempted" | "stopped";
export type LiveCapsuleSubMode = "guide" | "act";

export type LiveCapsuleAction =
  | { kind: "toggle-submode"; targetSubMode: LiveCapsuleSubMode; sessionId?: string | null }
  | { kind: "handoff-bg"; sessionId?: string | null }
  | { kind: "emergency-stop"; sessionId?: string | null };

export interface LiveCapsuleState {
  sessionId: string | null;
  status: LiveCapsuleStatus;
  subMode: LiveCapsuleSubMode;
  voiceLevel: number;
  voiceActive: boolean;
  label: string | null;
  locale: Locale;
  displayId: number | null;
}

export type LiveCapsuleStatePatch = Partial<LiveCapsuleState>;

export interface LiveCapsuleRenderPayload {
  state: LiveCapsuleState;
  dark: boolean;
  platform: NodeJS.Platform;
}

export interface LiveCapsuleControllerOptions {
  preloadPath: string;
  platform?: NodeJS.Platform;
  initialLocale?: Locale;
  isQuitting: () => boolean;
  onAction: (action: LiveCapsuleAction) => void;
  /** Optional BrowserWindow constructor override for unit tests. */
  BrowserWindowCtor?: typeof BrowserWindow;
}

export interface LiveCapsuleController {
  show(initialState?: LiveCapsuleStatePatch): LiveCapsuleState;
  hide(): void;
  updateState(patch: LiveCapsuleStatePatch): LiveCapsuleState;
  markEmergencyStopped(reason?: string | null): LiveCapsuleState;
  setLocale(locale: Locale): void;
  getState(): LiveCapsuleState;
  isVisible(): boolean;
  destroy(): void;
  dispose(): void;
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function defaultLiveCapsuleState(locale: Locale): LiveCapsuleState {
  return {
    sessionId: null,
    status: "guide",
    subMode: "guide",
    voiceLevel: 0,
    voiceActive: false,
    label: null,
    locale: normalizeDesktopLocale(locale),
    displayId: null,
  };
}

export function sanitizeLiveCapsuleStatePatch(raw: unknown): LiveCapsuleStatePatch {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const patch: LiveCapsuleStatePatch = {};

  if (rec.sessionId === null) {
    patch.sessionId = null;
  } else if (typeof rec.sessionId === "string") {
    const trimmed = rec.sessionId.trim().slice(0, 128);
    patch.sessionId = trimmed || null;
  }

  if (rec.status === "guide" || rec.status === "act" || rec.status === "preempted" || rec.status === "stopped") {
    patch.status = rec.status;
  }

  if (rec.subMode === "guide" || rec.subMode === "act") {
    patch.subMode = rec.subMode;
  }

  if (typeof rec.voiceLevel === "number" && Number.isFinite(rec.voiceLevel)) {
    patch.voiceLevel = Math.max(0, Math.min(1, rec.voiceLevel));
  }

  if (typeof rec.voiceActive === "boolean") {
    patch.voiceActive = rec.voiceActive;
  }

  if (rec.label === null) {
    patch.label = null;
  } else if (typeof rec.label === "string") {
    const trimmed = rec.label.trim().slice(0, 80);
    patch.label = trimmed || null;
  }

  if (isLocale(rec.locale)) {
    patch.locale = rec.locale;
  }

  if (rec.displayId === null) {
    patch.displayId = null;
  } else if (typeof rec.displayId === "number" && Number.isSafeInteger(rec.displayId)) {
    patch.displayId = rec.displayId;
  }

  return patch;
}

export function sanitizeLiveCapsuleAction(raw: unknown): LiveCapsuleAction | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const sessionId =
    rec.sessionId === null
      ? null
      : typeof rec.sessionId === "string"
        ? rec.sessionId.trim().slice(0, 128) || null
        : undefined;

  if (rec.kind === "toggle-submode") {
    if (rec.targetSubMode !== "guide" && rec.targetSubMode !== "act") return null;
    return {
      kind: "toggle-submode",
      targetSubMode: rec.targetSubMode,
      ...(sessionId !== undefined ? { sessionId } : {}),
    };
  }
  if (rec.kind === "handoff-bg") {
    return {
      kind: "handoff-bg",
      ...(sessionId !== undefined ? { sessionId } : {}),
    };
  }
  if (rec.kind === "emergency-stop") {
    return {
      kind: "emergency-stop",
      ...(sessionId !== undefined ? { sessionId } : {}),
    };
  }
  return null;
}

export function computeLiveCapsulePosition(options: {
  workArea: Rectangle;
  width?: number;
  height?: number;
  marginTop?: number;
}): { x: number; y: number } {
  const width = options.width ?? LIVE_CAPSULE_WIDTH;
  const height = options.height ?? LIVE_CAPSULE_HEIGHT;
  const marginX = 12;
  const marginTop = options.marginTop ?? 10;
  const { workArea } = options;

  const centeredX = Math.round(workArea.x + (workArea.width - width) / 2);
  const maxX = workArea.x + Math.max(marginX, workArea.width - width - marginX);
  const x = Math.max(workArea.x + marginX, Math.min(maxX, centeredX));

  const desiredY = Math.round(workArea.y + marginTop);
  const maxY = workArea.y + Math.max(marginTop, workArea.height - height - marginTop);
  const y = Math.max(workArea.y + marginTop, Math.min(maxY, desiredY));

  return { x, y };
}

export function buildLiveCapsuleHtml(options: {
  dark: boolean;
  nonce: string;
  locale?: Locale;
  initialState?: Partial<LiveCapsuleState>;
}): string {
  const appearance = options.dark ? "dark" : "light";
  const initialLocale = normalizeDesktopLocale(options.locale ?? options.initialState?.locale);
  const copy = LIVE_CAPSULE_COPY[initialLocale];
  const initStatus: LiveCapsuleStatus = options.initialState?.status ?? "guide";
  const initSubMode: LiveCapsuleSubMode = options.initialState?.subMode ?? (initStatus === "act" ? "act" : "guide");
  const initStatusLabel =
    initStatus === "act"
      ? copy.statusAct
      : initStatus === "preempted"
        ? copy.statusPreempted
        : initStatus === "stopped"
          ? copy.statusStopped
          : copy.statusGuide;
  const initToggleTitle = initSubMode === "guide" ? copy.switchToActTitle : copy.switchToGuideTitle;

  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `script-src 'nonce-${options.nonce}'`,
    "img-src data:",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");

  const safeCopyJson = JSON.stringify(LIVE_CAPSULE_COPY).replace(/</g, "\\u003c");
  const safeInitialStateJson = JSON.stringify({
    ...defaultLiveCapsuleState(initialLocale),
    ...sanitizeLiveCapsuleStatePatch(options.initialState),
    locale: initialLocale,
  }).replace(/</g, "\\u003c");

  return `<!doctype html>
<html lang="${escapeHtmlAttr(initialLocale)}" data-appearance="${appearance}" data-status="${initStatus}" data-submode="${initSubMode}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<title>${escapeHtmlAttr(copy.title)}</title>
<style>
  :root {
    --radius-capsule: 9999px;
    --font-sans: -apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
    --ease-standard: cubic-bezier(0.2, 0, 0, 1);
    --surface: rgba(252, 252, 249, 0.88);
    --surface-sheen: linear-gradient(180deg, rgba(255, 255, 255, 0.52) 0%, rgba(255, 255, 255, 0.04) 100%);
    --text: #181a1d;
    --secondary: #565c66;
    --border: rgba(24, 26, 29, 0.12);
    --rim: rgba(255, 255, 255, 0.9);
    --divider: rgba(24, 26, 29, 0.1);
    --pill-bg: rgba(24, 26, 29, 0.055);
    --pill-hover: rgba(24, 26, 29, 0.1);
    --pill-active-bg: rgba(45, 118, 86, 0.14);
    --pill-active-border: rgba(45, 118, 86, 0.34);
    --pill-active-text: #1f5c41;
    --status-guide: #2f855a;
    --status-guide-glow: rgba(47, 133, 90, 0.32);
    --status-act: #d97706;
    --status-act-glow: rgba(217, 119, 6, 0.34);
    --status-preempted: #b45309;
    --status-preempted-glow: rgba(180, 83, 9, 0.28);
    --status-stopped: #dc2626;
    --status-stopped-glow: rgba(220, 38, 38, 0.3);
    --wave-idle: rgba(24, 26, 29, 0.22);
    --wave-active: #2f855a;
    --stop-bg: #dc2626;
    --stop-hover: #b91c1c;
    --stop-text: #ffffff;
    --stop-kbd-bg: rgba(255, 255, 255, 0.2);
    --shadow: 0 3px 10px rgba(22, 35, 43, 0.1), 0 10px 26px -6px rgba(22, 35, 43, 0.22);
  }
  :root[data-appearance="dark"] {
    color-scheme: dark;
    --surface: rgba(24, 26, 31, 0.88);
    --surface-sheen: linear-gradient(180deg, rgba(255, 255, 255, 0.07) 0%, rgba(0, 0, 0, 0.12) 100%);
    --text: #eff1f5;
    --secondary: #a1a8b5;
    --border: rgba(255, 255, 255, 0.13);
    --rim: rgba(255, 255, 255, 0.16);
    --divider: rgba(255, 255, 255, 0.12);
    --pill-bg: rgba(255, 255, 255, 0.08);
    --pill-hover: rgba(255, 255, 255, 0.14);
    --pill-active-bg: rgba(74, 222, 128, 0.16);
    --pill-active-border: rgba(74, 222, 128, 0.36);
    --pill-active-text: #86efac;
    --status-guide: #4ade80;
    --status-guide-glow: rgba(74, 222, 128, 0.35);
    --status-act: #fbbf24;
    --status-act-glow: rgba(251, 191, 36, 0.36);
    --status-preempted: #f59e0b;
    --status-preempted-glow: rgba(245, 158, 11, 0.3);
    --status-stopped: #f87171;
    --status-stopped-glow: rgba(248, 113, 113, 0.32);
    --wave-idle: rgba(239, 241, 245, 0.24);
    --wave-active: #4ade80;
    --stop-bg: #ef4444;
    --stop-hover: #dc2626;
    --stop-text: #ffffff;
    --stop-kbd-bg: rgba(0, 0, 0, 0.24);
    --shadow: 0 4px 12px rgba(0, 0, 0, 0.4), 0 12px 28px -6px rgba(0, 0, 0, 0.62);
  }
  @media (prefers-reduced-transparency: reduce) {
    :root {
      --surface: #fcfcf9;
      --surface-sheen: none;
      --rim: transparent;
      --border: rgba(24, 26, 29, 0.22);
    }
    :root[data-appearance="dark"] {
      --surface: #181a1f;
      --surface-sheen: none;
      --rim: transparent;
      --border: rgba(255, 255, 255, 0.22);
    }
    .capsule {
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    font-family: var(--font-sans);
    color: var(--text);
    -webkit-font-smoothing: antialiased;
    user-select: none;
  }
  .shell {
    width: 100%;
    height: 100%;
    padding: 10px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .capsule {
    width: 100%;
    height: 48px;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 6px 0 13px;
    border-radius: 9999px;
    background: var(--surface-sheen), var(--surface);
    backdrop-filter: blur(22px) saturate(1.45);
    -webkit-backdrop-filter: blur(22px) saturate(1.45);
    border: 1px solid var(--border);
    box-shadow:
      inset 0 1px 0 var(--rim),
      var(--shadow);
    -webkit-app-region: drag;
  }
  .status {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 74px;
    flex-shrink: 0;
  }
  .dot-wrap {
    position: relative;
    width: 10px;
    height: 10px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .dot-halo {
    position: absolute;
    inset: -3px;
    border-radius: 9999px;
    background: var(--status-guide-glow);
    animation: capsule-breathe 2.2s ease-in-out infinite;
  }
  .dot {
    position: relative;
    width: 8px;
    height: 8px;
    border-radius: 9999px;
    background: var(--status-guide);
    transition: background-color 140ms var(--ease-standard);
  }
  :root[data-status="act"] .dot { background: var(--status-act); }
  :root[data-status="act"] .dot-halo { background: var(--status-act-glow); animation-duration: 1.45s; }
  :root[data-status="preempted"] .dot { background: var(--status-preempted); }
  :root[data-status="preempted"] .dot-halo { background: var(--status-preempted-glow); animation: none; opacity: 0.55; }
  :root[data-status="stopped"] .dot { background: var(--status-stopped); }
  :root[data-status="stopped"] .dot-halo { background: var(--status-stopped-glow); animation: none; opacity: 0.45; }
  .status-text {
    font-size: 12.5px;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 82px;
  }
  .waveform {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 2.5px;
    height: 22px;
    padding: 0 2px;
    flex-shrink: 0;
  }
  .wf-bar {
    width: 2.5px;
    height: 4px;
    border-radius: 9999px;
    background: var(--wave-idle);
    transition: height 90ms var(--ease-standard), background-color 140ms var(--ease-standard);
  }
  .waveform[data-active="true"] .wf-bar {
    background: var(--wave-active);
  }
  :root[data-status="act"] .waveform[data-active="true"] .wf-bar {
    background: var(--status-act);
  }
  .divider {
    width: 1px;
    height: 20px;
    background: var(--divider);
    flex-shrink: 0;
  }
  .actions {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 6px;
    min-width: 0;
    -webkit-app-region: no-drag;
  }
  button {
    appearance: none;
    border: 1px solid transparent;
    border-radius: 9999px;
    font-family: inherit;
    font-size: 12px;
    font-weight: 600;
    line-height: 1;
    height: 34px;
    padding: 0 11px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    white-space: nowrap;
    cursor: pointer;
    flex-shrink: 0;
    transition: background-color 120ms var(--ease-standard), color 120ms var(--ease-standard), border-color 120ms var(--ease-standard), transform 100ms var(--ease-standard), opacity 120ms var(--ease-standard);
  }
  button svg {
    width: 13px;
    height: 13px;
    flex-shrink: 0;
  }
  button:active:not(:disabled) {
    transform: scale(0.97);
  }
  button:focus-visible {
    outline: 2px solid var(--status-guide);
    outline-offset: 1px;
  }
  button:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .btn-pill {
    background: var(--pill-bg);
    color: var(--text);
  }
  .btn-pill:hover:not(:disabled) {
    background: var(--pill-hover);
  }
  .btn-mode[aria-pressed="true"] {
    background: var(--pill-active-bg);
    border-color: var(--pill-active-border);
    color: var(--pill-active-text);
  }
  .btn-bg {
    color: var(--secondary);
  }
  .btn-bg:hover:not(:disabled) {
    color: var(--text);
  }
  .btn-stop {
    background: var(--stop-bg);
    color: var(--stop-text);
    padding: 0 10px 0 11px;
    box-shadow: 0 1px 4px rgba(220, 38, 38, 0.34);
  }
  .btn-stop:hover:not(:disabled) {
    background: var(--stop-hover);
  }
  .stop-kbd {
    font-family: inherit;
    font-size: 10.5px;
    font-weight: 600;
    padding: 2px 6px;
    border-radius: 9999px;
    background: var(--stop-kbd-bg);
    color: var(--stop-text);
    letter-spacing: 0.01em;
  }
  @keyframes capsule-breathe {
    0%, 100% { transform: scale(0.85); opacity: 0.35; }
    50% { transform: scale(1.32); opacity: 0.92; }
  }
  @media (prefers-reduced-motion: reduce) {
    .dot-halo {
      animation: none !important;
      opacity: 0.5;
    }
    .dot, .wf-bar, button {
      transition: none !important;
    }
    button:active:not(:disabled) {
      transform: none;
    }
  }
</style>
</head>
<body>
  <div class="shell">
    <div class="capsule" id="capsule-root" role="region" aria-label="${escapeHtmlAttr(copy.regionAria)}">
      <div class="status" id="status-pill" aria-live="polite">
        <span class="dot-wrap" aria-hidden="true">
          <span class="dot-halo"></span>
          <span class="dot"></span>
        </span>
        <span class="status-text" id="status-label">${escapeHtmlAttr(initStatusLabel)}</span>
      </div>
      <div class="waveform" id="voice-waveform" role="meter" aria-label="${escapeHtmlAttr(copy.voiceAria)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" data-active="false">
        <span class="wf-bar" id="wf-0"></span>
        <span class="wf-bar" id="wf-1"></span>
        <span class="wf-bar" id="wf-2"></span>
        <span class="wf-bar" id="wf-3"></span>
        <span class="wf-bar" id="wf-4"></span>
      </div>
      <span class="divider" aria-hidden="true"></span>
      <div class="actions">
        <button type="button" class="btn-pill btn-mode" id="btn-toggle-submode" data-action="toggle-submode" aria-pressed="${initSubMode === "act" ? "true" : "false"}" title="${escapeHtmlAttr(initToggleTitle)}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 16V4m0 0-3 3m3-3 3 3M17 8v12m0 0 3-3m-3 3-3-3"/></svg>
          <span id="lbl-toggle">${escapeHtmlAttr(copy.toggleLabel)}</span>
        </button>
        <button type="button" class="btn-pill btn-bg" id="btn-handoff-bg" data-action="handoff-bg" title="${escapeHtmlAttr(copy.handoffBgTitle)}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="14" height="11" rx="2.5"/><path d="M7 19h11a3 3 0 0 0 3-3V8"/></svg>
          <span id="lbl-handoff-bg">${escapeHtmlAttr(copy.handoffBg)}</span>
        </button>
        <button type="button" class="btn-stop" id="btn-emergency-stop" data-action="emergency-stop" title="${escapeHtmlAttr(copy.emergencyStopTitle)}" aria-label="${escapeHtmlAttr(copy.emergencyStopTitle)}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>
          <span id="lbl-stop">${escapeHtmlAttr(copy.emergencyStop)}</span>
          <kbd class="stop-kbd" id="lbl-stop-hint">${escapeHtmlAttr(copy.emergencyStopHint)}</kbd>
        </button>
      </div>
    </div>
  </div>
  <script nonce="${options.nonce}">
    (() => {
      const api = window.ramulusLiveCapsule;
      const COPY = ${safeCopyJson};
      const WEIGHTS = [0.45, 0.78, 1.0, 0.82, 0.52];

      const rootEl = document.getElementById("capsule-root");
      const statusLabelEl = document.getElementById("status-label");
      const waveformEl = document.getElementById("voice-waveform");
      const bars = [0, 1, 2, 3, 4].map((i) => document.getElementById("wf-" + i));
      const toggleBtn = document.getElementById("btn-toggle-submode");
      const toggleLabelEl = document.getElementById("lbl-toggle");
      const handoffBtn = document.getElementById("btn-handoff-bg");
      const handoffLabelEl = document.getElementById("lbl-handoff-bg");
      const stopBtn = document.getElementById("btn-emergency-stop");
      const stopLabelEl = document.getElementById("lbl-stop");
      const stopHintEl = document.getElementById("lbl-stop-hint");

      let currentState = ${safeInitialStateJson};

      function resolveCopy(loc) {
        return COPY[loc] || COPY.en;
      }

      function renderState(state) {
        if (!state || typeof state !== "object") return;
        currentState = state;
        const loc = COPY[state.locale] ? state.locale : "en";
        const c = resolveCopy(loc);
        const status = state.status || "guide";
        const subMode = state.subMode === "act" ? "act" : "guide";
        const level = typeof state.voiceLevel === "number" && Number.isFinite(state.voiceLevel)
          ? Math.max(0, Math.min(1, state.voiceLevel))
          : 0;
        const voiceActive = Boolean(state.voiceActive || level > 0.03);

        document.documentElement.lang = loc;
        document.title = c.title;
        document.documentElement.dataset.status = status;
        document.documentElement.dataset.submode = subMode;

        if (rootEl) rootEl.setAttribute("aria-label", c.regionAria);

        if (statusLabelEl) {
          statusLabelEl.textContent =
            status === "act"
              ? c.statusAct
              : status === "preempted"
                ? c.statusPreempted
                : status === "stopped"
                  ? c.statusStopped
                  : c.statusGuide;
        }

        if (waveformEl) {
          waveformEl.setAttribute("aria-label", c.voiceAria);
          waveformEl.setAttribute("aria-valuenow", String(Math.round(level * 100)));
          waveformEl.dataset.active = voiceActive ? "true" : "false";
        }

        for (let i = 0; i < bars.length; i += 1) {
          const bar = bars[i];
          if (!bar) continue;
          const scaled = voiceActive ? 4 + Math.round(level * WEIGHTS[i] * 16) : 4;
          bar.style.height = Math.max(4, Math.min(20, scaled)) + "px";
        }

        const isStopped = status === "stopped";
        if (toggleBtn) {
          toggleBtn.setAttribute("aria-pressed", String(subMode === "act"));
          toggleBtn.title = subMode === "guide" ? c.switchToActTitle : c.switchToGuideTitle;
          toggleBtn.disabled = isStopped;
        }
        if (toggleLabelEl) toggleLabelEl.textContent = c.toggleLabel;

        if (handoffBtn) {
          handoffBtn.title = c.handoffBgTitle;
          handoffBtn.disabled = isStopped;
        }
        if (handoffLabelEl) handoffLabelEl.textContent = c.handoffBg;

        if (stopBtn) {
          stopBtn.title = c.emergencyStopTitle;
          stopBtn.setAttribute("aria-label", c.emergencyStopTitle);
        }
        if (stopLabelEl) stopLabelEl.textContent = c.emergencyStop;
        if (stopHintEl) stopHintEl.textContent = c.emergencyStopHint;
      }

      function applyPayload(payload) {
        if (!payload || typeof payload !== "object") return;
        if (typeof payload.dark === "boolean") {
          document.documentElement.dataset.appearance = payload.dark ? "dark" : "light";
        }
        if (payload.state) renderState(payload.state);
      }

      toggleBtn?.addEventListener("click", () => {
        if (!api || currentState.status === "stopped") return;
        const targetSubMode = currentState.subMode === "act" ? "guide" : "act";
        void api.dispatchAction({
          kind: "toggle-submode",
          targetSubMode,
          sessionId: currentState.sessionId ?? null,
        });
      });

      handoffBtn?.addEventListener("click", () => {
        if (!api || currentState.status === "stopped") return;
        void api.dispatchAction({
          kind: "handoff-bg",
          sessionId: currentState.sessionId ?? null,
        });
      });

      stopBtn?.addEventListener("click", () => {
        if (!api) return;
        void api.dispatchAction({
          kind: "emergency-stop",
          sessionId: currentState.sessionId ?? null,
        });
      });

      api?.onState?.((payload) => applyPayload(payload));
      api?.onThemeChange?.((dark) => {
        document.documentElement.dataset.appearance = dark ? "dark" : "light";
      });
      renderState(currentState);
      void api?.getState?.().then((initial) => applyPayload(initial));
    })();
  </script>
</body>
</html>`;
}

export function createLiveCapsuleController(options: LiveCapsuleControllerOptions): LiveCapsuleController {
  const platform = options.platform ?? process.platform;
  const isMac = platform === "darwin";
  const WindowCtor = options.BrowserWindowCtor ?? BrowserWindow;

  let capsuleWin: BrowserWindow | null = null;
  let capsuleReady = false;
  let disposed = false;
  let state: LiveCapsuleState = defaultLiveCapsuleState(normalizeDesktopLocale(options.initialLocale));

  const isTrustedCapsuleSender = (e: { sender: unknown; senderFrame: unknown }): boolean => {
    if (disposed || options.isQuitting()) return false;
    if (!capsuleWin || capsuleWin.isDestroyed?.()) return false;
    const wc = capsuleWin.webContents;
    return e.sender === wc && e.senderFrame === wc.mainFrame;
  };

  const buildPayload = (): LiveCapsuleRenderPayload => ({
    state: { ...state },
    dark: Boolean(nativeTheme?.shouldUseDarkColors),
    platform,
  });

  const pushState = (): void => {
    if (!capsuleWin || capsuleWin.isDestroyed?.()) return;
    capsuleWin.webContents.send?.(LIVE_CAPSULE_INTERNAL_CHANNELS.statePush, buildPayload());
  };

  if (typeof ipcMain?.handle === "function") {
    ipcMain.handle(LIVE_CAPSULE_INTERNAL_CHANNELS.getState, (e) => {
      if (!isTrustedCapsuleSender(e)) {
        throw new Error("untrusted sender");
      }
      return buildPayload();
    });

    ipcMain.handle(LIVE_CAPSULE_INTERNAL_CHANNELS.action, (e, rawAction: unknown) => {
      if (!isTrustedCapsuleSender(e)) {
        throw new Error("untrusted sender");
      }
      const action = sanitizeLiveCapsuleAction(rawAction);
      if (!action) return false;
      options.onAction(action);
      return true;
    });
  }

  const onThemeUpdated = () => {
    if (!capsuleWin || capsuleWin.isDestroyed?.()) return;
    capsuleWin.webContents.send?.(LIVE_CAPSULE_INTERNAL_CHANNELS.themePush, Boolean(nativeTheme?.shouldUseDarkColors));
  };
  nativeTheme?.on?.("updated", onThemeUpdated);

  function resolveWorkArea(): Rectangle | null {
    try {
      if (state.displayId !== null) {
        const match = screen?.getAllDisplays?.().find((d) => d.id === state.displayId);
        if (match?.workArea) return match.workArea;
      }
      const point = screen?.getCursorScreenPoint?.();
      const display = point ? screen?.getDisplayNearestPoint?.(point) : screen?.getPrimaryDisplay?.();
      return display?.workArea ?? screen?.getAllDisplays?.()[0]?.workArea ?? null;
    } catch {
      return null;
    }
  }

  function positionWindow(win: BrowserWindow): void {
    try {
      const workArea = resolveWorkArea();
      if (!workArea || typeof win.setPosition !== "function") return;
      const { x, y } = computeLiveCapsulePosition({
        workArea,
        width: LIVE_CAPSULE_WIDTH,
        height: LIVE_CAPSULE_HEIGHT,
      });
      win.setPosition(x, y, false);
    } catch {
      // Ignore display positioning errors in headless or test environments.
    }
  }

  function ensureWindow(): BrowserWindow | null {
    if (disposed || options.isQuitting()) return null;
    if (capsuleWin && !capsuleWin.isDestroyed?.()) return capsuleWin;

    const dark = Boolean(nativeTheme?.shouldUseDarkColors);
    const win = new WindowCtor({
      width: LIVE_CAPSULE_WIDTH,
      height: LIVE_CAPSULE_HEIGHT,
      title: LIVE_CAPSULE_WINDOW_TITLE,
      focusable: false,
      alwaysOnTop: true,
      transparent: true,
      backgroundColor: "#00000000",
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: true,
      show: false,
      webPreferences: {
        preload: options.preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        spellcheck: false,
        partition: LIVE_CAPSULE_PARTITION,
        additionalArguments: [LIVE_CAPSULE_PRELOAD_ARG],
      },
    });

    capsuleWin = win;

    if (isMac) {
      // Keep `skipTransformProcessType: true` so macOS never hides the main Desktop app's Dock icon.
      win.setVisibleOnAllWorkspaces?.(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
      win.setAlwaysOnTop?.(true, "status");
    } else {
      win.setAlwaysOnTop?.(true, "floating");
    }

    const nonce = randomBytes(16).toString("base64");
    const html = buildLiveCapsuleHtml({
      dark,
      nonce,
      locale: state.locale,
      initialState: state,
    });
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

    // Strict navigation, popup, and permission lockdown for the floating capsule.
    win.webContents.setWindowOpenHandler?.(() => ({ action: "deny" }));
    win.webContents.on?.("will-navigate", (e) => {
      if (e.url !== dataUrl) e.preventDefault();
    });
    win.webContents.on?.("will-frame-navigate", (e) => {
      if (!e.isMainFrame || e.url !== dataUrl) e.preventDefault();
    });
    win.webContents.on?.("will-redirect", (e) => {
      e.preventDefault();
    });
    win.webContents.session?.setPermissionRequestHandler?.((_wc, _permission, cb) => cb(false));
    win.webContents.session?.setPermissionCheckHandler?.(() => false);

    win.on?.("close", (e) => {
      if (!options.isQuitting() && !disposed) {
        e?.preventDefault?.();
        win.hide?.();
      }
    });
    win.on?.("closed", () => {
      if (capsuleWin === win) {
        capsuleWin = null;
        capsuleReady = false;
      }
    });

    capsuleReady = false;
    const markReady = () => {
      if (capsuleWin === win) {
        capsuleReady = true;
        pushState();
      }
    };
    win.once?.("ready-to-show", markReady);
    win.webContents.once?.("did-finish-load", markReady);

    void Promise.resolve(win.loadURL?.(dataUrl)).catch(() => {});
    return win;
  }

  function revealFocusless(win: BrowserWindow, reposition: boolean): void {
    if (disposed || options.isQuitting() || win.isDestroyed?.()) return;
    if (reposition) positionWindow(win);
    if (typeof win.showInactive === "function") {
      win.showInactive();
    } else {
      win.show?.();
    }
    pushState();
  }

  function applyPatch(rawPatch?: LiveCapsuleStatePatch): { displayChanged: boolean } {
    const patch = sanitizeLiveCapsuleStatePatch(rawPatch);
    const prevDisplayId = state.displayId;
    const nextStatus = patch.status ?? state.status;
    let nextSubMode = patch.subMode ?? state.subMode;
    if (patch.subMode === undefined && (patch.status === "guide" || patch.status === "act")) {
      nextSubMode = patch.status;
    }
    state = {
      sessionId: patch.sessionId !== undefined ? patch.sessionId : state.sessionId,
      status: nextStatus,
      subMode: nextSubMode,
      voiceLevel: patch.voiceLevel !== undefined ? patch.voiceLevel : state.voiceLevel,
      voiceActive: patch.voiceActive !== undefined ? patch.voiceActive : state.voiceActive,
      label: patch.label !== undefined ? patch.label : state.label,
      locale: patch.locale !== undefined ? patch.locale : state.locale,
      displayId: patch.displayId !== undefined ? patch.displayId : state.displayId,
    };
    return { displayChanged: prevDisplayId !== state.displayId };
  }

  function show(initialState?: LiveCapsuleStatePatch): LiveCapsuleState {
    if (disposed || options.isQuitting()) return { ...state };
    const { displayChanged } = applyPatch(initialState);
    const wasVisible = Boolean(capsuleWin && !capsuleWin.isDestroyed?.() && capsuleWin.isVisible?.());
    const win = ensureWindow();
    if (!win || win.isDestroyed?.()) return { ...state };
    const shouldReposition = !wasVisible || displayChanged;
    const isLoading = !capsuleReady && typeof win.webContents?.isLoading === "function" && win.webContents.isLoading();
    if (isLoading && typeof win.once === "function") {
      win.once("ready-to-show", () => {
        if (capsuleWin === win) revealFocusless(win, shouldReposition);
      });
    } else {
      revealFocusless(win, shouldReposition);
    }
    return { ...state };
  }

  function hide(): void {
    if (!capsuleWin || capsuleWin.isDestroyed?.()) return;
    capsuleWin.hide?.();
  }

  function updateState(patch: LiveCapsuleStatePatch): LiveCapsuleState {
    const { displayChanged } = applyPatch(patch);
    if (capsuleWin && !capsuleWin.isDestroyed?.()) {
      if (displayChanged && capsuleWin.isVisible?.()) {
        positionWindow(capsuleWin);
      }
      pushState();
    }
    return { ...state };
  }

  function markEmergencyStopped(reason?: string | null): LiveCapsuleState {
    return updateState({
      status: "stopped",
      voiceActive: false,
      voiceLevel: 0,
      ...(typeof reason === "string" && reason.trim() ? { label: reason.trim().slice(0, 80) } : {}),
    });
  }

  function setLocale(locale: Locale): void {
    const next = normalizeDesktopLocale(locale);
    if (next === state.locale) return;
    state = { ...state, locale: next };
    pushState();
  }

  function destroy(): void {
    const win = capsuleWin;
    capsuleWin = null;
    capsuleReady = false;
    if (win && !win.isDestroyed?.()) {
      try {
        win.destroy?.();
      } catch {
        // Ignore teardown errors during shutdown.
      }
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    nativeTheme?.removeListener?.("updated", onThemeUpdated);
    if (typeof ipcMain?.removeHandler === "function") {
      try {
        ipcMain.removeHandler(LIVE_CAPSULE_INTERNAL_CHANNELS.getState);
        ipcMain.removeHandler(LIVE_CAPSULE_INTERNAL_CHANNELS.action);
      } catch {
        // Ignore handler cleanup errors.
      }
    }
    destroy();
  }

  return {
    show,
    hide,
    updateState,
    markEmergencyStopped,
    setLocale,
    getState: () => ({ ...state }),
    isVisible: () => Boolean(capsuleWin && !capsuleWin.isDestroyed?.() && capsuleWin.isVisible?.()),
    destroy,
    dispose,
  };
}
