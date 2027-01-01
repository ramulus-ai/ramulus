import { type HostClient, HostRequestError } from "@ramulus/client";
import { MagpieWebRequest } from "@ramulus/core";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { type ResolvedTheme, useResolvedTheme } from "../../model/use-resolved-theme.ts";
import { useSandboxedFrameSrc } from "../../workbench/rich/use-sandbox-frame.ts";
import runtime from "./frame-runtime.js?raw";

type Bridge = NonNullable<HostClient["magpie"]>;
const policy =
  "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data: blob:; base-uri 'none'; form-action 'none'";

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

export function MagpieFrame({ bridge, fallback }: { bridge: Bridge; fallback: ReactNode }) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  return (
    <div className="magpie-embed">
      <Frame
        key={attempt}
        bridge={bridge}
        fallback={fallback}
        retry={() => setAttempt(attempt + 1)}
        title={t("rail.magpie")}
      />
    </div>
  );
}

function Frame({
  bridge,
  fallback,
  retry,
  title,
}: {
  bridge: Bridge;
  fallback: ReactNode;
  retry: () => void;
  title: string;
}) {
  const t = useT();
  const theme = useResolvedTheme();
  const ref = useRef<HTMLIFrameElement>(null);
  const portRef = useRef<MessagePort | undefined>(undefined);
  const themeRef = useRef(theme);
  const [channel] = useState(() => crypto.getRandomValues(new Uint32Array(4)).join("-"));
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [html] = useState(
    () =>
      `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><script data-channel="${channel}">${runtime.replaceAll("</script>", "<\\/script>")}</script>`,
  );
  const { src, srcDoc, pending } = useSandboxedFrameSrc(html);
  const failed = phase === "error";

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
        if (data.error && !loaded) return fail();
        if (data.loaded) {
          clearTimeout(timeout);
          loaded = true;
          setPhase("ready");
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
          if (!signal.aborted) sessionPort.postMessage({ id, result });
        } catch (error) {
          if (signal.aborted || task.signal.aborted) return;
          if (error instanceof HostRequestError && [401, 403, 409, 410, 502, 503].includes(error.status)) return fail();
          sessionPort.postMessage({ id });
        } finally {
          requests.delete(id);
        }
      };
      sessionPort.postMessage({ bundle, boot, theme: frameTheme(themeRef.current) });
    };
    window.addEventListener("message", connect);
    return () => {
      window.removeEventListener("message", connect);
      clearTimeout(timeout);
      portRef.current = undefined;
      port?.close();
      controller.abort();
    };
  }, [bridge, channel, failed, pending]);

  useLayoutEffect(() => {
    themeRef.current = theme;
    portRef.current?.postMessage({ theme: frameTheme(theme) });
  }, [theme]);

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
