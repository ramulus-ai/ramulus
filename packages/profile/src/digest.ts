// Deterministic SHA-256 content-tree digests for immutable package adoption & verification.
import { createHash } from "node:crypto";
import type { ContentDigest } from "@ramulus/core";

/** Computes a deterministic `sha256:<hex>` digest over a map of relative paths to UTF-8 text. */
export function computeTreeDigest(files: Readonly<Record<string, string>>): ContentDigest {
  const hash = createHash("sha256");
  const keys = Object.keys(files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const key of keys) {
    const body = (files[key] ?? "").replace(/\r\n/g, "\n");
    hash.update(key, "utf8");
    hash.update("\0", "utf8");
    hash.update(String(Buffer.byteLength(body, "utf8")), "utf8");
    hash.update("\0", "utf8");
    hash.update(body, "utf8");
    hash.update("\n", "utf8");
  }
  return `sha256:${hash.digest("hex")}`;
}
