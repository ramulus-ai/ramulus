import { z } from "zod";

// An offline, reviewed trust anchor. Never learn this key from the feed or a device preference.
// Set to the release team's base64 DER SPKI (P-256) before shipping policy-enabled clients.
export const RELEASE_POLICY_PUBLIC_KEY: string = "";
export const RELEASE_POLICY_MAX_BYTES = 64 * 1024;

const Channel = z.enum(["stable", "beta", "nightly"]);
const Platform = z.enum(["darwin", "win32", "linux", "ios", "android", "web"]);
const Version = z.string().regex(/^[0-9][0-9a-z.-]{0,49}$/);
const Patch = z.strictObject({
  version: z
    .string()
    .regex(/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-beta\.(0|[1-9]\d{0,8})|-nightly\.[1-9]\d{0,8})?$/),
  sha256: z
    .array(z.string().regex(/^[a-f0-9]{64}$/))
    .min(1)
    .max(8),
});
const Rule = z
  .strictObject({
    platforms: z.array(Platform).min(1).max(6).optional(),
    channels: z.array(Channel).min(1).max(3).optional(),
    versions: z.array(Version).min(1).max(100).optional(),
    percent: z.int().min(0).max(100).optional(),
    mobileSwipeBack: z.boolean().optional(),
    swipeBackPercent: z.int().min(25).max(60).optional(),
    hostPatch: Patch.nullable().optional(),
  })
  .refine(
    (rule) => rule.mobileSwipeBack !== undefined || rule.swipeBackPercent !== undefined || rule.hostPatch !== undefined,
  )
  .refine(
    (rule) =>
      !rule.hostPatch?.version.includes("-nightly.") || (rule.channels?.length === 1 && rule.channels[0] === "nightly"),
    "Nightly Host patches require an explicit Nightly-only rule",
  );

export const ReleasePolicyConfig = z.strictObject({
  schema: z.literal(1),
  revision: z.int().positive(),
  ttlHours: z
    .int()
    .min(1)
    .max(24 * 30),
  rules: z.array(Rule).max(100),
  disabled: z.array(z.enum(["mobileSwipeBack", "hostPatch"])).max(2),
});
const Policy = ReleasePolicyConfig.extend({ issuedAt: z.int().positive() });
export type ReleasePolicy = z.infer<typeof Policy>;
export interface ReleaseAudience {
  platform: z.infer<typeof Platform>;
  channel: z.infer<typeof Channel>;
  version: string;
  /** Local, stable percentile in [0, 100). Never sent to the publisher. */
  bucket: number;
}
export interface ReleaseSettings {
  mobileSwipeBack: boolean;
  swipeBackPercent: number;
  hostPatch: z.infer<typeof Patch> | null;
}
export const DEFAULT_RELEASE_SETTINGS: Readonly<ReleaseSettings> = {
  mobileSwipeBack: true,
  swipeBackPercent: 36,
  hostPatch: null,
};

export function policyExpiry(policy: ReleasePolicy) {
  return policy.issuedAt + policy.ttlHours * 3600_000;
}

export function releaseSettings(policy: ReleasePolicy, audience: ReleaseAudience, now = Date.now()): ReleaseSettings {
  const result = { ...DEFAULT_RELEASE_SETTINGS };
  if (policy.issuedAt > now || policyExpiry(policy) <= now || !(audience.bucket >= 0 && audience.bucket < 100))
    return result;
  for (const rule of policy.rules) {
    if (rule.platforms && !rule.platforms.includes(audience.platform)) continue;
    if (rule.channels && !rule.channels.includes(audience.channel)) continue;
    if (rule.versions && !rule.versions.includes(audience.version)) continue;
    if (audience.bucket >= (rule.percent ?? 100)) continue;
    if (rule.mobileSwipeBack !== undefined) result.mobileSwipeBack = rule.mobileSwipeBack;
    if (rule.swipeBackPercent !== undefined) result.swipeBackPercent = rule.swipeBackPercent;
    if (rule.hostPatch !== undefined) result.hostPatch = rule.hostPatch;
  }
  if (policy.disabled.includes("mobileSwipeBack")) result.mobileSwipeBack = false;
  if (policy.disabled.includes("hostPatch")) result.hostPatch = null;
  return result;
}

const Envelope = z.strictObject({ payload: z.string().max(48 * 1024), signature: z.string().length(88) });
function decode(encoded: string) {
  return Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
}
/** Verify exact signed bytes before parsing. An expired policy still establishes the replay floor. */
export async function verifyReleasePolicy(value: unknown, publicKey = RELEASE_POLICY_PUBLIC_KEY) {
  if (!publicKey) throw new Error("Release policy key unavailable");
  const envelope = Envelope.parse(value);
  const key = await crypto.subtle.importKey("spki", decode(publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, [
    "verify",
  ]);
  if (
    !(await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      decode(envelope.signature),
      new TextEncoder().encode(envelope.payload),
    ))
  )
    throw new Error("Invalid release policy signature");
  const policy = Policy.parse(JSON.parse(envelope.payload));
  return { policy, envelope };
}

export type VerifiedReleasePolicy = Awaited<ReturnType<typeof verifyReleasePolicy>>;
export function acceptReleasePolicy(next: VerifiedReleasePolicy, prior?: VerifiedReleasePolicy, now = Date.now()) {
  if (
    next.policy.issuedAt > now ||
    policyExpiry(next.policy) <= now ||
    (prior &&
      (next.policy.revision < prior.policy.revision ||
        (next.policy.revision === prior.policy.revision && next.envelope.payload !== prior.envelope.payload)))
  ) {
    throw new Error("Stale or conflicting release policy");
  }
  return next;
}
