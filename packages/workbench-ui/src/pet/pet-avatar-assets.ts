// Cached Host-backed Pet custom avatar asset URL loader built on `mediaUrlPool` (`ObjectUrlPool`)
// and `useOptionalHostStore()`. Works across local Host, remote Hosts, and standalone tests/Studio previews.
import type { PetCustomAvatar } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useOptionalHostStore } from "../host.tsx";
import { mediaUrlPool } from "../workbench/rich/media-pool.ts";

const EMPTY_URLS: Readonly<Record<string, string>> = {};

/**
 * Resolves a set of custom avatar asset slots (`idle`, `wave`, `sheet`, `thumb`, `body`, `head`, ...)
 * into pooled Object URLs. When `previewOverrides` is provided (e.g. inside Look Studio before saving),
 * preview URLs take immediate zero-latency precedence.
 */
export function usePetAvatarAssetUrls(opts: {
  petId?: string | null | undefined;
  customAvatar?: PetCustomAvatar | null | undefined;
  slots: readonly string[];
  previewOverrides?: Readonly<Record<string, string>> | null | undefined;
}): Readonly<Record<string, string>> {
  const hostStore = useOptionalHostStore();
  const { petId, customAvatar, slots, previewOverrides } = opts;

  const assetId = customAvatar?.assetId ?? "";
  const rev = customAvatar?.rev ?? "";
  const slotKey = slots.join(",");

  const resolvedPetId = useMemo(() => {
    if (petId) return petId;
    if (!hostStore || !assetId) return "";
    const pets = hostStore.getState().pets ?? [];
    const matched = pets.find((p) => p.appearance.customAvatar?.assetId === assetId);
    return matched?.petId ?? "";
  }, [assetId, hostStore, petId]);

  const [fetched, setFetched] = useState<Readonly<Record<string, string>>>(EMPTY_URLS);

  useEffect(() => {
    if (!assetId || !resolvedPetId || !hostStore?.client.pet?.avatarAsset || !slotKey) {
      setFetched(EMPTY_URLS);
      return;
    }

    const needed = slotKey.split(",").filter((s) => Boolean(s) && !(previewOverrides && s in previewOverrides));

    if (needed.length === 0) {
      setFetched(EMPTY_URLS);
      return;
    }

    let disposed = false;
    const controller = new AbortController();
    const leasedUrls: string[] = [];
    const scopeKey = `pet-avatar:${resolvedPetId}`;

    // Fast path: synchronously retain any already-warm pooled URLs before async fetch
    const initial: Record<string, string> = {};
    const missing: string[] = [];
    for (const slot of needed) {
      const poolKey = `${assetId}:${rev}:${slot}`;
      const warm = mediaUrlPool.retain(scopeKey, poolKey);
      if (warm) {
        leasedUrls.push(warm);
        initial[slot] = warm;
      } else {
        missing.push(slot);
      }
    }
    if (Object.keys(initial).length > 0) {
      setFetched(initial);
    }

    if (missing.length > 0) {
      const fetchAvatarAsset = hostStore.client.pet?.avatarAsset;
      if (!fetchAvatarAsset) return;
      void Promise.all(
        missing.map(async (slot) => {
          try {
            const blob = await fetchAvatarAsset(resolvedPetId, assetId, slot, {
              signal: controller.signal,
              ...(hostStore.mediaScheduler ? { scheduler: hostStore.mediaScheduler } : {}),
              priority: slot === "thumb" ? 1 : 0,
            });
            if (disposed) return null;
            const poolKey = `${assetId}:${rev}:${slot}`;
            const url = mediaUrlPool.acquire(scopeKey, poolKey, blob);
            leasedUrls.push(url);
            return [slot, url] as const;
          } catch {
            return null;
          }
        }),
      ).then((results) => {
        if (disposed) return;
        const next: Record<string, string> = { ...initial };
        let changed = false;
        for (const pair of results) {
          if (!pair) continue;
          next[pair[0]] = pair[1];
          changed = true;
        }
        if (changed) setFetched(next);
      });
    }

    return () => {
      disposed = true;
      controller.abort();
      for (const url of leasedUrls) {
        mediaUrlPool.release(url);
      }
    };
  }, [assetId, hostStore, previewOverrides, resolvedPetId, rev, slotKey]);

  return useMemo(() => {
    if (!previewOverrides || Object.keys(previewOverrides).length === 0) return fetched;
    return { ...fetched, ...previewOverrides };
  }, [fetched, previewOverrides]);
}
