import { useEffect, useEffectEvent, useState } from "react";
import { useHostStore } from "../host.tsx";
import { useT } from "../i18n.tsx";
import type { PluginTarget } from "./connection.ts";

/** Reuse the Workbench's scoped file feed. Signals only invalidate a result.
 * The next invocation rechecks the installation and reads a fresh snapshot.
 * Neither the event nor its paths are passed to plugin code. */
export function WorkspaceWatch({
  target,
  ready,
  failed,
  refresh,
}: {
  target: PluginTarget;
  ready: boolean;
  failed: boolean;
  refresh: () => void;
}) {
  const host = useHostStore();
  const t = useT();
  const [session, setSession] = useState<AbortSignal>();
  const [pending, setPending] = useState(false);
  const { address, online, operator } = target;
  const supported = online && operator && !!host.watchWorkspaceChanges && !!host.subscribeWorkspaceFilesInvalidated;
  const active = supported && !failed && session === target.session && !session.aborted;
  const run = useEffectEvent(refresh);

  useEffect(() => {
    if (!active || !session) {
      setSession(undefined);
      setPending(false);
      return;
    }
    const stop = () => setSession(undefined);
    const hide = () => {
      if (document.hidden) stop();
    };
    session.addEventListener("abort", stop, { once: true });
    document.addEventListener("visibilitychange", hide);
    const release = host.watchWorkspaceChanges?.(address);
    const unsubscribe = host.subscribeWorkspaceFilesInvalidated?.((workspace) => {
      if (workspace === address) setPending(true);
    });
    // Refresh once after subscribing to cover edits since the first run.
    setPending(true);
    return () => {
      session.removeEventListener("abort", stop);
      document.removeEventListener("visibilitychange", hide);
      unsubscribe?.();
      release?.();
    };
  }, [active, address, host, session]);

  useEffect(() => {
    if (!active || !ready || !pending) return;
    const timer = setTimeout(() => {
      if (session?.aborted || document.hidden) return;
      setPending(false);
      run();
    }, 750);
    return () => clearTimeout(timer);
  }, [active, ready, pending, session]);

  if (!supported) return null;
  return (
    <label className="plugin-line">
      <button
        type="button"
        className="switch"
        role="switch"
        aria-label={t("plugins.watchFiles")}
        aria-checked={active}
        disabled={!active && (!ready || failed)}
        onClick={() => setSession(active ? undefined : target.session)}
      />
      <span className="plugin-grow">{t("plugins.watchFiles")}</span>
    </label>
  );
}
