import "@xterm/xterm/css/xterm.css";
// Terminal tab: full-bleed xterm.js over the Host terminal API (create · stream · input · resize · close).
// Actions live in the window topbar (TopActions), context menus and contextual overlays; no redundant header bar.
// Closing the tab does not end the process; 终止进程 does.
import { HostRequestError } from "@ramulus/client";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useResolvedTheme } from "../model/use-resolved-theme.ts";
import { copyClientText, readClientText } from "../platform-io.ts";
import { useCssZoom, useFormTier, useShell, useTabHidden } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { getKeyboardState, subscribeKeyboard, useKeyboardValue } from "../shell/keyboard.ts";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";
import { FONTS_LOADED_EVENT } from "../state/font-loader.ts";
import { resolveShortcutEvent, shouldAppHandleInTerminal } from "../state/shortcuts.ts";
import { resolveTerminalFontStack } from "../state/typography.ts";
import { type TerminalTab, useUi } from "../state/ui-store.ts";
import { CoachHint } from "../ui/CoachHint.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { formDialog } from "../ui/form-dialog.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { useLongPress } from "../ui/use-long-press.ts";
import { killTerminalTab, openAgentDraftWithContext, restartTerminalTab, terminalMenuItems } from "./actions.tsx";
import {
  buildTerminalTheme,
  clearTerminalRuntime,
  displayTerminalTitle,
  ensureTerminal,
  formatOscTitle,
  searchDecorations,
  TERMINAL_FONT_FAMILY,
  type TerminalStatus,
  updateTerminalRuntime,
} from "./model/terminal.ts";
import { terminalBacklog } from "./model/terminal-backlog.ts";
import { TerminalAccessoryBar } from "./TerminalAccessoryBar.tsx";

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function excerpt(term: Terminal): string {
  const buffer = term.buffer.active;
  const lines: string[] = [];
  const end = buffer.baseY + buffer.cursorY + 1;
  for (let i = Math.max(0, end - 40); i < end; i += 1) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const text = line.translateToString(!buffer.getLine(i + 1)?.isWrapped);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.join("\n").trimEnd();
}

function fenced(text: string): string {
  const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(([run]) => run.length + 1)));
  return `${fence}\n${text}\n${fence}`;
}

export default function TerminalView({ localId, paneId }: { localId: string; paneId?: string }) {
  const api = useShell();
  const t = useT();
  const uiMeta = useUi((s) => s.terms[localId]);
  const hostTerm = useHostTree((s) => s.terminals?.find((tm) => tm.id === localId));
  const meta: TerminalTab | undefined = uiMeta
    ? hostTerm
      ? {
          ...uiMeta,
          terminalId: uiMeta.terminalId ?? hostTerm.id,
          title: hostTerm.title || uiMeta.title,
          customTitle: hostTerm.customTitle !== undefined ? hostTerm.customTitle : (uiMeta.customTitle ?? null),
          oscTitle: hostTerm.oscTitle !== undefined ? hostTerm.oscTitle : (uiMeta.oscTitle ?? null),
        }
      : uiMeta
    : hostTerm
      ? {
          workspaceId: hostTerm.workspaceId,
          title: hostTerm.title,
          customTitle: hostTerm.customTitle ?? null,
          oscTitle: hostTerm.oscTitle ?? null,
          terminalId: hostTerm.id,
        }
      : undefined;
  const unauthorized = useHostTree(
    (s) => !!meta && (api.host.connectionForWorkspace?.(meta.workspaceId) ?? s.connection) === "unauthorized",
  );
  if (meta && !unauthorized)
    return <TerminalSession key={meta.generation ?? 0} localId={localId} meta={meta} paneId={paneId} />;
  return (
    <div className="stage-empty">
      <EmptyState
        surface="stage"
        scene="terminal"
        title={t("term.gone")}
        body={t("term.goneBody")}
        actions={
          <button
            type="button"
            className="btn"
            onClick={() => api.actions.newTerminal(undefined, paneId ? { paneId } : undefined)}
          >
            <Icon name="term" cls="sm" />
            {t("wb.newTerminal")}
          </button>
        }
      />
    </div>
  );
}

