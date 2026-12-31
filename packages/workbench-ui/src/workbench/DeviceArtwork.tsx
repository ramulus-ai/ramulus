import type { HostClient } from "@ramulus/client";
import type { NativeRead } from "@ramulus/core";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

export type ArtworkReader = NonNullable<HostClient["nativeDevices"]>["artwork"];
type Target = Extract<NativeRead, { kind: "appIcon" | "snapshotImage" }>;

// Discovery is one inexpensive list read. Only visible rows ask for artwork,
// and a large list must not start an unbounded number of ADB processes.
const waiting = new Set<() => void>();
let reading = 0;
function pump() {
  while (reading < 2 && waiting.size) {
    const next = waiting.values().next().value;
    if (!next) return;
    waiting.delete(next);
    next();
  }
}

export function DeviceArtwork({
  read,
  target,
  visible,
  children,
}: {
  read: ArtworkReader;
  target: Target;
  visible: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [url, setUrl] = useState<string>();
  const load = useEffectEvent((signal: AbortSignal) => read?.(target, signal));
  // The parent keys each row by app version or snapshot creation time.
  useEffect(() => {
    const row = ref.current;
    if (!visible || !read || !row) return;
    const controller = new AbortController();
    let src: string | undefined;
    let started = false;
    const start = () => {
      if (controller.signal.aborted || started) return;
      started = true;
      reading++;
      void (async () => {
        try {
          const blob = await load(controller.signal);
          if (!controller.signal.aborted && blob) {
            src = URL.createObjectURL(blob);
            setUrl(src);
          }
        } catch {
          // Optional artwork never blocks launch or restore.
        } finally {
          reading--;
          pump();
        }
      })();
    };
    const observer = new IntersectionObserver(([entry]) => {
      if (controller.signal.aborted || started) return;
      if (entry?.isIntersecting) {
        waiting.add(start);
        pump();
      } else waiting.delete(start);
    });
    observer.observe(row);
    return () => {
      observer.disconnect();
      waiting.delete(start);
      controller.abort();
      if (src) URL.revokeObjectURL(src);
      setUrl(undefined);
    };
  }, [visible, read]);
  return (
    <span ref={ref} className="device-artwork" data-kind={target.kind} aria-hidden="true">
      {url ? <img src={url} alt="" onError={() => setUrl(undefined)} /> : children}
    </span>
  );
}
