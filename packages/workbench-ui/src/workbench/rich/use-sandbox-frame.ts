// Platform-aware sandboxed iframe source hook:
// - On Web/H5, Mobile, and tests without a native sandbox protocol adapter, returns `{ srcDoc }` synchronously.
// - On Electron Desktop, registers the prepared HTML under an unguessable `ramulus-sandbox://frame/<token>` URL
//   via `platform.sandboxFrame` so sandboxed iframes never inherit the main renderer's strict CSP (`script-src 'self';
//   base-uri 'none'`) while staying isolated (`sandbox="allow-scripts ..."` without `allow-same-origin`).
import { useContext, useEffect, useState } from "react";
import type { WorkbenchSandboxFrameAdapter } from "../../platform.ts";
import { getActivePlatform } from "../../platform-io.ts";
import { ShellContext } from "../../shell/context.ts";

export interface SandboxedFrameSource {
  /** Direct URL when served via Electron's `ramulus-sandbox://` protocol. */
  src?: string;
  /** Inline `srcDoc` fallback on Web/H5, Mobile, static cards, or when protocol registration fails. */
  srcDoc?: string;
  /** True while waiting for an async native sandbox URL registration (avoids flashing a CSP-blocked `srcDoc`). */
  pending: boolean;
}

interface RegisteredState {
  html: string;
  id: string | null;
  url: string | null;
  fallbackToSrcDoc: boolean;
}

export function useSandboxedFrameSrc(
  html: string | null | undefined,
  options?: {
    /** Disable native protocol registration (e.g. static zero-script `sandbox=""` cards). Defaults to `true`. */
    useProtocol?: boolean;
    /** Explicit adapter override (primarily for tests). */
    adapter?: WorkbenchSandboxFrameAdapter | null;
  },
): SandboxedFrameSource {
  const shell = useContext(ShellContext);
  const adapter =
    options?.adapter !== undefined
      ? options.adapter
      : (shell?.platform.sandboxFrame ?? getActivePlatform()?.sandboxFrame ?? null);
  const useProtocol = options?.useProtocol !== false && Boolean(adapter);

  const [registered, setRegistered] = useState<RegisteredState | null>(null);

  useEffect(() => {
    if (!useProtocol || !adapter || !html) {
      setRegistered(null);
      return;
    }

    let canceled = false;
    let ownedId: string | null = null;

    void adapter
      .register(html)
      .then((res) => {
        if (canceled) {
          void adapter.release(res.id).catch(() => {});
          return;
        }
        ownedId = res.id;
        setRegistered({ html, id: res.id, url: res.url, fallbackToSrcDoc: false });
      })
      .catch(() => {
        if (canceled) return;
        setRegistered({ html, id: null, url: null, fallbackToSrcDoc: true });
      });

    return () => {
      canceled = true;
      if (ownedId) {
        const idToRelease = ownedId;
        ownedId = null;
        void adapter.release(idToRelease).catch(() => {});
      }
    };
  }, [adapter, html, useProtocol]);

  if (!html) return { pending: false };
  if (!useProtocol) return { srcDoc: html, pending: false };
  if (registered && registered.html === html) {
    if (registered.url) return { src: registered.url, pending: false };
    if (registered.fallbackToSrcDoc) return { srcDoc: html, pending: false };
  }
  return { pending: true };
}
