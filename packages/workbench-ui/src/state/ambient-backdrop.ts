// Device-local Ambient Backdrop presets & custom wallpaper storage (IndexedDB + memory fallback)
// for platforms without native OS window vibrancy (Web/H5, Capacitor Mobile, Windows/Linux).
import { useEffect, useState } from "react";

export const AMBIENT_BACKDROP_PRESETS = ["palette", "aurora", "dusk", "botanical", "linen", "custom", "none"] as const;

export type AmbientBackdropPreset = (typeof AMBIENT_BACKDROP_PRESETS)[number];

export const DEFAULT_AMBIENT_BACKDROP: AmbientBackdropPreset = "palette";

export interface AmbientBackdropMeta {
  id: AmbientBackdropPreset;
  labelKey:
    | "appearance.backdrop.palette"
    | "appearance.backdrop.aurora"
    | "appearance.backdrop.dusk"
    | "appearance.backdrop.botanical"
    | "appearance.backdrop.linen"
    | "appearance.backdrop.custom"
    | "appearance.backdrop.none";
}

export const AMBIENT_BACKDROP_META: readonly AmbientBackdropMeta[] = [
  { id: "palette", labelKey: "appearance.backdrop.palette" },
  { id: "aurora", labelKey: "appearance.backdrop.aurora" },
  { id: "dusk", labelKey: "appearance.backdrop.dusk" },
  { id: "botanical", labelKey: "appearance.backdrop.botanical" },
  { id: "linen", labelKey: "appearance.backdrop.linen" },
  { id: "custom", labelKey: "appearance.backdrop.custom" },
  { id: "none", labelKey: "appearance.backdrop.none" },
] as const;

export const MAX_WORKBENCH_BACKDROP_BYTES = 12 * 1024 * 1024;

export function isAmbientBackdropPreset(value: unknown): value is AmbientBackdropPreset {
  return typeof value === "string" && (AMBIENT_BACKDROP_PRESETS as readonly string[]).includes(value);
}

const DB_NAME = "ramulus-workbench-backdrop-v1";
const STORE_NAME = "wallpaper";
const RECORD_KEY = "main";

let memWallpaper: Blob | null = null;
let wallpaperDbPromise: Promise<IDBDatabase | null> | null = null;
const listeners = new Set<() => void>();

function notifyBackdropChange(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function subscribeWorkbenchBackdrop(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function openBackdropDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (wallpaperDbPromise) return wallpaperDbPromise;
  let failedSync = false;
  const promise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          if (wallpaperDbPromise === promise) wallpaperDbPromise = null;
        };
        db.onclose = () => {
          if (wallpaperDbPromise === promise) wallpaperDbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        if (wallpaperDbPromise === promise) wallpaperDbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        if (wallpaperDbPromise === promise) wallpaperDbPromise = null;
        resolve(null);
      };
    } catch {
      failedSync = true;
      resolve(null);
    }
  });
  if (!failedSync) wallpaperDbPromise = promise;
  return promise;
}

export async function saveWorkbenchCustomBackdrop(blob: Blob): Promise<void> {
  if (blob.size > MAX_WORKBENCH_BACKDROP_BYTES) {
    throw new Error("Backdrop image exceeds 12 MiB limit");
  }
  memWallpaper = blob;
  const db = await openBackdropDb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(blob, RECORD_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  notifyBackdropChange();
}

export async function loadWorkbenchCustomBackdrop(): Promise<Blob | null> {
  if (memWallpaper) return memWallpaper;
  const db = await openBackdropDb();
  if (!db) return null;
  const loaded = await new Promise<Blob | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(RECORD_KEY);
      req.onsuccess = () => resolve(req.result instanceof Blob ? req.result : null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  if (loaded) memWallpaper = loaded;
  return loaded;
}

export async function clearWorkbenchCustomBackdrop(): Promise<void> {
  memWallpaper = null;
  const db = await openBackdropDb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).delete(RECORD_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  notifyBackdropChange();
}

/** React hook loading the local IndexedDB custom wallpaper into a managed Object URL when enabled. */
export function useWorkbenchCustomBackdropUrl(enabled: boolean): string | null {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) {
      setUrl(null);
      return;
    }
    let alive = true;
    let activeUrl: string | null = null;
    const revoke = () => {
      if (activeUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(activeUrl);
      }
      activeUrl = null;
    };
    const refresh = () => {
      void loadWorkbenchCustomBackdrop().then((blob) => {
        if (!alive) return;
        revoke();
        if (!blob || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
          setUrl(null);
          return;
        }
        activeUrl = URL.createObjectURL(blob);
        setUrl(activeUrl);
      });
    };
    refresh();
    const unsub = subscribeWorkbenchBackdrop(refresh);
    return () => {
      alive = false;
      unsub();
      revoke();
    };
  }, [enabled]);

  return url;
}

/** Resets in-memory cache for isolated unit tests. */
export function resetWorkbenchBackdropMemoryForTest(): void {
  memWallpaper = null;
}
