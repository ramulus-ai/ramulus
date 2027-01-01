import { HostRequestError } from "@ramulus/client";
import { useLayoutEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";

const parallelism = 3;
export type InstallOutcome = "ready" | "failed" | "stop";

// A definitive item rejection allows the other selections to proceed. Pause
// on lost responses, denied access or an unavailable Host.
export function isItemRejection(error: unknown) {
  return error instanceof HostRequestError && [400, 404, 409, 422].includes(error.status);
}

interface BatchState {
  active: Set<string>;
  current: number;
  done: number;
  total: number;
}

// A slot belongs to the whole install, including verification. On uncertain
// admission, drain in-flight calls without submitting the rest of the queue.
export function useInstallBatch(
  scope: object | null,
  summary: "batch.summary" | "batch.registered" | "batch.installed" = "batch.summary",
) {
  const t = useT();
  const live = useRef<{ scope: object; running: boolean } | null>(null);
  const [state, setState] = useState<BatchState>();
  useLayoutEffect(() => {
    live.current = scope && { scope, running: false };
    setState(undefined);
    return () => {
      live.current = null;
    };
  }, [scope]);

  async function run<T extends { id: string }>(
    targets: readonly T[],
    install: (item: T, current: () => boolean, canStart: () => boolean) => Promise<InstallOutcome>,
  ) {
    const session = live.current;
    if (!session || session.scope !== scope || session.running || !targets.length) return;
    session.running = true;
    const current = () => live.current === session;
    const items = targets.values();
    const active = new Set<string>();
    const total = targets.length;
    let stopped = false;
    let processed = 0;
    let done = 0;
    const publish = () => {
      if (current()) setState({ active: new Set(active), current: processed, done, total });
    };
    const canStart = () => current() && !stopped;
    const worker = async () => {
      while (canStart()) {
        const next = items.next();
        if (next.done) return;
        const item = next.value;
        active.add(item.id);
        publish();
        // The caller handles known per-item errors. Unexpected exceptions leave
        // admission uncertain and must not free the whole batch prematurely.
        let result: InstallOutcome;
        try {
          result = await install(item, current, canStart);
        } catch {
          result = "stop";
        }
        if (result === "stop") stopped = true;
        if (result === "ready") done++;
        processed++;
        active.delete(item.id);
        publish();
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(parallelism, total) }, worker));
      if (current()) return { done, total };
    } finally {
      session.running = false;
    }
  }

  const busy = !!state?.active.size;
  const progress =
    state &&
    (busy
      ? t("batch.progress", { current: state.current, total: state.total, active: state.active.size })
      : t(summary, { done: state.done, total: state.total }));
  return { run, busy, active: state?.active, progress: state && state.total > 1 ? progress : undefined };
}
