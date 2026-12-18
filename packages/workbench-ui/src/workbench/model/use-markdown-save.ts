import type { HostStore } from "@ramulus/client";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { type FileSession, getFileSession, restoreMarkdownDraft } from "./file-sessions.ts";

const pref = "ramulus.markdown.saveDelay";
export const delays = [0, 500, 1000, 3000];
function readDelay() {
  try {
    const ms = Number(localStorage.getItem(pref) ?? 1000);
    return delays.includes(ms) ? ms : 1000;
  } catch {
    return 1000;
  }
}
const listeners = new Set<() => void>();
let currentDelay = readDelay();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function changeDelay(ms: number) {
  currentDelay = ms;
  try {
    localStorage.setItem(pref, String(ms));
  } catch {
    /* Keep the in-memory preference. */
  }
  for (const listener of listeners) listener();
}

// A tab-scoped recovery copy cannot be shared with another open editor or another grant.
export function useMarkdownSave(
  host: HostStore,
  ws: string,
  path: string,
  session: FileSession | undefined,
  enabled: boolean,
  online: boolean,
  save: () => void,
) {
  const delay = useSyncExternalStore(
    subscribe,
    () => currentDelay,
    () => 1000,
  );
  const [composing, setComposing] = useState(false);
  const scope = enabled ? host.scopeForResource?.(ws) : null;
  const key = scope ? JSON.stringify(["md-draft", scope.hostId, scope.dataEpoch, scope.grantId, ws, path]) : null;
  const loaded = useRef<string | null>(null);
  const latest = useRef(save);
  latest.current = save;
  useEffect(() => {
    if (!key || !session) {
      loaded.current = null;
      return;
    }
    if (getFileSession(ws, path) !== session) return;
    try {
      if (loaded.current !== key) {
        loaded.current = key;
        const raw = sessionStorage.getItem(key);
        if (raw && !session.dirty) {
          const saved = JSON.parse(raw);
          if (typeof saved?.text === "string" && typeof saved.version === "string" && saved.text !== session.diskText) {
            restoreMarkdownDraft(ws, path, saved.text, saved.version);
            return;
          }
        }
      }
      if (!session.dirty) {
        sessionStorage.removeItem(key);
        return;
      }
      const store = () =>
        sessionStorage.setItem(key, JSON.stringify({ text: session.draftText, version: session.diskVersion }));
      store();
    } catch {
      /* Storage restrictions must not disable editing or Host saves. */
    }
  }, [key, ws, path, session]);
  useEffect(() => {
    if (
      !enabled ||
      !online ||
      !delay ||
      composing ||
      !session?.dirty ||
      session.saving ||
      session.saveError ||
      session.conflict ||
      session.holdSave
    )
      return;
    const timer = setTimeout(() => {
      if (getFileSession(ws, path) === session) latest.current();
    }, delay);
    return () => clearTimeout(timer);
  }, [ws, path, session, delay, enabled, online, composing]);
  return { delay, changeDelay, setComposing };
}
