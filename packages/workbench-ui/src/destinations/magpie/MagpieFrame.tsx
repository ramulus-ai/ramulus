import { type HostClient, HostRequestError, type HostSourceSummary } from "@ramulus/client";
import { type MagpieObservation, MagpieWebRequest } from "@ramulus/core";
import { type ReactNode, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { type ResolvedTheme, useResolvedTheme } from "../../model/use-resolved-theme.ts";
import { useShell } from "../../shell/context.ts";
import { globalShortcutBindings, isMacPlatform, SHORTCUT_BY_ID, type ShortcutPrefs } from "../../state/shortcuts.ts";
import { useUi } from "../../state/ui-store.ts";
import { toggleAppearance } from "../../theme-transition.ts";
import { useSandboxedFrameSrc } from "../../workbench/rich/use-sandbox-frame.ts";
import runtime from "./frame-runtime.js?raw";
import { useMagpieLogin } from "./MagpieBackground.tsx";
import { bindMagpieSync } from "./MagpieSync.tsx";

type Bridge = NonNullable<HostClient["magpie"]>;
const policy =
  "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data: blob:; base-uri 'none'; form-action 'none'";

// Resolve conflicts before filtering. Magpie keeps its own search and all other input.
function frameShortcuts(prefs: ShortcutPrefs) {
  const mac = isMacPlatform();
  const actions = globalShortcutBindings(prefs, mac);
  for (const [key, action] of actions) {
    if (
      !SHORTCUT_BY_ID[action].dest &&
      action !== "open-settings" &&
      action !== "shortcuts-cheatsheet" &&
      action !== "toggle-appearance"
    ) {
      actions.delete(key);
    }
  }
  return { actions, config: { mac, chords: [...actions.keys()] } };
}

// Only send resolved colors. The opaque document cannot inherit the Workbench
// cascade, and Magpie owns its status, chart and accessibility colors.
function frameTheme({ appearance }: ResolvedTheme) {
  const style = getComputedStyle(document.documentElement);
  const color = (name: string) => style.getPropertyValue(name).trim();
  return {
    appearance,
    colors: {
      "--bg": color("--sidebar"),
      "--card": color("--raised"),
      "--card-2": color("--surface"),
      "--pill": color("--sidebar"),
      "--pill-hover": color("--inset"),
      "--fg": color("--text"),
      "--fg-2": color("--secondary"),
      "--muted": color("--text-dim"),
      "--faint": color("--text-dim"),
      "--ctl-fg": color("--secondary"),
      "--line": color("--border"),
      "--line-2": color("--inset"),
      "--accent": color("--button"),
      "--accent-fg": color("--button-text"),
      "--accent-soft": color("--selection"),
      "--sel": color("--selection"),
    },
  };
}

interface FrameProps {
  bridge: Bridge;
  fallback: ReactNode;
  scope: string;
  target: HostSourceSummary | undefined;
  data: MagpieObservation;
  refresh: () => Promise<boolean>;
}

export function MagpieFrame(props: FrameProps) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  return (
    <div className="magpie-embed">
      <Frame key={attempt} {...props} retry={() => setAttempt(attempt + 1)} title={t("rail.magpie")} />
    </div>
  );
}

