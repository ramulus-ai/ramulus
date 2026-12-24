import { sign } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  RELEASE_POLICY_MAX_BYTES,
  RELEASE_POLICY_PUBLIC_KEY,
  ReleasePolicyConfig,
  verifyReleasePolicy,
} from "../packages/core/src/release-policy.ts";
import { putKvValue } from "./release-cloudflare.mjs";

const key = "policy-v1.json";

export async function signPolicy(input, privateKey, publicKey = RELEASE_POLICY_PUBLIC_KEY) {
  const payload = JSON.stringify({ ...ReleasePolicyConfig.parse(input), issuedAt: Date.now() });
  const signature = sign("sha256", Buffer.from(payload), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString(
    "base64",
  );
  const envelope = { payload, signature };
  await verifyReleasePolicy(envelope, publicKey);
  if (Buffer.byteLength(JSON.stringify(envelope)) > RELEASE_POLICY_MAX_BYTES)
    throw Error("Policy exceeds client limit");
  return envelope;
}

export async function publishPolicy(
  config,
  { accountId, namespaceId, token, privateKey },
  publicKey = RELEASE_POLICY_PUBLIC_KEY,
) {
  if (!accountId || !namespaceId || !token || !privateKey || !publicKey)
    throw Error("Policy signing and KV configuration required");
  const envelope = await signPolicy(config, privateKey, publicKey);
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}/values/${key}`;
  const response = await fetch(endpoint, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (response.ok) {
    const previous = await verifyReleasePolicy(await response.json(), publicKey);
    if (previous.policy.revision >= config.revision) throw Error("Increase the policy revision, including on rollback");
  } else if (response.status !== 404 || config.revision !== 1) {
    throw Error("Cannot establish current policy revision");
  }
  await putKvValue({ accountId, namespaceId, token, key, value: JSON.stringify(envelope) });
}

if (import.meta.main) {
  const config = ReleasePolicyConfig.parse(
    JSON.parse(readFileSync(new URL("../infra/releases-worker/policy-v1.json", import.meta.url), "utf8")),
  );
  if (process.argv[2] === "publish") {
    await publishPolicy(config, {
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
      namespaceId: process.env.CLOUDFLARE_RELEASES_KV_NAMESPACE_ID,
      token: process.env.CLOUDFLARE_API_TOKEN,
      privateKey: process.env.RELEASE_POLICY_PRIVATE_KEY,
    });
    console.log("Published release policy revision", config.revision);
  } else {
    console.log("Validated release policy revision", config.revision);
  }
}
