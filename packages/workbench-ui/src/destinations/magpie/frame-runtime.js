// Runs only in the opaque sandbox. No Ramulus credentials or Magpie login URL enter this document.
(() => {
  const { port1: port, port2 } = new MessageChannel();
  const pending = new Map();
  const base = "https://magpie.invalid/";
  let next = 0;
  let manifest = new Map();
  let files = Object.create(null);
  const assetUrls = new Map();
  const modulePromises = new Map();
  const stylePromises = new Map();
  let theme;
  let root;
  let shortcuts = { mac: true, chords: [] };

  const CODE_KEYS = {
    Backquote: "`",
    Minus: "-",
    Equal: "=",
    BracketLeft: "[",
    BracketRight: "]",
    Backslash: "\\",
    Semicolon: ";",
    Quote: "'",
    Comma: ",",
    Period: ".",
    Slash: "/",
    Space: "Space",
  };
  // Use physical modifiers. The parent resolves user overrides and platform defaults.
  // Only a matched shortcut crosses the port, never ordinary text or other events.
  function onShortcut(e) {
    if (!e.isTrusted || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    if (!e.metaKey && !e.ctrlKey && !/^F([1-9]|1[0-2])$/.test(e.key)) return;
    const fn = e.getModifierState("Fn");
    if (
      shortcuts.mac
        ? e.ctrlKey && fn
        : e.getModifierState("AltGraph") || (e.metaKey && (!e.ctrlKey || e.key.startsWith("Arrow")))
    )
      return;
    const code = e.code;
    const physical = /^Key[A-Z]$/.test(code)
      ? code.slice(3)
      : /^Digit[0-9]$/.test(code)
        ? code.slice(5)
        : CODE_KEYS[code];
    let key = e.key === " " ? "Space" : e.key === "Esc" ? "Escape" : e.key;
    if (shortcuts.mac && fn && (key === "ArrowUp" || key === "ArrowDown"))
      key = key === "ArrowUp" ? "PageUp" : "PageDown";
    else if (physical && (e.altKey || key === "Dead" || (e.shiftKey && !/^[A-Z]$/.test(physical)))) key = physical;
    else if (key.length === 1) key = key.toUpperCase();
    const chord =
      (e.ctrlKey ? "⌃" : "") + (e.altKey ? "⌥" : "") + (e.shiftKey ? "⇧" : "") + (e.metaKey ? "⌘" : "") + key;
    if (!shortcuts.chords.includes(chord)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!e.repeat) port.postMessage({ shortcut: chord });
  }

  function bytes(text) {
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(text);
    const binary = atob(text);
    const result = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; ++i) result[i] = binary.charCodeAt(i);
    return result;
  }

  function syncAppearance() {
    if (root.dataset.theme !== theme.appearance) root.dataset.theme = theme.appearance;
  }

  function applyTheme() {
    if (!root) return;
    syncAppearance();
    root.style.colorScheme = theme.appearance;
    for (const [name, value] of Object.entries(theme.colors)) {
      root.style.setProperty(name, value);
    }
  }

  // Blob modules have no relative URL base. Keep native lazy imports, including
  // plugin paths relative to the page and modules that import another for side effects.
  function rewriteDynamicImports(source, name) {
    const relative = JSON.stringify(name);
    return source
      .replace(
        /\bimport\(\s*new URL\((["'][^"']+\.js["']),\s*document\.baseURI\)\.href\s*\)/g,
        (_, target) => `globalThis.__ramulusImport(${target})`,
      )
      .replace(
        /\bimport\s*\(\s*(["'][^"']+\.js(?:\?[^"']*)?["']|[\w$]+)\s*\)/g,
        `globalThis.__ramulusImport($1, ${relative})`,
      );
  }

  async function rewriteStaticImports(source, name) {
    const pattern = /\b(?:from|import|export)\s*(["'])(\.\.?\/[^"']+\.js(?:\?[^"']*)?)\1/g;
    const matches = [...source.matchAll(pattern)];
    if (!matches.length) return source;
    const urls = await Promise.all(matches.map((match) => loadModule(match[2], name)));
    let output = "";
    let offset = 0;
    matches.forEach((match, index) => {
      const start = match.index ?? 0;
      const specifierStart = start + match[0].lastIndexOf(match[2]);
      output += source.slice(offset, specifierStart) + urls[index];
      offset = specifierStart + match[2].length;
    });
    return output + source.slice(offset);
  }

  // Preserve Magpie's native fetch contract, including cancellation and its response cache tags.
  function request(path, options = {}) {
    const url = new URL(path, base);
    if (url.origin !== new URL(base).origin) return Promise.reject(new TypeError("Invalid resource"));
    const { signal, body, method = "GET", asset = false } = options;
    const had = new Headers(options.headers).get("x-magpie-had");
    const id = ++next;
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const abort = () => {
        pending.delete(id);
        port.postMessage({ cancel: id });
        reject(signal.reason);
      };
      signal?.addEventListener("abort", abort, { once: true });
      pending.set(id, (result) => {
        signal?.removeEventListener("abort", abort);
        if (!result) return reject(new TypeError("Magpie Web unavailable"));
        const { status, headers, base64 } = result;
        resolve(new Response(base64 ? bytes(base64) : null, { status, headers }));
      });
      port.postMessage({
        id,
        request: {
          path: url.pathname.slice(1) + url.search,
          method,
          body,
          ...(asset && { asset: true }),
          ...(had && { had }),
        },
      });
    });
  }

  function resolveAsset(path, relativeTo = "") {
    const url = new URL(path, base + relativeTo);
    if (url.origin !== new URL(base).origin) throw new TypeError("Invalid asset");
    // Language changes load a different script for each locale, outside the
    // versioned asset manifest. Keep the query in both the cache and request.
    if (url.pathname === "/words.js" && url.search) {
      const name = url.pathname.slice(1) + url.search;
      return { name, requestPath: name, words: true };
    }
    const name = url.pathname.slice(1);
    return { name, requestPath: manifest.get(name) ?? name + url.search };
  }

  async function loadModule(path, relativeTo = "") {
    const { name, requestPath, words } = resolveAsset(path, relativeTo);
    const existing = assetUrls.get(name);
    if (existing) return existing;
    const running = modulePromises.get(name);
    if (running) return running;
    const task = (async () => {
      // Publish the promise before resolving static dependencies so concurrent
      // eager loads share the same work and relative imports can recurse.
      await Promise.resolve();
      let source = files[name];
      if (source === undefined) {
        const response = await request(requestPath, { asset: !words });
        if (!response.ok) throw new TypeError("Magpie module unavailable");
        source = await response.text();
      }
      // The native gateway view falls back to location.origin + pathname for
      // remote Web pages. An opaque sandbox has no reachable page address
      // ("nullsrcdoc"). Let Magpie use its advertised gateway URLs instead.
      if (name === "plugins/gateway/settings.js") {
        source += '\nif (typeof window.pageAt === "function") window.pageAt = () => "";';
      }
      const code = await rewriteStaticImports(rewriteDynamicImports(source, name), name);
      const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
      assetUrls.set(name, url);
      return url;
    })();
    modulePromises.set(name, task);
    try {
      return await task;
    } finally {
      modulePromises.delete(name);
    }
  }

  async function loadStyle(path, relativeTo = "") {
    const { name, requestPath } = resolveAsset(path, relativeTo);
    const existing = assetUrls.get(name);
    if (existing) return existing;
    const running = stylePromises.get(name);
    if (running) return running;
    const task = (async () => {
      let source = files[name];
      if (source === undefined) {
        const response = await request(requestPath, { asset: true });
        if (!response.ok) throw new TypeError("Magpie stylesheet unavailable");
        source = await response.text();
      }
      const url = URL.createObjectURL(new Blob([source], { type: "text/css" }));
      assetUrls.set(name, url);
      return url;
    })();
    stylePromises.set(name, task);
    try {
      return await task;
    } finally {
      stylePromises.delete(name);
    }
  }

  // Image elements load outside fetch. Give them local blob URLs and coalesce identical icons.
  function images() {
    const cache = new Map();
    function load(path) {
      if (!cache.has(path)) {
        cache.set(
          path,
          request(path)
            .then(async (r) => (r.ok ? URL.createObjectURL(await r.blob()) : ""))
            .catch(() => ""),
        );
      }
      return cache.get(path);
    }
    const set = CSSStyleDeclaration.prototype.setProperty;
    CSSStyleDeclaration.prototype.setProperty = function (name, value, priority) {
      const mask = /^url\(["']?(?:[^"']*\/)?(icons\/[\w.-]+)["']?\)$/.exec(value);
      if (!mask) return set.call(this, name, value, priority);
      load(mask[1]).then((url) => url && set.call(this, name, `url("${url}")`, priority));
    };
    const current = new WeakMap();
    const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
    Object.defineProperty(HTMLImageElement.prototype, "src", {
      ...src,
      set(path) {
        current.set(this, path);
        if (!/^(?:\.?\/)?(?:icons|api)\//.test(path)) return src.set.call(this, path);
        load(path).then((url) => {
          if (current.get(this) === path && url) src.set.call(this, url);
        });
      },
    });
  }

  // Sandboxed frames cannot use browser storage. Keep page preferences for this mount only.
  function memoryStorage() {
    const data = new Map();
    return {
      getItem: (key) => data.get(String(key)) ?? null,
      setItem: (key, value) => data.set(String(key), String(value)),
      removeItem: (key) => data.delete(String(key)),
      clear: () => data.clear(),
      key: (index) => Array.from(data.keys())[index] ?? null,
      get length() {
        return data.size;
      },
    };
  }

  async function mount({ bundle, boot }) {
    const stream = new Blob([bytes(bundle)]).stream().pipeThrough(new DecompressionStream("gzip"));
    const payload = await new Response(stream).json();
    const html = payload.html;
    files = Object.assign(Object.create(null), payload.files);
    manifest = new Map(Object.entries(payload.assets ?? {}));
    files["boot.js"] = boot;
    await Promise.all(Object.keys(files).map((name) => (name.endsWith(".js") ? loadModule(name) : loadStyle(name))));
    files = Object.create(null);
    globalThis.__ramulusImport = (path, relativeTo = "") => loadModule(path, relativeTo).then((url) => import(url));
    // Keep the same restrictions in the replacement document, before any native script runs.
    const policy = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
    if (!policy || !html.includes("<head>")) throw new Error("Unsupported Magpie document");
    const markup = html
      .replace(/<html\b([^>]*)>/i, (_, attributes) => `<html${attributes} data-theme="${theme.appearance}">`)
      .replace("<head>", () => `<head>${policy.outerHTML}`)
      .replace(/<script type="importmap">[^<]+<\/script>/, "")
      .replace(/<link\b[^>]*>/gi, (tag) => (/\brel=["'](?:stylesheet|late)["']/i.test(tag) ? tag : ""))
      .replace(
        /<(script|link)\b([^>]*?)(src|href)="(?:\.\/)?([^"?]+\.(?:js|css))(?:\?[^"]*)?"([^>]*)>/gi,
        (whole, element, before, attr, name, after) => {
          if (/\btype\s*=\s*["']late["']|\brel\s*=\s*["']late["']/i.test(whole)) return whole;
          const url = assetUrls.get(name);
          return url ? `<${element}${before}${attr}="${url}"${after}>` : whole;
        },
      );
    document.open();
    window.fetch = request;
    // Magpie resolves module preloads against the page URL. about:srcdoc cannot
    // be a URL base, so use the same private namespace as fetch and imports.
    window.URL = class extends URL {
      constructor(path, relativeTo) {
        super(path, relativeTo === location.href || relativeTo === document.baseURI ? base : relativeTo);
      }
    };
    // An opaque frame cannot rewrite its URL to name the selected view. Keep the state in the frame.
    const replace = history.replaceState.bind(history);
    history.replaceState = (state, title) => replace(state, title);
    for (const [element, prop] of [
      [HTMLLinkElement, "href"],
      [HTMLScriptElement, "src"],
    ]) {
      const descriptor = Object.getOwnPropertyDescriptor(element.prototype, prop);
      Object.defineProperty(element.prototype, prop, {
        ...descriptor,
        set(value) {
          if (typeof value !== "string" || value.startsWith("blob:") || value.startsWith("data:")) {
            descriptor.set.call(this, value);
            return;
          }
          let resolved;
          try {
            resolved = resolveAsset(value);
          } catch {
            descriptor.set.call(this, value);
            return;
          }
          const known = assetUrls.get(resolved.name);
          if (known) {
            descriptor.set.call(this, known);
            return;
          }
          // Magpie appends preload links synchronously. Wait for a real blob URL
          // before enabling the link so the browser never processes an empty href.
          const preload = this.rel === "modulepreload";
          if (preload) this.removeAttribute("rel");
          const load = resolved.name.endsWith(".css") ? loadStyle(value) : loadModule(value);
          void load
            .then((url) => {
              descriptor.set.call(this, url);
              if (preload) this.rel = "modulepreload";
            })
            .catch(() => this.dispatchEvent(new Event("error")));
        },
      });
    }
    const linkRel = Object.getOwnPropertyDescriptor(HTMLLinkElement.prototype, "rel");
    const linkHref = Object.getOwnPropertyDescriptor(HTMLLinkElement.prototype, "href");
    if (linkRel?.set && linkHref?.set) {
      Object.defineProperty(HTMLLinkElement.prototype, "rel", {
        ...linkRel,
        set(value) {
          if (value === "stylesheet") {
            const path = this.getAttribute("href");
            if (path && !/^(?:blob:|data:)/.test(path)) {
              void loadStyle(path)
                .then((url) => {
                  linkHref.set.call(this, url);
                  linkRel.set.call(this, value);
                })
                .catch(() => this.dispatchEvent(new Event("error")));
              return;
            }
          }
          linkRel.set.call(this, value);
        },
      });
    }
    images();
    for (const key of ["localStorage", "sessionStorage"]) {
      Object.defineProperty(window, key, { value: memoryStorage() });
    }
    // document.open() clears window listeners. Install before native scripts load.
    window.addEventListener("keydown", onShortcut, true);
    window.addEventListener("error", () => port.postMessage({ error: true }), { once: true });
    window.addEventListener("load", () => port.postMessage({ loaded: true }), { once: true });
    document.write(markup);
    // document.open() cleared the root. Wait for the new one before painting.
    // A native preferences refresh may reset data-theme. Keep the override
    // local to the frame without changing bootPrefs or saved preferences.
    root = document.documentElement;
    applyTheme();
    new MutationObserver(syncAppearance).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    document.close();
  }

  // The native navigation promise can settle before the separate davsync
  // read redraws the list, even when a previous visit left rows in the DOM.
  function waitForSyncList(page) {
    const list = page.querySelector("#syncList");
    const settings = page.closest("#view-settings");
    if (!list || !settings || typeof syncView === "undefined") return false;
    const ready = () => syncView && !settings.classList.contains("set-wait");
    if (ready()) return true;
    return new Promise((resolve) => {
      const done = () => {
        observer.disconnect();
        clearTimeout(timeout);
        resolve(!!ready());
      };
      const observer = new MutationObserver(() => {
        if (ready()) done();
      });
      const timeout = setTimeout(done, 10_000);
      observer.observe(list, { childList: true });
      observer.observe(settings, { attributes: true, attributeFilter: ["class"] });
    });
  }

  // A frame focus starts a native reload. Magpie protects an open editor
  // from that reload, so wait to request focus until the editor exists.
  function focusSync() {
    if (document.hasFocus()) return;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timeout);
        window.removeEventListener("focus", done);
        resolve();
      };
      // A platform may deny focus. Keep the native form usable by touch.
      const timeout = setTimeout(done, 1000);
      window.addEventListener("focus", done);
      port.postMessage({ focusSync: true });
    });
  }

  // Magpie's classic app.js exposes these navigation and editor bindings to its
  // own lazy modules. Keep version-specific access here, inside the sandbox.
  // Never submit a form or replace a draft. The native paste listener owns
  // passphrase entry, decryption, the category choices and the preview.
  async function openSync(setup) {
    if (typeof window.show !== "function" || typeof window.setSetTab !== "function" || typeof syncOpen !== "string")
      return false;
    const page = document.querySelector("#setPage-sync");
    const settings = page?.closest("#view-settings");
    if (!settings) return false;
    if (syncOpen) {
      if (setup) {
        port.postMessage({ syncUnavailable: "draft" });
        return true;
      }
      if (page.closest("[hidden]")) return false;
      page.querySelector(".sync-form")?.scrollIntoView({ block: "nearest" });
      return true;
    }
    if (settings.hidden && !(await window.show("settings"))) return true;
    const search = document.querySelector("#setQ");
    if (search?.value) {
      search.value = "";
      search.dispatchEvent(new Event("input"));
    }
    window.setSetTab("sync", true);
    await settingsLoad;
    if (!(await waitForSyncList(page))) return false;
    if (page.closest("[hidden]")) return !setup;
    page.scrollIntoView({ block: "start" });
    if (syncView?.on !== false || typeof window.renderSync !== "function") return !setup;
    await globalThis.__ramulusImport("./syncfiles.js");
    if (syncOpen || syncView?.on !== false || page.closest("[hidden]") || typeof window.davForm !== "function")
      return false;
    syncOpen = "dav";
    await window.renderSync();
    const form = page.querySelector("#syncList .sync-form:has(.sync-peek)");
    if (!form || form.querySelector(".sync-copy")) return false;
    if (!setup) return true;
    await focusSync();
    if (!form.isConnected || page.closest("[hidden]") || syncOpen !== "dav" || syncView?.on !== false) return false;
    const data = new DataTransfer();
    data.setData("text/plain", setup);
    const accepted = !form.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
    );
    // On small screens native focus alone can leave the field against the bottom bar.
    const field = document.activeElement;
    if (accepted && form.contains(field)) {
      const offset = field.getBoundingClientRect().top - settings.getBoundingClientRect().top;
      if (offset > settings.clientHeight * 0.75) {
        settings.scrollBy({ top: offset - settings.clientHeight / 2, behavior: "instant" });
        // Use the same scroll anchor as Magpie's own jumps into Settings.
        window.arrived?.(settings);
      }
    }
    return accepted;
  }

  let openingSync = false;
  port.onmessage = ({ data }) => {
    if (data.openSync === true) {
      if (openingSync) return;
      openingSync = true;
      void openSync(data.setup)
        .catch(() => false)
        .then((opened) => {
          openingSync = false;
          if (!opened) port.postMessage({ syncUnavailable: true });
        });
      return;
    }
    if (data.theme) theme = data.theme;
    if (data.shortcuts) shortcuts = data.shortcuts;
    if (data.bundle) {
      mount(data).catch(() => port.postMessage({ error: true }));
      return;
    }
    if (data.shortcuts) return;
    if (data.theme) {
      applyTheme();
      return;
    }
    const finish = pending.get(data.id);
    pending.delete(data.id);
    finish?.(data.result);
  };
  parent.postMessage(document.currentScript.dataset.channel, "*", [port2]);
})();
