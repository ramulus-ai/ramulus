import type { PluginWebPage } from "@ramulus/core";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { getActivePlatform } from "../platform-io.ts";
import { storeBuild } from "./channel.ts";
import type { PanelLinks } from "./PanelLinks.tsx";
import { type PageLoader, type PageProgram, startPageProgram } from "./page-program.ts";

function theme(element: HTMLElement) {
  const style = getComputedStyle(element);
  const tokens = [
    "--text",
    "--secondary",
    "--link",
    "--border",
    "--inset",
    "--raised",
    "--radius-pill",
    "--radius-nav",
    "--status-running",
    "--status-attention",
    "--status-accepted",
    "--status-error",
  ];
  return {
    ...Object.fromEntries(tokens.map((key) => [key, style.getPropertyValue(key)])),
    "--text-control": style.fontSize,
  };
}

type PageSession = {
  key: string;
  document: string;
};

// Both page layouts use the same inert leaves. Navigation uses document-local
// ordinals so the opaque window never needs plugin keys.
function withoutKey<T extends { key: string }>({ key: _key, ...leaf }: T) {
  return leaf;
}

// A fresh opaque window knows the challenge from its own CSP nonce. The
// initial transfer contains no data. Only the port bound to that exact
// window receives the projection, and never the action target or a token.
export function connectPage(
  frame: HTMLIFrameElement,
  session: AbortSignal,
  challenge: string,
  projection: object,
  hooks: {
    ready(): void;
    propose?: (() => void) | undefined;
    failed(): void;
    program?: PageProgram | undefined;
  },
) {
  const child = frame.contentWindow;
  const { port1: port, port2 } = new MessageChannel();
  let phase: "challenge" | "loading" | "painting" | "ready" | "closed" = "challenge";
  let lastProposal = -Infinity;
  let waiting = false;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let program: ReturnType<typeof startPageProgram> | undefined;
  const close = () => {
    phase = "closed";
    program?.close();
    clearTimeout(heartbeat);
    document.removeEventListener("visibilitychange", probe);
    port.removeEventListener("close", fail);
    clearTimeout(deadline);
    observer.disconnect();
    session.removeEventListener("abort", fail);
    port.onmessage = null;
    port.onmessageerror = null;
    port.close();
  };
  const fail = () => {
    if (phase === "closed") return;
    close();
    hooks.failed();
  };
  const observer = new MutationObserver(() => {
    if (phase === "ready") port.postMessage({ theme: theme(frame) });
  });
  const deadline = setTimeout(fail, hooks.program ? 8000 : 4000);
  // Some browsers signal a renderer exit on the port. Check for silent
  // exits and hung frames only while the page is visible.
  const nextProbe = () => {
    clearTimeout(heartbeat);
    waiting = false;
    if (!document.hidden) heartbeat = setTimeout(probe, 1000);
  };
  function probe() {
    clearTimeout(heartbeat);
    if (phase !== "ready" || document.hidden) return;
    // After a tab switch or system sleep, allow an in-flight reply a fresh
    // window. Keep just one ping outstanding so late replies stay valid.
    if (!waiting) {
      waiting = true;
      port.postMessage("ping");
    }
    const started = Date.now();
    heartbeat = setTimeout(() => {
      if (document.hidden) return;
      if (Date.now() - started > 1250) probe();
      else fail();
    }, 1000);
  }
  port.addEventListener("close", fail);
  session.addEventListener("abort", fail, { once: true });
  port.onmessageerror = fail;
  port.onmessage = ({ data }) => {
    if (phase === "closed") return;
    if (
      session.aborted ||
      child !== frame.contentWindow ||
      !frame.isConnected ||
      typeof data !== "string" ||
      data.length > 64
    )
      return fail();
    if (phase === "challenge" && data === challenge) {
      if (hooks.program) {
        phase = "loading";
        program = startPageProgram(
          hooks.program,
          (next) => {
            if (session.aborted || child !== frame.contentWindow || !frame.isConnected) return fail();
            if (phase === "loading") {
              phase = "painting";
              port.postMessage({ ...projection, program: next, theme: theme(frame) });
            } else if (phase === "ready") port.postMessage({ program: next });
            else fail();
          },
          fail,
        );
      } else {
        phase = "painting";
        port.postMessage({ ...projection, theme: theme(frame) });
      }
    } else if (phase === "painting" && data === "ready") {
      phase = "ready";
      clearTimeout(deadline);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "data-appearance", "style", "class"],
      });
      document.addEventListener("visibilitychange", probe);
      nextProbe();
      hooks.ready();
    } else if (phase === "ready" && data === "pong" && waiting) {
      nextProbe();
    } else if (phase === "ready" && program && data.startsWith("press:")) {
      program.press(data);
    } else if (phase === "ready" && data === "propose" && hooks.propose && performance.now() - lastProposal >= 500) {
      lastProposal = performance.now();
      hooks.propose();
    } else fail();
  };
  try {
    if (!child || session.aborted) {
      port2.close();
      fail();
      return close;
    }
    child.postMessage("ramulus-plugin-page-v1", "*", [port2]);
  } catch {
    fail();
  }
  return close;
}

