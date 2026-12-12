// RFC 8410 Ed25519 SPKI verification and ephemeral key signing backed by `@libp2p/crypto`
// (pure-JS `@noble/curves` fallback when WebCrypto `crypto.subtle` is absent on non-secure LAN HTTP
// origins or lacks Ed25519 on older Android System WebViews / browsers).
import { generateKeyPair, publicKeyFromRaw } from "@libp2p/crypto/keys";

const ED25519_SPKI_PREFIX = new Uint8Array([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);
const ED25519_RAW_PUBLIC_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
const ED25519_SPKI_BYTES = ED25519_SPKI_PREFIX.length + ED25519_RAW_PUBLIC_KEY_BYTES;

/** Validates a 44-byte RFC 8410 Ed25519 SPKI key and returns a fresh 32-byte raw public key buffer. */
export function unwrapEd25519Spki(spki: Uint8Array): Uint8Array<ArrayBuffer> {
  if (spki.byteLength !== ED25519_SPKI_BYTES) {
    throw new TypeError("Invalid Ed25519 SPKI public key length");
  }
  for (let i = 0; i < ED25519_SPKI_PREFIX.length; i += 1) {
    if (spki[i] !== ED25519_SPKI_PREFIX[i]) {
      throw new TypeError("Invalid Ed25519 SPKI prefix");
    }
  }
  return new Uint8Array(spki.subarray(ED25519_SPKI_PREFIX.length));
}

/** Wraps a 32-byte raw Ed25519 public key into standard 44-byte RFC 8410 SPKI DER bytes. */
export function wrapEd25519Spki(rawPublicKey: Uint8Array): Uint8Array<ArrayBuffer> {
  if (rawPublicKey.byteLength !== ED25519_RAW_PUBLIC_KEY_BYTES) {
    throw new TypeError("Invalid raw Ed25519 public key length");
  }
  const out = new Uint8Array(ED25519_SPKI_BYTES);
  out.set(ED25519_SPKI_PREFIX, 0);
  out.set(rawPublicKey, ED25519_SPKI_PREFIX.length);
  return out;
}

/** Verifies an Ed25519 signature against a 44-byte SPKI public key without requiring WebCrypto Ed25519. */
export async function verifyEd25519Spki(
  spki: Uint8Array,
  signature: Uint8Array,
  payload: Uint8Array,
): Promise<boolean> {
  if (signature.byteLength !== ED25519_SIGNATURE_BYTES) return false;
  try {
    const key = publicKeyFromRaw(unwrapEd25519Spki(spki));
    if (key.type !== "Ed25519") return false;
    return await key.verify(payload, signature);
  } catch {
    return false;
  }
}

/** Generates an ephemeral Ed25519 key pair, exports its 44-byte SPKI public key, and signs a payload. */
export async function generateAndSignEd25519Spki(
  buildPayload: (publicKeySpki: Uint8Array<ArrayBuffer>) => Uint8Array,
): Promise<{ publicKeySpki: Uint8Array<ArrayBuffer>; signature: Uint8Array<ArrayBuffer> }> {
  const key = await generateKeyPair("Ed25519");
  const publicKeySpki = wrapEd25519Spki(key.publicKey.raw);
  const sig = await key.sign(buildPayload(publicKeySpki));
  return { publicKeySpki, signature: new Uint8Array(sig) };
}
