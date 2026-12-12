// Lightweight pure pairing/invite helpers decoupled from the lazy PairingScreen/PairRoute React UI.
import {
  encodeHostInvitation,
  type HostClient,
  HostRequestError,
  type HostStore,
  parseHostInviteInput,
} from "@ramulus/client";
import { parseRamulusUri } from "@ramulus/core";
import { formatUserError } from "./errors.ts";
import type { T } from "./i18n.tsx";

/** Reads a pairing code from `/pair#<code>`; null on any other location. */
export function pairCodeFromLocation(loc: { pathname: string; hash: string }): string | null {
  if (!/\/pair\/?$/.test(loc.pathname)) return null;
  try {
    return decodeURIComponent(loc.hash.replace(/^#/, "")).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Extracts a `ramulus-invite:...` token from direct tokens, deep links (`ramulus://invite#...`, `?invite=`, `?token=`),
 * HTTPS `/invite#...` links, raw JSON `HostInvitation` payloads, or pasted messages.
 */
export function extractInviteToken(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^ramulus-invite:[A-Za-z0-9_-]{1,12000}$/.test(trimmed)) return trimmed;

  const parsedInvite = parseHostInviteInput(trimmed);
  if (parsedInvite.kind === "invitation") {
    return encodeHostInvitation(parsedInvite.invitation);
  }

  if (/^ramulus:\/\//i.test(trimmed)) {
    const uri = parseRamulusUri(trimmed);
    if (uri?.kind === "invite" && /^ramulus-invite:[A-Za-z0-9_-]{1,12000}$/.test(uri.invite)) {
      return uri.invite;
    }
    return null;
  }

  // Syntactic fallback for HTTP(S) invite URLs (e.g. partial tokens or test fixtures)
  if (!/\s/.test(trimmed) && /^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (/\/invite\/?$/i.test(url.pathname)) {
        const rawHash = url.hash.replace(/^#/, "");
        const decodedHash = rawHash ? decodeURIComponent(rawHash).trim() : "";
        const candidate =
          decodedHash || url.searchParams.get("invite")?.trim() || url.searchParams.get("token")?.trim() || "";
        if (!candidate) return null;
        if (/^ramulus-invite:[A-Za-z0-9_-]{1,12000}$/.test(candidate)) return candidate;
        if (/^[A-Za-z0-9_-]{1,12000}$/.test(candidate)) return `ramulus-invite:${candidate}`;
        return null;
      }
    } catch {
      return null;
    }
  }

  const embedded = trimmed.match(/ramulus-invite:[A-Za-z0-9_-]{1,12000}/);
  return embedded ? embedded[0] : null;
}

/**
 * Extracts a browser pairing code from a full `/pair#<code>` URL, `ramulus://pair#<code>` deep link,
 * relative `/pair#<code>` path, `#<code>` fragment, or raw alphanumeric pairing code (`^[A-Za-z0-9_-]{6,128}$`).
 * Rejects unrelated URLs and `ramulus-invite:` tokens.
 */
export function extractPairingCode(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^ramulus-invite:/i.test(trimmed)) return null;

  const decodeFragment = (fragment: string): string | null => {
    const clean = fragment.replace(/^#/, "");
    if (!clean) return null;
    try {
      return decodeURIComponent(clean).trim() || null;
    } catch {
      return null;
    }
  };

  if (/^ramulus:\/\//i.test(trimmed)) {
    const uri = parseRamulusUri(trimmed);
    return uri?.kind === "pair" ? uri.code : null;
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const isHttpPair = (url.protocol === "https:" || url.protocol === "http:") && /\/pair\/?$/i.test(url.pathname);
      if (isHttpPair) {
        return decodeFragment(url.hash) ?? (url.searchParams.get("code")?.trim() || null);
      }
      return null;
    } catch {
      return null;
    }
  }

  const relMatch = trimmed.match(/^\/?pair\/?#(.+)$/i);
  if (relMatch?.[1]) {
    return decodeFragment(relMatch[1]);
  }

  if (trimmed.startsWith("#")) {
    return decodeFragment(trimmed);
  }

  return /^[A-Za-z0-9_-]{6,128}$/.test(trimmed) ? trimmed : null;
}

export async function completePairing(client: HostClient, code: string, t?: T): Promise<string | null> {
  const normalized = extractPairingCode(code);
  if (!normalized) return "__INVALID_PAIRING_CODE__";
  try {
    await client.pair(normalized);
    return null;
  } catch (err) {
    if (err instanceof HostRequestError && (err.status === 401 || err.code === "invalid_pair_code")) {
      return "__INVALID_PAIRING_CODE__";
    }
    return formatUserError(err, t);
  }
}

export function reconnectPairedHost(store: HostStore): Promise<void> | void {
  const connection = store.getState().connection;
  // A 401 stops observation. Recheck alone does not resume an unauthorized store.
  if (connection === "unauthorized" || (!store.recheck && connection !== "live")) {
    store.stop();
    store.start();
  } else if (connection === "connecting") {
    // A same-origin pairing link delays the first observation until now.
    store.start();
    return;
  }
  return store.recheck?.();
}