function Frame({
  bridge,
  fallback,
  scope,
  target,
  data: observation,
  refresh,
  retry,
  title,
}: FrameProps & {
  retry: () => void;
  title: string;
}) {
  const t = useT();
  const theme = useResolvedTheme();
  const ref = useRef<HTMLIFrameElement>(null);
  const portRef = useRef<MessagePort | undefined>(undefined);
  const focusPending = useRef(false);
  const themeRef = useRef(theme);
  const [channel] = useState(() => crypto.getRandomValues(new Uint32Array(4)).join("-"));
  const [phase, setPhase] = useState<"loading" | "error" | { id: string; signal: AbortSignal }>("loading");
  const api = useShell();
  const prefs = useUi((s) => s.prefs.shortcuts);
  const shortcuts = useMemo(() => frameShortcuts(prefs), [prefs]);
  const currentShortcuts = useEffectEvent(() => shortcuts.config);
  const handleShortcut = useEffectEvent((chord: string) => {
    const state = api.ui.getState();
    if (
      state.dest !== "magpie" ||
      state.settings !== null ||
      state.palette ||
      state.cheatsheet ||
      state.onboarding ||
      api.overlays.hasOverlay()
    )
      return;
    const action = shortcuts.actions.get(chord);
    if (!action) return;
    const dest = SHORTCUT_BY_ID[action].dest;
    if (dest) api.go(dest);
    else if (action === "open-settings") api.openSettings("general");
    else if (action === "shortcuts-cheatsheet") api.openCheatsheet();
    else if (action === "toggle-appearance") toggleAppearance(api.ui, api.platform.window?.setAppearance);
  });
  const [html] = useState(
    () =>
      `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><script data-channel="${channel}">${runtime.replaceAll("</script>", "<\\/script>")}</script>`,
  );
  const { src, srcDoc, pending } = useSandboxedFrameSrc(html);
  const failed = phase === "error";
  const off = observation.sync.state === "off";
  const { enableLogin, saved } = useMagpieLogin({
    data: observation,
    scope,
    target,
    bridge,
    session: typeof phase === "object" ? phase : null,
    refresh,
  });
  const onReady = useEffectEvent(() => {
    if (observation.state === "stopped" && observation.background) void refresh();
  });
  const bindSync = useEffectEvent(
    (port: MessagePort, key: string, client: Bridge, setup: boolean, login: typeof enableLogin) =>
      bindMagpieSync(api, key, target, client, setup, login, (text) => {
        if (port !== portRef.current) return;
        // Let Magpie open the editor before focus triggers its background refresh.
        focusPending.current = !!text;
        port.postMessage({ openSync: true, setup: text });
      }),
  );
  const markSaved = useEffectEvent(saved);
  const syncUnavailable = useEffectEvent((reason: unknown) =>
    api.overlays.toast(t(reason === "draft" ? "magpie.syncDraft" : "magpie.syncUnavailable"), { kind: "err" }),
  );
  useLayoutEffect(() => {
    if (typeof phase === "object" && portRef.current) return bindSync(portRef.current, scope, bridge, off, enableLogin);
  }, [phase, scope, bridge, off, enableLogin]);

  useLayoutEffect(() => {
    if (failed || pending) return;
    const controller = new AbortController();
    const { signal } = controller;
    const requests = new Map<number, AbortController>();
    let port: MessagePort | undefined;
    let loaded = false;
    const fail = () => {
      if (!signal.aborted) setPhase("error");
    };
    const timeout = setTimeout(fail, 50_000);
    const connect = async (event: MessageEvent) => {
      if (port || event.source !== ref.current?.contentWindow || event.origin !== "null" || event.data !== channel)
        return;
      const sessionPort = event.ports[0];
      if (!sessionPort || !bridge.web || !bridge.request) return fail();
      port = sessionPort;
      const send = bridge.request;
      const session = await bridge.web(signal).catch(() => null);
      if (signal.aborted) return;
      if (!session) return fail();
      const { id: sessionId, bundle, boot } = session;
      portRef.current = sessionPort;
      sessionPort.onmessage = async ({ data }) => {
        if (signal.aborted || !data) return;
        if (loaded && data.focusSync && focusPending.current) {
          focusPending.current = false;
          if (!api.overlays.hasOverlay()) ref.current?.focus({ preventScroll: true });
          return;
        }
        if (loaded && data.syncUnavailable) {
          focusPending.current = false;
          return syncUnavailable(data.syncUnavailable);
        }
        if (typeof data.shortcut === "string") {
          if (!loaded || document.activeElement !== ref.current) return;
          handleShortcut(data.shortcut);
          return;
        }
        if (data.error && !loaded) return fail();
        if (data.loaded) {
          if (loaded) return;
          clearTimeout(timeout);
          loaded = true;
          setPhase({ id: sessionId, signal });
          onReady();
          return;
        }
        if (data.cancel) return requests.get(data.cancel)?.abort();
        const { id, request } = data;
        if (!Number.isSafeInteger(id) || requests.has(id)) return;
        const parsed = MagpieWebRequest.safeParse({ ...request, id: sessionId });
        if (!parsed.success || requests.size >= 96) return sessionPort.postMessage({ id });
        const task = new AbortController();
        requests.set(id, task);
        try {
          const result = await send(parsed.data, AbortSignal.any([signal, task.signal]));
          if (!signal.aborted) {
            sessionPort.postMessage({ id, result });
            if (
              parsed.data.method === "POST" &&
              /^api\/davsync\/(save|auto|off|now|undo|dismiss|restore|upload|follow-server)$/.test(parsed.data.path)
            ) {
              if (
                result.status === 200 &&
                (parsed.data.path === "api/davsync/save" || parsed.data.path === "api/davsync/auto")
              )
                markSaved();
              void refresh();
            }
          }
        } catch (error) {
          if (signal.aborted || task.signal.aborted) return;
          if (error instanceof HostRequestError && [401, 403, 409, 410, 502, 503].includes(error.status)) return fail();
          sessionPort.postMessage({ id });
        } finally {
          requests.delete(id);
        }
      };
      sessionPort.postMessage({
        bundle,
        boot,
        theme: frameTheme(themeRef.current),
        shortcuts: currentShortcuts(),
      });
    };
    window.addEventListener("message", connect);
    return () => {
      window.removeEventListener("message", connect);
      clearTimeout(timeout);
      focusPending.current = false;
      portRef.current = undefined;
      port?.close();
      controller.abort();
    };
  }, [bridge, channel, failed, pending, refresh, api.overlays]);

  useLayoutEffect(() => {
    themeRef.current = theme;
    portRef.current?.postMessage({ theme: frameTheme(theme) });
  }, [theme]);

  useLayoutEffect(() => {
    portRef.current?.postMessage({ shortcuts: shortcuts.config });
  }, [shortcuts]);

  return (
    <>
      {phase === "loading" && (
        <div className="magpie-wait" role="status">
          <Icon name="magpie" cls="magpie-mark" />
          <span className="spin" />
          {t("magpie.webLoading")}
        </div>
      )}
      {failed ? (
        <div className="magpie-wait" role="alert">
          <Icon name="magpie" cls="magpie-mark" />
          <p>{t("magpie.webFailed")}</p>
          <div className="magpie-actions">
            <button type="button" className="btn primary" onClick={retry}>
              {t("common.retry")}
            </button>
            {fallback}
          </div>
        </div>
      ) : (
        !pending && (
          <iframe
            ref={ref}
            className="magpie-frame"
            title={title}
            src={src}
            srcDoc={srcDoc}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            aria-busy={phase === "loading"}
          />
        )
      )}
    </>
  );
}
