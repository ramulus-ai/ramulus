// Per-Pet chat ambient backdrop presets + device-local custom wallpaper storage (IndexedDB + memory fallback).
import type { PetBackdropPreset } from "@ramulus/core";
import { useCallback, useEffect, useState } from "react";

export interface PetBackdropPresetMeta {
  id: PetBackdropPreset;
  labelKey: string;
}

export const PET_BACKDROP_PRESETS: readonly PetBackdropPresetMeta[] = [
  { id: "none", labelKey: "pet.backdrop.none" },
  { id: "paper_dots", labelKey: "pet.backdrop.paperDots" },
  { id: "warm_linen", labelKey: "pet.backdrop.warmLinen" },
  { id: "mist_aurora", labelKey: "pet.backdrop.mistAurora" },
  { id: "dusk_silk", labelKey: "pet.backdrop.duskSilk" },
  { id: "botanical_wash", labelKey: "pet.backdrop.botanicalWash" },
  { id: "custom", labelKey: "pet.backdrop.custom" },
] as const;

export interface PetBackdropStylePrefs {
  /** Image opacity (0.12–0.65) so prose always remains crisp and legible. */
  opacity: number;
  /** Backdrop blur in pixels (0–18). */
  blur: number;
}

const DEFAULT_STYLE_PREFS: PetBackdropStylePrefs = { opacity: 0.34, blur: 4 };
const DB_NAME = "ramulus-pet-wallpaper-v1";
const STORE_NAME = "wallpapers";
const STYLE_PREFIX = "ramulus.pet.backdrop.style.v1:";
const SCROLL_PREFIX = "ramulus.pet.scroll.v1:";

const MAX_MEM_WALLPAPERS = 8;
const memWallpapers = new Map<string, Blob>();
const listeners = new Map<string, Set<() => void>>();
let wallpaperDbPromise: Promise<IDBDatabase | null> | null = null;

function rememberWallpaper(petId: string, blob: Blob): void {
  if (memWallpapers.has(petId)) memWallpapers.delete(petId);
  else if (memWallpapers.size >= MAX_MEM_WALLPAPERS) {
    const oldest = memWallpapers.keys().next().value;
    if (oldest !== undefined) memWallpapers.delete(oldest);
  }
  memWallpapers.set(petId, blob);
}

function notifyPetBackdrop(petId: string): void {
  const set = listeners.get(petId);
  if (!set) return;
  for (const fn of set) fn();
}

function subscribePetBackdrop(petId: string, fn: () => void): () => void {
  let set = listeners.get(petId);
  if (!set) {
    set = new Set();
    listeners.set(petId, set);
  }
  set.add(fn);
  return () => {
    set?.delete(fn);
    if (set?.size === 0) listeners.delete(petId);
  };
}

function openWallpaperDb(): Promise<IDBDatabase | null> {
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
  wallpaperDbPromise = failedSync ? null : promise;
  return promise;
}

