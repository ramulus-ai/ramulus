// Keep this check independent of the SDK. Only the SDK can authenticate a snapshot.
export function readShareLink(
  shareId: string,
  hash: string,
): { key: string } | { key: null; message: "missingKey" | "decryptFailed" } {
  if (!shareId) return { key: null, message: "decryptFailed" };
  const raw = hash.replace(/^#/, "");
  const key = new URLSearchParams(raw).get("k")?.trim() || (/^[A-Za-z0-9_-]{32,64}$/.test(raw) ? raw : null);
  if (!key) return { key: null, message: "missingKey" };
  // The sender emits 43 base64url characters. Allow the SDK's padded, escaped and
  // whitespace-tolerant base64 input in #k=, passing the original value to the SDK.
  const compact = key.replace(/[\t\n\f\r ]/g, "");
  if (!/^[A-Za-z0-9+/_-]{43}=?$/.test(compact)) return { key: null, message: "decryptFailed" };
  return { key };
}

export function loadShareClient() {
  return import("@ramulus/client/share").catch(() => null);
}
