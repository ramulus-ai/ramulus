import type { HostClient } from "@ramulus/client";
import type { ITheme } from "@xterm/xterm";
import { useCallback, useSyncExternalStore } from "react";
import { defaultTypographyPrefs, resolveTerminalFontStack } from "../../state/typography.ts";
import type { TerminalTab, UiStore } from "../../state/ui-store.ts";

export type TerminalStatus =
  | { kind: "starting" }
  | { kind: "running" }
  | { kind: "exited"; code: number | null }
  | { kind: "disconnected"; message: string }
  | { kind: "error"; message: string }
  | { kind: "gone" };

interface TerminalController {
  giveToAgent: () => void;
  openSearch: () => void;
  clear: () => void;
  copy: () => void;
  paste: () => void;
  selectAll: () => void;
  restart: () => void;
  kill: () => void;
  focus: () => void;
}

export interface TerminalRuntime {
  status: TerminalStatus;
  hasOutput: boolean;
  hasSelection: boolean;
  controller: TerminalController | null;
}

type TerminalSize = { cols: number; rows: number };
type TerminalSession = { id: string; initialSize?: TerminalSize };

const DEFAULT_RUNTIME: TerminalRuntime = Object.freeze<TerminalRuntime>({
  status: { kind: "starting" },
  hasOutput: false,
  hasSelection: false,
  controller: null,
});

const runtimes = new Map<string, TerminalRuntime>();
const listeners = new Map<string, Set<() => void>>();

function notify(localId: string) {
  const subs = listeners.get(localId);
  if (!subs) return;
  for (const fn of subs) fn();
}

export function getTerminalRuntime(localId: string): TerminalRuntime {
  return runtimes.get(localId) ?? DEFAULT_RUNTIME;
}

export function updateTerminalRuntime(localId: string, patch: Partial<TerminalRuntime>) {
  const prev = runtimes.get(localId) ?? DEFAULT_RUNTIME;
  const next: TerminalRuntime = { ...prev, ...patch };
  if (
    prev.status === next.status &&
    prev.hasOutput === next.hasOutput &&
    prev.hasSelection === next.hasSelection &&
    prev.controller === next.controller
  ) {
    return;
  }
  runtimes.set(localId, next);
  notify(localId);
}

export function clearTerminalRuntime(localId: string) {
  if (!runtimes.delete(localId)) return;
  notify(localId);
}

const NOOP_UNSUB = () => {};

export function useTerminalRuntime(localId: string | null): TerminalRuntime {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!localId) return NOOP_UNSUB;
      let set = listeners.get(localId);
      if (!set) {
        set = new Set();
        listeners.set(localId, set);
      }
      set.add(onStoreChange);
      return () => {
        set.delete(onStoreChange);
        if (!set.size) listeners.delete(localId);
      };
    },
    [localId],
  );
  const getSnapshot = useCallback(() => (localId ? getTerminalRuntime(localId) : DEFAULT_RUNTIME), [localId]);
  return useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_RUNTIME);
}

// A pane can unmount or split while the Host is still creating its terminal.
const creating = new WeakMap<TerminalTab, Promise<TerminalSession>>();

export async function ensureTerminal(
  ui: UiStore,
  client: HostClient,
  localId: string,
  size: TerminalSize,
): Promise<TerminalSession | null> {
  const tab = ui.getState().terms[localId];
  if (!tab) return null;
  if (tab.terminalId) return { id: tab.terminalId };
  const pending = creating.get(tab);
  if (pending) return pending;
  const request = client
    .createTerminal(tab.workspaceId, size)
    .then((info) => {
      ui.getState().set((s) =>
        s.terms[localId] === tab
          ? { terms: { ...s.terms, [localId]: { ...tab, terminalId: info.id, title: info.title || tab.title } } }
          : {},
      );
      return { id: info.id, initialSize: size };
    })
    .finally(() => creating.delete(tab));
  creating.set(tab, request);
  return request;
}

/**
 * Cleans an OSC 0/2 title into a concise, scannable tab label.
 * Strips control bytes, redundant `user@host:` prefixes and long leading path segments.
 */