async function savePetCustomWallpaper(petId: string, blob: Blob): Promise<void> {
  rememberWallpaper(petId, blob);
  const db = await openWallpaperDb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(blob, petId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  notifyPetBackdrop(petId);
}

async function loadPetCustomWallpaper(petId: string): Promise<Blob | null> {
  const cached = memWallpapers.get(petId);
  if (cached) return cached;
  const db = await openWallpaperDb();
  if (!db) return null;
  const loaded = await new Promise<Blob | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(petId);
      req.onsuccess = () => resolve(req.result instanceof Blob ? req.result : null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  if (loaded) rememberWallpaper(petId, loaded);
  return loaded;
}

async function clearPetCustomWallpaper(petId: string): Promise<void> {
  memWallpapers.delete(petId);
  const db = await openWallpaperDb();
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).delete(petId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  notifyPetBackdrop(petId);
}

function readPetBackdropStyle(petId: string): PetBackdropStylePrefs {
  try {
    const raw = localStorage.getItem(`${STYLE_PREFIX}${petId}`);
    if (!raw) return DEFAULT_STYLE_PREFS;
    const parsed = JSON.parse(raw) as Partial<PetBackdropStylePrefs>;
    const opacity =
      typeof parsed.opacity === "number" && Number.isFinite(parsed.opacity)
        ? Math.min(0.65, Math.max(0.12, parsed.opacity))
        : DEFAULT_STYLE_PREFS.opacity;
    const blur =
      typeof parsed.blur === "number" && Number.isFinite(parsed.blur)
        ? Math.min(18, Math.max(0, parsed.blur))
        : DEFAULT_STYLE_PREFS.blur;
    return { opacity, blur };
  } catch {
    return DEFAULT_STYLE_PREFS;
  }
}

function writePetBackdropStyle(petId: string, prefs: PetBackdropStylePrefs): void {
  try {
    localStorage.setItem(`${STYLE_PREFIX}${petId}`, JSON.stringify(prefs));
  } catch {
    // ignore storage errors
  }
  notifyPetBackdrop(petId);
}

export function usePetBackdrop(petId: string, preset?: PetBackdropPreset | null) {
  const activePreset: PetBackdropPreset = preset ?? "none";
  const [customUrl, setCustomUrl] = useState<string | null>(null);
  const [style, setStyleState] = useState<PetBackdropStylePrefs>(() => readPetBackdropStyle(petId));

  useEffect(() => {
    setStyleState(readPetBackdropStyle(petId));
    return subscribePetBackdrop(petId, () => {
      setStyleState(readPetBackdropStyle(petId));
    });
  }, [petId]);

  useEffect(() => {
    if (activePreset !== "custom") {
      setCustomUrl(null);
      return;
    }
    let disposed = false;
    let loadId = 0;
    let objectUrl: string | null = null;
    const revoke = () => {
      if (!objectUrl) return;
      const toRevoke = objectUrl;
      objectUrl = null;
      try {
        URL.revokeObjectURL(toRevoke);
      } catch {
        // ignore
      }
    };
    const loadWallpaper = () => {
      const currentLoad = ++loadId;
      void loadPetCustomWallpaper(petId).then((blob) => {
        if (disposed || currentLoad !== loadId) return;
        if (!blob || typeof URL.createObjectURL !== "function") {
          revoke();
          setCustomUrl(null);
          return;
        }
        const nextUrl = URL.createObjectURL(blob);
        revoke();
        objectUrl = nextUrl;
        setCustomUrl(nextUrl);
      });
    };
    loadWallpaper();
    const unsub = subscribePetBackdrop(petId, loadWallpaper);
    return () => {
      disposed = true;
      loadId++;
      unsub();
      revoke();
    };
  }, [activePreset, petId]);

  const setCustomImage = useCallback(
    async (blob: Blob) => {
      await savePetCustomWallpaper(petId, blob);
    },
    [petId],
  );

  const clearCustomImage = useCallback(async () => {
    await clearPetCustomWallpaper(petId);
  }, [petId]);

  const setStyle = useCallback(
    (patch: Partial<PetBackdropStylePrefs>) => {
      const next = { ...readPetBackdropStyle(petId), ...patch };
      writePetBackdropStyle(petId, next);
      setStyleState(next);
    },
    [petId],
  );

  return {
    preset: activePreset,
    customUrl,
    style,
    setCustomImage,
    clearCustomImage,
    setStyle,
  };
}

// ── Per-Pet Persistent Reading Scroll Anchor ──

export interface PetSavedScrollAnchor {
  seq: number | null;
  atBottom: boolean;
  updatedAt: number;
}

export function loadPetSavedScrollAnchor(petId: string): PetSavedScrollAnchor | null {
  try {
    const raw = localStorage.getItem(`${SCROLL_PREFIX}${petId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PetSavedScrollAnchor>;
    if (typeof parsed.atBottom !== "boolean") return null;
    return {
      seq: typeof parsed.seq === "number" && Number.isFinite(parsed.seq) ? parsed.seq : null,
      atBottom: parsed.atBottom,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function savePetScrollAnchor(petId: string, anchor: PetSavedScrollAnchor): void {
  try {
    localStorage.setItem(`${SCROLL_PREFIX}${petId}`, JSON.stringify(anchor));
  } catch {
    // ignore storage errors
  }
}
