import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../icons.tsx";

export type ReloadPhase = "idle" | "spinning" | "done";

const DEFAULT_MIN_SPIN_MS = 420;
const DEFAULT_DONE_MS = 1400;

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Coordinates tactile manual-reload feedback (`idle` → `spinning` → `done` → `idle`).
 * Guarantees a minimum visible spin even on sub-millisecond local reads (skipped under
 * `prefers-reduced-motion`), never flashes `done` on errors/cancellations, and cleans up timers.
 */
export function useReloadFeedback(
  resetKey?: string,
  opts?: { minSpinMs?: number; doneMs?: number; onDone?: () => void },
) {
  const minSpinMs = opts?.minSpinMs ?? DEFAULT_MIN_SPIN_MS;
  const doneMs = opts?.doneMs ?? DEFAULT_DONE_MS;
  const [phase, setPhase] = useState<ReloadPhase>("idle");
  const runIdRef = useRef(0);
  const startedAtRef = useRef(0);
  const mountedRef = useRef(true);
  const cancelSpin = useRef<(() => void) | null>(null);
  const doneTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onDoneRef = useRef(opts?.onDone);
  onDoneRef.current = opts?.onDone;

  const clearTimers = useCallback(() => {
    cancelSpin.current?.();
    cancelSpin.current = null;
    if (doneTimerRef.current !== null) {
      clearTimeout(doneTimerRef.current);
      doneTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runIdRef.current++;
      clearTimers();
    };
  }, [clearTimers]);

  const prevResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    runIdRef.current++;
    clearTimers();
    setPhase("idle");
  }, [resetKey, clearTimers]);

  const settle = useCallback(
    (id: number, ok: boolean, onSettled?: (done: boolean) => void) => {
      if (!mountedRef.current || runIdRef.current !== id) {
        onSettled?.(false);
        return;
      }
      if (!ok) {
        clearTimers();
        setPhase("idle");
        onSettled?.(false);
        return;
      }
      const enterDone = () => {
        if (!mountedRef.current || runIdRef.current !== id) {
          onSettled?.(false);
          return;
        }
        setPhase("done");
        onDoneRef.current?.();
        doneTimerRef.current = setTimeout(() => {
          doneTimerRef.current = null;
          if (mountedRef.current && runIdRef.current === id) setPhase("idle");
        }, doneMs);
        onSettled?.(true);
      };
      const targetSpinMs = prefersReducedMotion() ? 0 : minSpinMs;
      const wait = Math.max(0, targetSpinMs - (Date.now() - startedAtRef.current));
      if (wait > 0) {
        const timer = setTimeout(() => {
          cancelSpin.current = null;
          enterDone();
        }, wait);
        // The read has already completed. Resolve callers even if another tab or
        // refresh interrupts the visual feedback before the checkmark appears.
        cancelSpin.current = () => {
          clearTimeout(timer);
          onSettled?.(false);
        };
      } else {
        enterDone();
      }
    },
    [clearTimers, doneMs, minSpinMs],
  );

  const begin = useCallback((): number => {
    clearTimers();
    const id = ++runIdRef.current;
    startedAtRef.current = Date.now();
    setPhase("spinning");
    return id;
  }, [clearTimers]);

  const finish = useCallback(
    (ok: boolean, id = runIdRef.current) => {
      settle(id, ok);
    },
    [settle],
  );

  const run = useCallback(
    async (task: () => Promise<boolean> | boolean): Promise<boolean> => {
      const id = begin();
      let ok = false;
      try {
        ok = Boolean(await task());
      } catch {
        ok = false;
      }
      if (!mountedRef.current || runIdRef.current !== id) return false;
      return new Promise<boolean>((resolve) => {
        settle(id, ok, resolve);
      });
    },
    [begin, settle],
  );

  return { phase, begin, finish, run };
}

/** Icon button for reload/refresh actions with smooth spin + spring checkmark confirmation. */
export function ReloadButton({
  phase,
  busy = false,
  disabled = false,
  label,
  busyLabel,
  doneLabel,
  cls = "",
  iconCls = "sm",
  onClick,
}: {
  phase: ReloadPhase;
  busy?: boolean;
  disabled?: boolean;
  label: string;
  busyLabel?: string;
  doneLabel?: string;
  cls?: string;
  iconCls?: string;
  onClick: () => void;
}) {
  const effectiveState: ReloadPhase = phase === "spinning" || (busy && phase !== "done") ? "spinning" : phase;
  const tip =
    effectiveState === "done" ? (doneLabel ?? label) : effectiveState === "spinning" ? (busyLabel ?? label) : label;
  return (
    <button
      type="button"
      className={`ibtn reload-btn${cls ? ` ${cls}` : ""}${effectiveState === "spinning" ? " is-spinning" : ""}`}
      data-state={effectiveState}
      data-reloaded={effectiveState === "done" ? "true" : undefined}
      disabled={disabled}
      aria-busy={effectiveState === "spinning" || undefined}
      data-tip={tip}
      aria-label={tip}
      onClick={onClick}
    >
      <span className="reload-ic is-reload" aria-hidden="true">
        <Icon name="reload" cls={iconCls} />
      </span>
      <span className="reload-ic is-check" aria-hidden="true">
        <Icon name="check" cls={iconCls} />
      </span>
    </button>
  );
}