export function formatOscTitle(raw: string): string | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-printable terminal control characters from OSC titles
  let text = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!text) return null;
  // Common zsh/bash OSC format: `user@host: ~/path` or `user@host:~/path`
  text = text.replace(/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:\s*/, "").trim();
  if (!text) return null;
  // Abbreviate deep paths while keeping short paths and commands intact.
  if (text.length > 28 && /^(~\/|\/|[A-Za-z]:\\)/.test(text) && !/\s--\S/.test(text)) {
    const sep = text.includes("\\") && !text.includes("/") ? "\\" : "/";
    const parts = text.split(sep).filter(Boolean);
    if (parts.length >= 2) {
      const tail = parts.slice(-2).join(sep);
      text = tail.length <= 28 ? tail : (parts.at(-1) ?? tail);
    }
  }
  return text.length > 48 ? `${text.slice(0, 47)}…` : text;
}

export function displayTerminalTitle(tab: TerminalTab | undefined, fallback: string): string {
  return tab?.customTitle?.trim() || tab?.oscTitle?.trim() || tab?.title?.trim() || fallback;
}

/**
 * Default monospace stack tuned for crisp ASCII, CJK, and Nerd Font / Powerline glyphs
 * (Symbols Nerd Font Mono covers PUA & Plane-15 icons without replacing Latin letters).
 */
export const TERMINAL_FONT_FAMILY = resolveTerminalFontStack(defaultTypographyPrefs());

const LIGHT_ANSI: Partial<ITheme> = {
  black: "#2c2e33",
  red: "#c23b3b",
  green: "#1f7a47",
  yellow: "#945a0c",
  blue: "#225bb5",
  magenta: "#873c9c",
  cyan: "#0e747a",
  white: "#6c707a",
  brightBlack: "#5c606a",
  brightRed: "#d64545",
  brightGreen: "#238d52",
  brightYellow: "#ab690e",
  brightBlue: "#2b6cd1",
  brightMagenta: "#9c48b3",
  brightCyan: "#128990",
  brightWhite: "#1d1e21",
};

const DARK_ANSI: Partial<ITheme> = {
  black: "#454954",
  red: "#f07c7c",
  green: "#7ad49b",
  yellow: "#e8be74",
  blue: "#7cb4f5",
  magenta: "#d296e8",
  cyan: "#6ed0d6",
  white: "#d7dbe2",
  brightBlack: "#747b89",
  brightRed: "#f79c9c",
  brightGreen: "#9be3b4",
  brightYellow: "#f2d294",
  brightBlue: "#9ec8fa",
  brightMagenta: "#e2b5f2",
  brightCyan: "#92e0e5",
  brightWhite: "#f5f7fa",
};

export function buildTerminalTheme(
  appearance: "light" | "dark",
  readVar: (name: string, fallback: string) => string,
  backgroundToken = "--inset",
): ITheme {
  const dark = appearance === "dark";
  const background = readVar(backgroundToken, dark ? "#121316" : "#f4f4f6");
  const foreground = readVar("--text", dark ? "#f1f2f5" : "#1d1e21");
  const cursor = readVar("--brand-accent", foreground);
  const selectionBackground = dark ? "#3b425299" : "#2d5ea82e";
  const selectionInactiveBackground = dark ? "#3b425259" : "#2d5ea81a";
  return {
    ...(dark ? DARK_ANSI : LIGHT_ANSI),
    background,
    foreground,
    cursor,
    cursorAccent: background,
    selectionBackground,
    selectionInactiveBackground,
  };
}

export function searchDecorations(appearance: "light" | "dark") {
  return appearance === "dark"
    ? {
        matchBackground: "#4b4228",
        matchBorder: "#8a7538",
        matchOverviewRuler: "#c4a34b",
        activeMatchBackground: "#9b7223",
        activeMatchBorder: "#f2d294",
        activeMatchColorOverviewRuler: "#f2d294",
      }
    : {
        matchBackground: "#f7e6b5",
        matchBorder: "#d4b054",
        matchOverviewRuler: "#c79a2b",
        activeMatchBackground: "#ebb849",
        activeMatchBorder: "#945a0c",
        activeMatchColorOverviewRuler: "#945a0c",
      };
}