function PageWindow({
  source,
  program,
  session,
  page,
  propose,
  onFailure,
}: {
  source: PageSession;
  program: PageProgram | undefined;
  session: AbortSignal;
  page: PluginWebPage;
  propose: (() => void) | undefined;
  onFailure: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [ready, setReady] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const close = useRef<() => void>(undefined);
  const open = useRef(propose);
  open.current = propose;
  useLayoutEffect(() => {
    // Frame errors do not bubble. Keep the deadline for browsers that only signal a load.
    const element = frame.current;
    element?.addEventListener("error", onFailure);
    const timer = setTimeout(() => {
      if (!close.current) onFailure();
    }, 5000);
    return () => {
      element?.removeEventListener("error", onFailure);
      clearTimeout(timer);
      close.current?.();
    };
  }, [onFailure]);
  return (
    <>
      {!ready ? <span role="status" className="spin" /> : null}
      <iframe
        title={page.title}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        className="plugin-web-window"
        data-program={program && !page.actionId ? true : undefined}
        data-compact={
          ("sections" in page &&
            page.layout !== "grid" &&
            !page.actionId &&
            page.sections.every((s) => s.children.length <= 3)) ||
          undefined
        }
        hidden={!ready}
        srcDoc={source.document}
        ref={frame}
        onLoad={(event) => {
          if (close.current) {
            close.current();
            onFailure();
            return;
          }
          try {
            close.current = connectPage(
              event.currentTarget,
              session,
              source.key,
              {
                ...(program
                  ? {}
                  : "sections" in page
                    ? {
                        layout: page.layout,
                        sections: page.sections.map(({ title, children }) => ({
                          title,
                          children: children.map(withoutKey),
                        })),
                        sectionLabel: t("genui.label"),
                        filterLabel: t("plugins.filterSections"),
                        emptyLabel: t("plugins.noSections"),
                      }
                    : {
                        columns: page.columns,
                        rows: page.rows,
                        details: page.details?.map((items) => items.map(withoutKey)),
                        detailLabel: t("genui.kit.details"),
                        chartColumn: page.chartColumn,
                        filterLabel: t("plugins.filterRows"),
                        emptyLabel: t("plugins.noRows"),
                      }),
                areaLabels: { staged: t("changes.staged"), unstaged: t("changes.unstaged") },
                locale,
                ...(propose && page.actionId
                  ? { actionLabel: t("plugins.openAction", { action: page.actionId }) }
                  : {}),
              },
              {
                ready: () => setReady(true),
                failed: onFailure,
                program,
                propose: propose ? () => open.current?.() : undefined,
              },
            );
          } catch {
            onFailure();
          }
        }}
      />
    </>
  );
}

export function PluginPage({
  initiallyOpen,
  requestSample,
  sampleBusy,
  session,
  loadProgram,
  page,
  links,
  fallback,
}: {
  session: AbortSignal | undefined;
  initiallyOpen?: boolean;
  requestSample?: (() => void) | undefined;
  sampleBusy?: boolean;
  loadProgram?: PageLoader | undefined;
  page: PluginWebPage;
  links: PanelLinks;
  fallback: ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  const [expanded, expand] = useState(!!initiallyOpen);
  const [failed, fail] = useState(false);
  const onFailure = useCallback(() => fail(true), []);
  const [source, setSource] = useState<PageSession>();
  const platform = getActivePlatform();
  const custom = "program" in page && page.program === "page.tsx";
  const program =
    custom && loadProgram && platform?.createPluginPageWorker
      ? {
          load: loadProgram,
          createWorker: platform.createPluginPageWorker,
          data: { columns: page.columns, rows: page.rows, locale },
        }
      : undefined;
  const active =
    !storeBuild &&
    !!session &&
    !session.aborted &&
    platform?.kind === "web" &&
    (!custom || !!program) &&
    globalThis.isSecureContext &&
    typeof MessageChannel === "function" &&
    typeof crypto.randomUUID === "function";
  const link = page.actionId ? links?.(page.actionId, false) : undefined;
  const show = active && expanded && !failed;
  useEffect(() => {
    if (!show || storeBuild) return;
    let disposed = false;
    import("./plugin-page.html?raw")
      .then(({ default: template }) => {
        if (disposed) return;
        const key = crypto.randomUUID();
        setSource({ key, document: template.replaceAll("__KEY__", key) });
      })
      .catch(() => {
        if (!disposed) fail(true);
      });
    return () => {
      disposed = true;
    };
  }, [show]);
  const interactive = show && !!source;
  return (
    <div className="plugin-stack plugin-web-page">
      <div className="plugin-line">
        <strong className="plugin-grow" dir="auto">
          {page.title}
        </strong>
        {!interactive && link && page.actionId ? (
          <button className="btn sm" type="button" onClick={() => link.show()}>
            {t("plugins.openAction", { action: page.actionId })}
          </button>
        ) : null}
        {active ? (
          <button
            type="button"
            className="btn sm"
            aria-expanded={show}
            disabled={sampleBusy}
            onClick={() => {
              if (requestSample) return requestSample();
              fail(false);
              setSource(undefined);
              expand(!show);
            }}
          >
            {t(!show ? "plugins.explore" : "sections" in page ? "plugins.showInline" : "plugins.showTable")}
          </button>
        ) : null}
      </div>
      {failed ? (
        <span role="status" className="plugin-caption">
          {t("sections" in page ? "plugins.sectionsFallback" : "plugins.pageFallback")}
        </span>
      ) : null}
      {show && session && source ? (
        <PageWindow
          key={source.key + locale + String(!!link)}
          source={source}
          program={program}
          page={page}
          session={session}
          propose={link?.show}
          onFailure={onFailure}
        />
      ) : (
        fallback
      )}
    </div>
  );
}
