// Unified client I/O boundary for external URLs, clipboard text, and file exports/downloads.
// Routes through `WorkbenchPlatform` (Capacitor Browser, Clipboard, Filesystem+Share on Mobile;
// Electron shell on Desktop) and falls back cleanly to standard Web APIs on browsers.
// No other source file in `@ramulus/workbench-ui` should call `window.open`, `<a download>`,
// or `navigator.clipboard.writeText/readText` directly.
import type { SaveClientFileInput, WorkbenchPlatform } from "./platform.ts";

let activePlatform: WorkbenchPlatform | null = null;

/** Registers the mounted Workbench platform as the default fallback for standalone I/O helpers. */
export function registerActivePlatform(platform: WorkbenchPlatform | null): void {
  activePlatform = platform;
}

/** Returns the currently mounted Workbench platform, if registered. */
export function getActivePlatform(): WorkbenchPlatform | null {
  return activePlatform;
}

function resolvePlatform(
  explicit?: Pick<WorkbenchPlatform, "openExternal" | "device"> | null,
): Pick<WorkbenchPlatform, "openExternal" | "device"> | null {
  return explicit ?? activePlatform;
}

/** Opens an external URL via the platform bridge (Capacitor Browser / Electron shell) or a safe new tab. */
export function openExternalUrl(url: string, platform?: Pick<WorkbenchPlatform, "openExternal"> | null): void {
  const target = url.trim();
  if (!target) return;
  const resolved = resolvePlatform(platform);
  if (resolved?.openExternal) {
    resolved.openExternal(target);
    return;
  }
  globalThis.open?.(target, "_blank", "noopener,noreferrer");
}

/** Clipboard bridge baked into a standalone HTML export running outside the Workbench. */
export const standaloneClipboardCopy =
  "async function(text){try{await navigator.clipboard.writeText(text);return true}catch{return false}}";

/** Copies plain text via native clipboard bridge first, then Web Clipboard API, then legacy execCommand fallback. */
export async function copyClientText(
  text: string,
  platform?: Pick<WorkbenchPlatform, "device"> | null,
): Promise<boolean> {
  const resolved = resolvePlatform(platform);
  if (resolved?.device?.writeClipboardText) {
    try {
      await resolved.device.writeClipboardText(text);
      return true;
    } catch {
      // Fall through to Web Clipboard API
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  if (typeof document !== "undefined" && document.body) {
    const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.cssText = "position:fixed;top:0;left:-9999px;opacity:0;pointer-events:none;";
    document.body.appendChild(area);
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, text.length);
    try {
      return typeof document.execCommand === "function" && document.execCommand("copy");
    } catch {
      return false;
    } finally {
      area.remove();
      if (previousActive && document.contains(previousActive)) {
        previousActive.focus({ preventScroll: true });
      }
    }
  }
  return false;
}

/** Reads plain text via native clipboard bridge first, then Web Clipboard API. */
export async function readClientText(platform?: Pick<WorkbenchPlatform, "device"> | null): Promise<string | null> {
  const resolved = resolvePlatform(platform);
  if (resolved?.device?.readClipboardText) {
    try {
      const val = await resolved.device.readClipboardText();
      if (typeof val === "string") return val;
    } catch {
      // Fall through to Web Clipboard API
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
    try {
      return await navigator.clipboard.readText();
    } catch {
      return null;
    }
  }
  return null;
}

/** Returns true when reading plain text from the clipboard is plausibly supported on this client. */
export function canReadClientClipboard(platform?: Pick<WorkbenchPlatform, "device"> | null): boolean {
  const resolved = resolvePlatform(platform);
  if (resolved?.device?.readClipboardText) return true;
  if (typeof navigator === "undefined") return false;
  return typeof navigator.clipboard?.readText === "function" || typeof navigator.clipboard?.read === "function";
}

function normalizeDownloadUrl(rawUrl: string): string {
  if (!/^https?:\/\//i.test(rawUrl) && !rawUrl.startsWith("/")) return rawUrl;
  try {
    const base = typeof globalThis.location?.href === "string" ? globalThis.location.href : "http://localhost";
    const parsed = new URL(rawUrl, base);
    if (parsed.pathname.startsWith("/media-stream/") && !parsed.searchParams.has("download")) {
      parsed.searchParams.set("download", "1");
      return rawUrl.startsWith("/") ? `${parsed.pathname}${parsed.search}${parsed.hash}` : parsed.toString();
    }
  } catch {
    // Keep original URL
  }
  return rawUrl;
}

function triggerBrowserAnchorDownload(input: SaveClientFileInput): boolean {
  if (typeof document === "undefined") return false;
  let href = input.url ? normalizeDownloadUrl(input.url) : "";
  let objectUrl: string | null = null;
  if (!href) {
    const blob =
      input.blob ??
      (input.text !== undefined
        ? new Blob([input.text], { type: input.mimeType ?? "text/plain;charset=utf-8" })
        : null);
    if (!blob || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      return false;
    }
    objectUrl = URL.createObjectURL(blob);
    href = objectUrl;
  }

  const a = document.createElement("a");
  a.href = href;
  a.download = input.filename;
  a.rel = "noopener noreferrer";
  a.style.display = "none";
  document.body.appendChild(a);
  try {
    a.click();
    return true;
  } finally {
    a.remove();
    if (objectUrl) {
      const toRevoke = objectUrl;
      setTimeout(() => {
        try {
          URL.revokeObjectURL(toRevoke);
        } catch {
          // Ignore cleanup errors
        }
      }, 4000);
    }
  }
}

/**
 * Exports or saves a client-generated file (JSON, CSV, Markdown, PNG, archive, or artifact URL).
 * Uses `platform.device.saveFile` on native shells (e.g. Capacitor Filesystem + Share sheet on Android/iOS,
 * where `<a download>` is a silent no-op in WebView) and falls back to `<a download>` in browsers.
 */
export async function saveClientFile(
  input: SaveClientFileInput,
  platform?: Pick<WorkbenchPlatform, "device"> | null,
): Promise<boolean> {
  const resolved = resolvePlatform(platform);
  if (resolved?.device?.saveFile) {
    try {
      const handled = await resolved.device.saveFile(input);
      if (handled) return true;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return false;
      // Fall through to browser download fallback
    }
  }
  return triggerBrowserAnchorDownload(input);
}