function TerminalSession({
  localId,
  meta,
  paneId,
}: {
  localId: string;
  meta: TerminalTab;
  paneId?: string | undefined;
}) {
  const api = useShell();
  const tier = useFormTier();
  const isMobileTier = tier === "mobile";
  const tierRef = useRef(tier);
  tierRef.current = tier;
  const env = useDeviceEnvironment();
  const hidden = useTabHidden();
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const t = useT();
  const cssZoom = useCssZoom();
  const termPrefs = useUi((s) => s.prefs.terminal);
  const kbOpen = useKeyboardValue(env.keyboardAware, cssZoom, (kb) => kb.open);
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const showAccessoryBar = isVirtualKb || env.input.primaryPointer === "coarse" || kbOpen;
  const envRef = useRef(env);
  envRef.current = env;
  const isVirtualKbRef = useRef(isVirtualKb);
  isVirtualKbRef.current = isVirtualKb;
  const ws = useHostTree((s) => s.workspaces.find((w) => w.id === meta.workspaceId));
  const hostConnection = useHostTree((s) => api.host.connectionForWorkspace?.(meta.workspaceId) ?? s.connection);
  const box = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const webglRef = useRef<WebglAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const terminalIdRef = useRef<string | null>(meta.terminalId);
  const lastCursorRef = useRef<number | undefined>(undefined);
  const lastSizeRef = useRef("");
  const resizeRef = useRef<() => void>(() => {});
  const updateScrollStateRef = useRef<() => void>(() => {});
  const hasOutputRef = useRef(false);
  const backoffAttemptRef = useRef(0);
  const prevConnRef = useRef(hostConnection);

  const [status, setStatus] = useState<TerminalStatus>({ kind: "starting" });
  const [streamEpoch, setStreamEpoch] = useState(0);
  const [inputError, setInputError] = useState<string | null>(null);
  const [hasOutput, setHasOutput] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [touchSelectMode, setTouchSelectMode] = useState(false);
  const { theme: resolvedTheme, appearance } = useResolvedTheme();
  const appearanceRef = useRef(appearance);
  appearanceRef.current = appearance;
  const tRef = useRef(t);
  tRef.current = t;

  // In-terminal search state
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [matches, setMatches] = useState<{ index: number; count: number }>({ index: -1, count: 0 });

  const title = displayTerminalTitle(meta, t("tab.terminal"));

  const sendInput = useCallback(
    (data: string) => {
      const id = terminalIdRef.current;
      if (!id) return;
      void api.host.client.terminalInput(id, data).then(
        () => {
          setInputError((prev) => (prev !== null ? null : prev));
        },
        (error: unknown) => {
          setInputError(formatUserError(error, t));
        },
      );
    },
    [api.host.client, t],
  );

  const copySelection = useCallback(() => {
    const term = termRef.current;
    if (!term?.hasSelection()) return;
    const text = term.getSelection();
    if (!text) return;
    void copyClientText(text, api.platform).then((ok) => {
      if (ok) api.overlays.toast(t("term.copied"), { kind: "ok", ms: 1800 });
    });
  }, [api.overlays, api.platform, t]);

  const pasteClipboard = useCallback(async () => {
    const term = termRef.current;
    if (!term) return;
    const text = await readClientText(api.platform);
    if (text) {
      term.paste(text);
      if (!isVirtualKbRef.current) term.focus();
      return;
    }
    formDialog(api.overlays, {
      title: t("term.pastePromptTitle"),
      sub: t("term.pastePromptSub"),
      ok: t("term.pasteSend"),
      fields: [
        {
          id: "text",
          label: t("term.paste"),
          placeholder: t("term.pastePromptPlaceholder"),
          mono: true,
        },
      ],
      submit: async (values) => {
        const pasted = values.text ?? "";
        if (pasted) {
          if (termRef.current) termRef.current.paste(pasted);
          else sendInputRef.current(pasted);
        }
        return null;
      },
    });
  }, [api.overlays, api.platform, t]);

  const giveToAgent = useCallback(() => {
    const term = termRef.current;
    if (!term || !ws || ws.archived) return;
    const selected = term.hasSelection() ? term.getSelection().trimEnd() : "";
    if (selected) {
      openAgentDraftWithContext(
        api,
        meta.workspaceId,
        t("term.draftSelection", { title, output: fenced(selected) }),
        undefined,
        paneId ? { paneId } : undefined,
      );
      return;
    }
    const output = excerpt(term);
    if (!output) {
      api.overlays.toast(t("term.noOutput"));
      return;
    }
    openAgentDraftWithContext(
      api,
      meta.workspaceId,
      t("term.draft", { title, output: fenced(output) }),
      undefined,
      paneId ? { paneId } : undefined,
    );
  }, [api, meta.workspaceId, paneId, t, title, ws]);

  const openSearch = useCallback(() => {
    const selected = termRef.current?.hasSelection() ? termRef.current.getSelection().trim() : "";
    if (selected && !selected.includes("\n") && selected.length <= 120) setQuery(selected);
    setSearchOpen(true);
    requestAnimationFrame(() => {
      searchInput.current?.focus();
      searchInput.current?.select();
    });
  }, []);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setMatches({ index: -1, count: 0 });
    searchRef.current?.clearDecorations();
    if (!isVirtualKbRef.current) termRef.current?.focus();
  }, []);

  const restart = useCallback(() => restartTerminalTab(api, localId), [api, localId]);
  const kill = useCallback(() => killTerminalTab(api, localId), [api, localId]);

  // Keep refs to callbacks used inside xterm's imperative handlers.
  const openSearchRef = useRef(openSearch);
  openSearchRef.current = openSearch;
  const copyRef = useRef(copySelection);
  copyRef.current = copySelection;
  const sendInputRef = useRef(sendInput);
  sendInputRef.current = sendInput;

  // Publish live controller and status to the Workbench runtime registry.
  useEffect(() => {
    updateTerminalRuntime(localId, {
      status,
      hasOutput,
      hasSelection,
      controller: {
        giveToAgent,
        openSearch,
        clear: () => {
          termRef.current?.clear();
          if (!isVirtualKbRef.current) termRef.current?.focus();
        },
        copy: copySelection,
        paste: () => {
          void pasteClipboard();
        },
        selectAll: () => {
          termRef.current?.selectAll();
          if (!isVirtualKbRef.current) termRef.current?.focus();
        },
        restart,
        kill,
        focus: () => termRef.current?.focus(),
      },
    });
  }, [localId, status, hasOutput, hasSelection, giveToAgent, openSearch, copySelection, pasteClipboard, restart, kill]);

  useEffect(
    () => () => {
      clearTerminalRuntime(localId);
    },
    [localId],
  );

  // Drive SearchAddon incrementally when search query/options/theme change.
  const runSearch = useCallback(
    (direction: "next" | "prev", incremental = false) => {
      const addon = searchRef.current;
      if (!addon) return;
      if (!query) {
        addon.clearDecorations();
        setMatches({ index: -1, count: 0 });
        return;
      }
      const opts = {
        caseSensitive,
        regex,
        incremental,
        decorations: searchDecorations(appearance),
      };
      if (direction === "prev") addon.findPrevious(query, opts);
      else addon.findNext(query, opts);
    },
    [appearance, caseSensitive, query, regex],
  );

  useEffect(() => {
    if (!searchOpen) return;
    runSearch("next", true);
  }, [searchOpen, runSearch]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const client = api.host.client;
    const reducedMotion = !!globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const initPrefs = api.ui.getState().prefs;
    const initTermPrefs = initPrefs.terminal;
    const initStageScale = tierRef.current === "mobile" ? 1 : initPrefs.stageScale;
    const initFontSize = Math.max(9, Math.min(28, Math.round(initTermPrefs.fontSize * initStageScale)));
    const term = new Terminal({
      allowProposedApi: true,
      disableStdin: true,
      scrollback: initTermPrefs.scrollback,
      fontFamily: resolveTerminalFontStack(initPrefs.typography) || TERMINAL_FONT_FAMILY,
      fontSize: initFontSize,
      lineHeight: initTermPrefs.lineHeight,
      letterSpacing: 0,
      cursorStyle: initTermPrefs.cursorStyle,
      cursorWidth: 2,
      cursorInactiveStyle: "none",
      cursorBlink: !reducedMotion && initTermPrefs.cursorBlink,
      customGlyphs: true,
      rescaleOverlappingGlyphs: true,
      macOptionIsMeta: initTermPrefs.macOptionIsMeta,
      rightClickSelectsWord: false,
      theme: buildTerminalTheme(appearanceRef.current, cssVar, "--surface"),
    });
    termRef.current = term;

    const fit = new FitAddon();
    const unicode11 = new Unicode11Addon();
    const search = new SearchAddon({ highlightLimit: 1000 });
    const webLinks = new WebLinksAddon((_event, uri) => {
      const parsed = URL.parse(uri);
      if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return;
      if (api.platform.openExternal) api.platform.openExternal(parsed.href);
      else globalThis.open?.(parsed.href, "_blank", "noopener,noreferrer");
    });

    term.loadAddon(fit);
    term.loadAddon(unicode11);
    term.unicode.activeVersion = "11";
    term.loadAddon(search);
    term.loadAddon(webLinks);
    searchRef.current = search;

    const searchSub = search.onDidChangeResults((r) => {
      setMatches({ index: r.resultIndex, count: r.resultCount });
    });

    term.open(el);
    term.textarea?.setAttribute("aria-label", api.t("term.input"));

    let webgl: WebglAddon | null = null;
    if (envRef.current.formFactor === "desktop" && !hiddenRef.current) {
      try {
        const addon = new WebglAddon();
        addon.onContextLoss(() => {
          addon.dispose();
          if (webgl === addon) webgl = null;
          if (webglRef.current === addon) webglRef.current = null;
        });
        term.loadAddon(addon);
        webgl = addon;
        webglRef.current = addon;
      } catch {
        // Headless / non-WebGL environments gracefully stay on the DOM renderer.
      }
    }

    if (el.clientWidth > 0 && el.clientHeight > 0) fit.fit();

    const plat = navigator.platform || navigator.userAgent || "";
    const ua = navigator.userAgent || "";
    const isAppleMobile =
      /iphone|ipad|ipod/i.test(plat) ||
      /iphone|ipad|ipod/i.test(ua) ||
      (/macintosh/i.test(ua) && (navigator.maxTouchPoints || 0) > 1);
    const isMacDesktop = /mac/i.test(plat) && !isAppleMobile;
    term.attachCustomKeyEventHandler((e) => {
      const isMac = isMacDesktop || (isAppleMobile && envRef.current.input.keyboardMode === "hardware");
      const k = e.key.toLowerCase();
      const shortcuts = api.ui.getState().prefs.shortcuts;
      const termAction = resolveShortcutEvent(e, shortcuts, { mac: isMac, scopes: ["terminal"] });
      // In-terminal search: configurable terminal-find (default ⌘F on macOS; Ctrl+Shift+F on non-macOS to preserve Ctrl+F readline).
      const isDefaultNonMacFind = !isMac && e.ctrlKey && e.shiftKey && !e.altKey && k === "f";
      if ((termAction === "terminal-find" && (isMac || !e.ctrlKey || e.shiftKey || e.altKey)) || isDefaultNonMacFind) {
        if (e.type === "keydown") {
          e.preventDefault();
          e.stopPropagation();
          openSearchRef.current();
        }
        return false;
      }
      if (termAction === "terminal-clear") {
        if (e.type === "keydown") {
          e.preventDefault();
          e.stopPropagation();
          term.clear();
        }
        return false;
      }
      // Copy selection on Cmd+C / Ctrl+Shift+C.
      if ((isMac ? e.metaKey && !e.ctrlKey && !e.shiftKey : e.ctrlKey && e.shiftKey) && k === "c") {
        if (term.hasSelection()) {
          if (e.type === "keydown") {
            e.preventDefault();
            copyRef.current();
          }
          return false;
        }
        return !isMac;
      }
      // Native browser paste on Cmd+V / Ctrl+Shift+V.
      if ((isMac ? e.metaKey && !e.ctrlKey && !e.shiftKey : e.ctrlKey && e.shiftKey) && k === "v") {
        return false;
      }
      if (isMac && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        if (e.key === "Backspace") {
          if (e.type === "keydown") {
            e.preventDefault();
            sendInputRef.current("\x15");
          }
          return false;
        }
        if (e.key === "ArrowLeft") {
          if (e.type === "keydown") {
            e.preventDefault();
            sendInputRef.current("\x01");
          }
          return false;
        }
        if (e.key === "ArrowRight") {
          if (e.type === "keydown") {
            e.preventDefault();
            sendInputRef.current("\x05");
          }
          return false;
        }
      }
      if (shouldAppHandleInTerminal(e, shortcuts, isMac)) {
        return false;
      }
      if (isMac && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
        if (e.key === "ArrowLeft") {
          if (e.type === "keydown") {
            e.preventDefault();
            sendInputRef.current("\x1bb");
          }
          return false;
        }
        if (e.key === "ArrowRight") {
          if (e.type === "keydown") {
            e.preventDefault();
            sendInputRef.current("\x1bf");
          }
          return false;
        }
        if (e.key === "Backspace") {
          if (e.type === "keydown") {
            e.preventDefault();
            sendInputRef.current("\x17");
          }
          return false;
        }
      }
      return true;
    });

    let disposed = false;
    lastSizeRef.current = "";

    const updateScrollState = () => {
      if (disposed) return;
      const buf = term.buffer.active;
      setScrolledUp(buf.baseY > 0 && buf.viewportY < buf.baseY - 1);
    };
    updateScrollStateRef.current = updateScrollState;

    const resize = () => {
      if (disposed || !el.clientWidth || !el.clientHeight) return;
      fit.fit();
      updateScrollState();
      const { cols, rows } = term;
      const size = `${cols}:${rows}`;
      const id = terminalIdRef.current;
      // Resolve `.pane` dynamically so moving a live terminal tab across split panes via Stage's
      // tab host pool never reads a stale pane reference.
      const currentPane = el.closest<HTMLElement>(".pane");
      if (currentPane?.dataset.focus !== "true" || !id || size === lastSizeRef.current) return;
      lastSizeRef.current = size;
      void client.terminalResize(id, { cols, rows }).catch(() => {
        if (lastSizeRef.current === size) lastSizeRef.current = "";
      });
    };
    resizeRef.current = resize;

    const dataSub = term.onData((data) => {
      const id = terminalIdRef.current;
      if (id) {
        void client.terminalInput(id, data).then(
          () => {
            if (!disposed) setInputError((prev) => (prev !== null ? null : prev));
          },
          (error: unknown) => {
            if (!disposed) setInputError(formatUserError(error, tRef.current));
          },
        );
      }
    });
    const titleSub = term.onTitleChange((raw) => {
      if (disposed) return;
      const formatted = formatOscTitle(raw);
      if (!formatted) return;
      api.ui.getState().set((s) => {
        const cur = s.terms[localId];
        if (!cur || cur.oscTitle === formatted) return {};
        return { terms: { ...s.terms, [localId]: { ...cur, oscTitle: formatted } } };
      });
    });
    const selectionSub = term.onSelectionChange(() => {
      if (disposed) return;
      const sel = term.hasSelection() ? term.getSelection() : "";
      const hasSel = sel.trim().length > 0;
      setHasSelection(hasSel);
      if (hasSel && api.ui.getState().prefs.terminal.copyOnSelect) {
        void copyClientText(sel, api.platform);
      }
    });
    const scrollSub = term.onScroll(updateScrollState);

    void document.fonts?.ready.then(() => {
      if (disposed) return;
      webgl?.clearTextureAtlas();
      term.clearTextureAtlas();
      resize();
    });

    // xterm reflows its scrollback and resizes the remote PTY. Fit once at the
    // settled size during keyboard motion or shell drag-resize, including a reversal with no final resize.
    let pendingFit = false;
    const isDeferringFit = () => {
      if (hiddenRef.current) return true;
      const { phase } = getKeyboardState();
      return phase === "opening" || phase === "closing" || isShellResizing();
    };
    const flushDeferredFit = () => {
      if (!pendingFit || isDeferringFit()) return;
      pendingFit = false;
      resize();
    };
    const ro = new ResizeObserver(() => {
      if (hiddenRef.current) return;
      pendingFit = isDeferringFit();
      if (!pendingFit) resize();
    });
    const stopKeyboard = subscribeKeyboard(flushDeferredFit);
    const stopShellResize = subscribeShellResizing(flushDeferredFit);
    ro.observe(el);
    let zoomRaf: number | null = null;
    const onZoomChange = () => {
      if (hiddenRef.current) return;
      if (zoomRaf !== null) cancelAnimationFrame(zoomRaf);
      zoomRaf = requestAnimationFrame(() => {
        zoomRaf = null;
        if (disposed || hiddenRef.current) return;
        webglRef.current?.clearTextureAtlas();
        term.clearTextureAtlas();
        resize();
      });
    };
    window.addEventListener("ramulus:zoom-change", onZoomChange);
    const initialPane = el.closest<HTMLElement>(".pane");
    if (
      initialPane?.dataset.focus === "true" &&
      !api.overlays.hasOverlay() &&
      globalThis.matchMedia?.("(pointer: fine)").matches
    )
      term.focus();

    return () => {
      disposed = true;
      if (zoomRaf !== null) cancelAnimationFrame(zoomRaf);
      window.removeEventListener("ramulus:zoom-change", onZoomChange);
      ro.disconnect();
      stopKeyboard();
      stopShellResize();
      searchSub.dispose();
      dataSub.dispose();
      titleSub.dispose();
      selectionSub.dispose();
      scrollSub.dispose();
      webglRef.current?.dispose();
      webglRef.current = null;
      webgl = null;
      term.dispose();
      termRef.current = null;
      searchRef.current = null;
    };
  }, [api, localId]);

  // Rebind `.pane[data-focus]` observation whenever this live terminal tab moves across split panes.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const pane = el.closest<HTMLElement>(".pane");
    if (!pane) return;
    const paneFocus = new MutationObserver(() => {
      if (hiddenRef.current) return;
      lastSizeRef.current = "";
      resizeRef.current();
    });
    paneFocus.observe(pane, { attributes: true, attributeFilter: ["data-focus"] });
    if (!hiddenRef.current && paneId) {
      lastSizeRef.current = "";
      resizeRef.current();
    }
    return () => paneFocus.disconnect();
  }, [paneId]);

  // Hibernate GPU WebGL contexts when kept-alive terminal tabs are hidden so Chromium never hits
  // its 8–16 WebGL context limit across kept-alive terminals, and re-attach cleanly on reveal.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (hidden) {
      if (webglRef.current) {
        try {
          webglRef.current.dispose();
        } catch {
          // Ignore teardown errors if context was already lost
        }
        webglRef.current = null;
      }
      return;
    }
    if (envRef.current.formFactor === "desktop" && !webglRef.current) {
      try {
        const addon = new WebglAddon();
        addon.onContextLoss(() => {
          addon.dispose();
          if (webglRef.current === addon) webglRef.current = null;
        });
        term.loadAddon(addon);
        webglRef.current = addon;
      } catch {
        // Fallback to DOM renderer when WebGL is unavailable
      }
    }
    lastSizeRef.current = "";
    resizeRef.current();
    updateScrollStateRef.current();
  }, [hidden]);

  // Apply live Terminal, Typography & Stage Scale preferences without recreating PTY.
  const typography = useUi((s) => s.prefs.typography);
  const stageScale = useUi((s) => s.prefs.stageScale);
  const effectiveTermFontSize = Math.max(
    9,
    Math.min(28, Math.round(termPrefs.fontSize * (isMobileTier ? 1 : stageScale))),
  );
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const reducedMotion = !!globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const nextFontFamily = resolveTerminalFontStack(typography) || TERMINAL_FONT_FAMILY;
    const layoutChanged =
      term.options.fontFamily !== nextFontFamily ||
      term.options.fontSize !== effectiveTermFontSize ||
      term.options.lineHeight !== termPrefs.lineHeight;
    term.options.fontFamily = nextFontFamily;
    term.options.fontSize = effectiveTermFontSize;
    term.options.lineHeight = termPrefs.lineHeight;
    term.options.cursorStyle = termPrefs.cursorStyle;
    term.options.cursorBlink = !hidden && !reducedMotion && termPrefs.cursorBlink;
    term.options.scrollback = termPrefs.scrollback;
    term.options.macOptionIsMeta = termPrefs.macOptionIsMeta;
    if (layoutChanged) {
      webglRef.current?.clearTextureAtlas();
      term.clearTextureAtlas();
      resizeRef.current();
    }
  }, [hidden, termPrefs, typography, effectiveTermFontSize]);

  // Refresh xterm WebGL glyph atlas whenever a lazy-loaded bundled font finishes arriving.
  useEffect(() => {
    const onFontsLoaded = () => {
      const term = termRef.current;
      if (!term || hiddenRef.current) return;
      webglRef.current?.clearTextureAtlas();
      term.clearTextureAtlas();
      resizeRef.current();
    };
    window.addEventListener(FONTS_LOADED_EVENT, onFontsLoaded);
    return () => window.removeEventListener(FONTS_LOADED_EVENT, onFontsLoaded);
  }, []);

  // Stream lifecycle: reconnects without disposing the xterm instance so 5,000-line scrollback is preserved.
  // biome-ignore lint/correctness/useExhaustiveDependencies: streamEpoch triggers PTY stream reconnect without recreating xterm
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const client = api.host.client;
    const abort = new AbortController();
    let cancelled = false;
    let stableTimer: ReturnType<typeof setTimeout> | undefined;
    const backlog = terminalBacklog();
    term.options.disableStdin = true;
    let opened = false;
    const markOpen = () => {
      if (cancelled || opened) return;
      opened = true;
      term.options.disableStdin = false;
      setInputError(null);
      setStatus({ kind: "running" });
      // Quiet shells can stay open without sending a single data frame.
      stableTimer = setTimeout(() => {
        backoffAttemptRef.current = 0;
      }, 5000);
    };
    let id = terminalIdRef.current ?? api.ui.getState().terms[localId]?.terminalId ?? null;
    terminalIdRef.current = id;

    const connect = async () => {
      try {
        const directId = terminalIdRef.current;
        const session = directId
          ? { id: directId }
          : await ensureTerminal(api.ui, client, localId, { cols: term.cols, rows: term.rows });
        if (!session || cancelled) return;
        id = session.id;
        terminalIdRef.current = id;
        if (session.initialSize) lastSizeRef.current = `${session.initialSize.cols}:${session.initialSize.rows}`;
        else lastSizeRef.current = "";
        resizeRef.current();
        let exited = false;
        const streamOpts = {
          onOpen: markOpen,
          ...(lastCursorRef.current !== undefined ? { since: lastCursorRef.current } : {}),
        };
        for await (const m of client.streamTerminal(id, abort.signal, streamOpts)) {
          if (cancelled) return;
          if (m.type === "data") {
            markOpen();
            backoffAttemptRef.current = 0;
            const wait = backlog.enqueue(
              m.data.length,
              (ack) =>
                term.write(m.data, () => {
                  ack();
                  if (cancelled) return;
                  if (m.cursor !== undefined) lastCursorRef.current = m.cursor;
                  if (!hasOutputRef.current) {
                    hasOutputRef.current = true;
                    setHasOutput(true);
                  }
                  if (!hiddenRef.current) updateScrollStateRef.current();
                }),
              hiddenRef.current,
            );
            if (wait) await wait;
            if (cancelled) return;
          } else {
            term.options.disableStdin = true;
            clearTimeout(stableTimer);
            await backlog.drain();
            if (cancelled) return;
            exited = true;
            setStatus({ kind: "exited", code: m.exitCode });
          }
        }
        if (!cancelled && !exited) {
          term.options.disableStdin = true;
          clearTimeout(stableTimer);
          await backlog.drain();
          if (!cancelled) setStatus({ kind: "disconnected", message: api.t("term.disconnected") });
        }
      } catch (err) {
        if (cancelled) return;
        term.options.disableStdin = true;
        clearTimeout(stableTimer);
        await backlog.drain();
        if (cancelled) return;
        if (id && err instanceof HostRequestError && err.status === 404) setStatus({ kind: "gone" });
        else setStatus({ kind: id ? "disconnected" : "error", message: formatUserError(err, tRef.current) });
      } finally {
        clearTimeout(stableTimer);
      }
    };
    void connect();

    return () => {
      cancelled = true;
      clearTimeout(stableTimer);
      backlog.cancel();
      abort.abort();
    };
  }, [api, localId, streamEpoch]);

  // Exponential-backoff auto-reconnect while the terminal tab stays open.
  useEffect(() => {
    if (status.kind !== "disconnected") return;
    const delayMs = Math.min(15_000, 1000 * 2 ** Math.min(backoffAttemptRef.current, 4));
    const timer = setTimeout(() => {
      backoffAttemptRef.current += 1;
      setStreamEpoch((n) => n + 1);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [status]);

  // Immediately reconnect when the workspace Host connection recovers.
  useEffect(() => {
    const prev = prevConnRef.current;
    prevConnRef.current = hostConnection;
    if (prev !== "live" && hostConnection === "live" && status.kind === "disconnected") {
      backoffAttemptRef.current = 0;
      setStreamEpoch((n) => n + 1);
    }
  }, [hostConnection, status.kind]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: rebuild xterm theme from CSS variables whenever resolvedTheme palette changes
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = buildTerminalTheme(appearance, cssVar, "--surface");
    webglRef.current?.clearTextureAtlas();
    term.clearTextureAtlas();
  }, [resolvedTheme, appearance]);

  const canGive = (hasSelection || hasOutput) && !!ws && !ws.archived;

  const termLongPress = useLongPress({
    haptic: () => triggerHaptic(api.platform, api.ui, "medium"),
    onLongPress: (ev) => {
      const anchor = box.current;
      if (!anchor) return;
      const items: MenuItem[] = [
        {
          label: t("term.copy"),
          icon: "copy",
          disabled: !termRef.current?.hasSelection(),
          run: copySelection,
        },
        {
          label: t("term.paste"),
          icon: "clip",
          disabled: status.kind !== "running",
          run: () => void pasteClipboard(),
        },
        {
          label: t("term.search"),
          icon: "search",
          run: openSearch,
        },
        {
          label: t("term.clear"),
          icon: "reset",
          run: () => termRef.current?.clear(),
        },
        ...(canGive
          ? [
              { sep: true as const },
              {
                label: hasSelection ? t("term.giveSelection") : t("term.giveOutput"),
                icon: "agent" as const,
                run: giveToAgent,
              },
            ]
          : []),
        { sep: true },
        {
          label: t("term.restartSession"),
          icon: "play",
          run: restart,
        },
      ];
      api.overlays.menu(anchor, items, { point: { x: ev.x, y: ev.y } });
    },
  });

  return (
    <div
      className="term-shell"
      data-select-mode={touchSelectMode ? "true" : undefined}
      data-has-kb-bar={showAccessoryBar ? "true" : undefined}
    >
      {searchOpen ? (
        <search className="term-find" aria-label={t("term.search")}>
          <Icon name="search" cls="xs" />
          <input
            ref={searchInput}
            type="text"
            value={query}
            placeholder={t("term.searchPlaceholder")}
            aria-label={t("term.searchPlaceholder")}
            onChange={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                closeSearch();
              } else if (e.key === "Enter") {
                e.preventDefault();
                runSearch(e.shiftKey ? "prev" : "next");
              }
            }}
          />
          {query ? (
            <span className={`term-find-count num${matches.count === 0 ? " none" : ""}`} aria-live="polite">
              {matches.count > 0
                ? t("term.searchCount", { current: matches.index + 1, total: matches.count })
                : t("term.searchNoMatch")}
            </span>
          ) : null}
          <button
            type="button"
            className="term-find-opt"
            aria-pressed={caseSensitive}
            data-tip={t("term.searchCase")}
            aria-label={t("term.searchCase")}
            onClick={() => setCaseSensitive((v) => !v)}
          >
            Aa
          </button>
          <button
            type="button"
            className="term-find-opt"
            aria-pressed={regex}
            data-tip={t("term.searchRegex")}
            aria-label={t("term.searchRegex")}
            onClick={() => setRegex((v) => !v)}
          >
            .*
          </button>
          <span className="term-find-sep" aria-hidden="true" />
          <button
            type="button"
            className="ibtn sm"
            data-tip={t("term.searchPrev")}
            aria-label={t("term.searchPrev")}
            disabled={!query}
            onClick={() => runSearch("prev")}
          >
            <Icon name="up" cls="xs" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            data-tip={t("term.searchNext")}
            aria-label={t("term.searchNext")}
            disabled={!query}
            onClick={() => runSearch("next")}
          >
            <Icon name="down" cls="xs" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            data-tip={t("common.close")}
            aria-label={t("common.close")}
            onClick={closeSearch}
          >
            <Icon name="x" cls="xs" />
          </button>
        </search>
      ) : hasSelection ? (
        <div className="term-tools" role="toolbar" aria-label={t("term.actions")}>
          <button
            type="button"
            className="btn xs ghost"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              copySelection();
              termRef.current?.clearSelection();
              if (!isVirtualKbRef.current) termRef.current?.focus();
            }}
          >
            <Icon name="copy" cls="xs" />
            {t("term.copy")}
          </button>
          <button
            type="button"
            className="btn xs ghost"
            disabled={!ws || ws.archived}
            onMouseDown={(e) => e.preventDefault()}
            onClick={giveToAgent}
          >
            <Icon name="agent" cls="xs" />
            {t("wb.giveToAgent")}
          </button>
        </div>
      ) : (
        <div className="term-tools term-split-bar" role="toolbar" aria-label={t("term.actions")}>
          <button
            type="button"
            className="ibtn sm"
            data-tip={t("wb.giveToAgent")}
            aria-label={t("wb.giveToAgent")}
            disabled={!canGive}
            onClick={giveToAgent}
          >
            <Icon name="agent" cls="sm" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            data-tip={t("term.search")}
            data-kbd={isVirtualKb ? undefined : "⌘F"}
            aria-label={t("term.search")}
            onClick={openSearch}
          >
            <Icon name="search" cls="sm" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            data-tip={t("term.actions")}
            aria-label={t("term.actions")}
            aria-haspopup="menu"
            onClick={(e) =>
              api.overlays.menu(
                e.currentTarget,
                terminalMenuItems(api, localId, {
                  includeClipboard: true,
                  surface: "topbar",
                  hideGive: true,
                  hideSearch: true,
                }),
                {
                  align: "end",
                },
              )
            }
          >
            <Icon name="more" cls="sm" />
          </button>
        </div>
      )}

      <div
        className="xterm-host"
        ref={box}
        role="log"
        aria-label={t("term.output")}
        data-pressing={termLongPress.pressing ? "true" : undefined}
        style={touchSelectMode ? { userSelect: "text", WebkitUserSelect: "text" } : undefined}
        onPointerDown={termLongPress.onPointerDown}
        onPointerMove={termLongPress.onPointerMove}
        onPointerUp={termLongPress.onPointerUp}
        onPointerCancel={termLongPress.onPointerCancel}
        onContextMenu={(e) => {
          e.preventDefault();
          api.overlays.menu(
            e.currentTarget,
            terminalMenuItems(api, localId, { includeClipboard: true, surface: "canvas" }),
            {
              point: { x: e.clientX, y: e.clientY },
            },
          );
        }}
      />

      {status.kind === "starting" && !hasOutput ? (
        <div
          className="empty-note conv-loading"
          role="status"
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
            pointerEvents: "none",
          }}
        >
          <span className="spin" />
          <span>{t(terminalIdRef.current ? "term.reconnecting" : "conv.loading")}</span>
        </div>
      ) : null}

      {scrolledUp ? (
        <button
          type="button"
          className="jump term-jump"
          onClick={() => {
            termRef.current?.scrollToBottom();
            setScrolledUp(false);
            if (!isVirtualKbRef.current) termRef.current?.focus();
          }}
        >
          <Icon name="down" cls="xs" />
          {t("term.jumpBottom")}
        </button>
      ) : null}

      {inputError ? (
        <div className="term-in term-recovery" role="status">
          <span className="dim">{t("term.inputUnknown", { message: inputError })}</span>
          <button type="button" className="btn sm" onClick={() => setInputError(null)}>
            {t("common.close")}
          </button>
        </div>
      ) : null}

      {status.kind !== "starting" && status.kind !== "running" ? (
        <div className="term-in term-recovery" role="status">
          <span
            className={`tag${
              status.kind === "exited" ? (status.code ? " err" : "") : status.kind === "disconnected" ? " att" : " err"
            }`}
          >
            {status.kind === "exited"
              ? t("term.exited", { code: status.code ?? "—" })
              : t(
                  status.kind === "disconnected"
                    ? "term.offline"
                    : status.kind === "gone"
                      ? "term.closed"
                      : "term.error",
                )}
          </span>
          <span className="dim">
            {status.kind === "exited"
              ? t("term.exitedNote")
              : status.kind === "gone"
                ? t("term.goneBody")
                : status.message}
          </span>
          <div className="term-recovery-acts">
            {canGive ? (
              <button type="button" className="btn sm ghost" onClick={giveToAgent}>
                <Icon name="agent" cls="sm" />
                {t("wb.giveToAgent")}
              </button>
            ) : null}
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                if (status.kind !== "disconnected") {
                  restart();
                  return;
                }
                backoffAttemptRef.current = 0;
                setStatus({ kind: "starting" });
                setInputError(null);
                setStreamEpoch((n) => n + 1);
              }}
            >
              {t(
                status.kind === "disconnected"
                  ? "term.reconnect"
                  : status.kind === "error"
                    ? "common.retry"
                    : "term.restart",
              )}
            </button>
          </div>
        </div>
      ) : null}
      {showAccessoryBar ? (
        <>
          <CoachHint
            hintId="mobile.termKeys"
            text={t("hint.mobile.termKeys")}
            icon="keyboard"
            dismissLabel={t("hint.dismiss")}
          />
          <TerminalAccessoryBar
            mode="terminal"
            onSend={sendInput}
            onPaste={() => void pasteClipboard()}
            selectionMode={touchSelectMode}
            onToggleSelectionMode={() => setTouchSelectMode((v) => !v)}
            onDismissKeyboard={() => {
              termRef.current?.textarea?.blur();
              (document.activeElement as HTMLElement | null)?.blur?.();
            }}
            onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
          />
        </>
      ) : null}
    </div>
  );
}
