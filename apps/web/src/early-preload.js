// Inlined into index.html by the Web build. This runs before the Workbench or SDK is available.
((boot) => {
  const remote =
    boot.remote ||
    /^\/(?:invite|app|remote)(?:\/|$)/i.test(location.pathname) ||
    document.querySelector('meta[name="ramulus-web-mode"]')?.getAttribute("content")?.trim().toLowerCase() === "remote";
  const language = () => {
    try {
      const raw = localStorage.getItem(remote ? "ramulus.workbench.remote.v1" : "ramulus.workbench.v1");
      const stored = raw && JSON.parse(raw);
      const locale = (stored?.state ?? stored)?.prefs?.locale;
      if (typeof locale === "string" && Object.hasOwn(boot.catalogs, locale)) return locale;
    } catch {
      // The OS preference is still usable if local storage is unavailable.
    }
    const tags = navigator.languages?.length ? navigator.languages : [navigator.language || "en"];
    for (const tag of tags) {
      const parts = String(tag).split(/[.@]/, 1)[0].replace(/_/g, "-").toLowerCase().split("-");
      const id = parts[0];
      if (id === "zh") return parts.some((part) => ["hant", "tw", "hk", "mo"].includes(part)) ? "zh-TW" : "zh-CN";
      if (id === "jp") return "ja";
      if (id === "kr") return "ko";
      if (id === "pt") return "pt-BR";
      if (Object.hasOwn(boot.catalogs, id)) return id;
    }
    return "en";
  };

  const modules = new Set(boot.entry);
  if (remote) for (const path of boot.remoteModules) modules.add(path);
  const catalog = boot.catalogs[language()];
  if (catalog) modules.add(catalog);
  for (const path of modules) {
    const link = document.createElement("link");
    link.rel = "modulepreload";
    link.href = path;
    document.head.appendChild(link);
  }

  // Fragments may carry invitations. A shared document doesn't start a Host store.
  if (remote || location.hash || /^\/(?:pair|s)(?:\/|$)/i.test(location.pathname) || typeof fetch !== "function")
    return;
  // Match the SDK even if the link estimate changes while the modules load.
  const path = "/api/snapshot?compact=1&deferHeavy=1&deferSetup=1&archivedLimit=15";
  const headers = { Accept: "application/json" };
  let treeCacheKey = `web:${location.origin || "local"}`;
  let etag = null;
  try {
    const scope = localStorage.getItem("ramulus.web.pairedScope.v1");
    if (scope && /^[0-9a-f]{32}$/.test(scope)) treeCacheKey += `|${scope}`;
    const hint = JSON.parse(localStorage.getItem("ramulus.snap.etag.v1"));
    if (hint?.treeCacheKey === treeCacheKey && hint.path === path && typeof hint.etag === "string" && hint.etag) {
      etag = hint.etag;
      headers["If-None-Match"] = etag;
    }
  } catch {
    // Missing or stale hints fall back to a single unconditional read.
  }
  window.__ramulusEarlySnapshot = {
    path,
    treeCacheKey,
    etag,
    promise: fetch(path, {
      credentials: "same-origin",
      headers,
      signal: globalThis.AbortSignal?.timeout?.(30_000),
    }).catch(() => null),
  };
  // A conditional boot can need both databases while the Workbench is mounting.
  // Open existing connections alongside module loading. Only the SDK reads records,
  // validates their scope, and creates or upgrades the schema.
  if (etag && typeof indexedDB !== "undefined") {
    const ready = new Map();
    window.__ramulusPreopenedCache = ready;
    setTimeout(() => {
      if (window.__ramulusPreopenedCache === ready) delete window.__ramulusPreopenedCache;
      for (const db of ready.values()) db.close();
      ready.clear();
    }, 5000);
    for (const name of ["ramulus-tree-v1", "ramulus-conv-v1"]) {
      try {
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => request.transaction?.abort();
        request.onerror = (event) => event.preventDefault();
        request.onsuccess = () => {
          const db = request.result;
          if (window.__ramulusPreopenedCache !== ready) return db.close();
          db.onversionchange = db.onclose = () => {
            ready.delete(name);
            db.close();
          };
          ready.set(name, db);
        };
      } catch {
        // Restricted storage falls back to the normal SDK path.
      }
    }
  }
})(/* PRELOAD_MANIFEST */ null);
