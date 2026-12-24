import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import worker from "../infra/releases-worker/worker.mjs";
import {
  acceptReleasePolicy,
  policyExpiry,
  ReleasePolicyConfig,
  releaseSettings,
  verifyReleasePolicy,
} from "../packages/core/src/release-policy.ts";
import { publishPolicy, signPolicy } from "./release-policy.mjs";

const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const key = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const input = {
  schema: 1,
  revision: 3,
  ttlHours: 24,
  disabled: [],
  rules: [
    { mobileSwipeBack: false },
    {
      platforms: ["ios"],
      channels: ["beta"],
      versions: ["1.1.1-beta.1"],
      percent: 10,
      mobileSwipeBack: true,
      swipeBackPercent: 45,
    },
  ],
};
const target = { platform: "ios", channel: "beta", version: "1.1.1-beta.1", bucket: 9 };

test("signed rules narrow by platform, channel, version and stable cohort, with global kill taking precedence", async () => {
  const { policy } = await verifyReleasePolicy(await signPolicy(input, keys.privateKey, key), key);
  assert.equal(releaseSettings(policy, target).swipeBackPercent, 45);
  assert.equal(releaseSettings(policy, target).mobileSwipeBack, true);
  for (const other of [{ platform: "web" }, { channel: "nightly" }, { bucket: 10 }, { version: "1.1.0" }])
    assert.equal(releaseSettings(policy, { ...target, ...other }).mobileSwipeBack, false);
  assert.equal(releaseSettings({ ...policy, disabled: ["mobileSwipeBack"] }, target).mobileSwipeBack, false);
  assert.deepEqual(releaseSettings(policy, target, policyExpiry(policy)), {
    mobileSwipeBack: true,
    swipeBackPercent: 36,
    hostPatch: null,
  });
});

test("Nightly patches must target Nightly alone, without changing Stable eligibility", async () => {
  const hostPatch = { version: "0.1.5-nightly.5401", sha256: ["a".repeat(64)] };
  for (const channels of [undefined, ["stable"], ["beta", "nightly"]]) {
    assert.throws(() => ReleasePolicyConfig.parse({ ...input, rules: [{ channels, hostPatch }] }));
  }
  const config = { ...input, rules: [{ channels: ["nightly"], hostPatch }] };
  const { policy } = await verifyReleasePolicy(await signPolicy(config, keys.privateKey, key), key);
  assert.equal(releaseSettings(policy, { ...target, channel: "stable" }).hostPatch, null);
  assert.deepEqual(releaseSettings(policy, { ...target, channel: "nightly" }).hostPatch, hostPatch);
});

test("unknown flags, commands, invalid percentages and unbounded configuration are rejected", () => {
  for (const rule of [
    { command: "no" },
    { mobileSwipeBack: true, permissionMode: "full" },
    { swipeBackPercent: 10 },
    { hostPatch: { version: "2.3.4", sha256: [] } },
    { percent: 101, mobileSwipeBack: false },
  ])
    assert.throws(() => ReleasePolicyConfig.parse({ ...input, rules: [rule] }));
});

test("reject tampering, missing pin, rollback, conflicting revision and expiry", async () => {
  const signed = await signPolicy(input, keys.privateKey, key);
  await assert.rejects(verifyReleasePolicy(signed, ""));
  await assert.rejects(verifyReleasePolicy({ ...signed, payload: `${signed.payload} ` }, key));
  const latest = await verifyReleasePolicy(signed, key);
  assert.equal(acceptReleasePolicy(latest, latest), latest);
  assert.throws(() => acceptReleasePolicy(latest, undefined, latest.policy.issuedAt - 1));
  assert.throws(() => acceptReleasePolicy(latest, undefined, policyExpiry(latest.policy)));
  for (const revision of [2, 3]) {
    const old = await signPolicy({ ...input, revision, rules: [] }, keys.privateKey, key);
    const previous = await verifyReleasePolicy(old, key);
    assert.throws(() => acceptReleasePolicy(previous, latest));
  }
});

test("manual distribution verifies the pin, updates only the policy key and never overwrites a newer revision", async (t) => {
  const kv = new Map();
  const env = { RELEASES_KV: kv };
  const request = new Request("https://releases.ramulus.dev/policy-v1.json");
  assert.equal((await worker.fetch(request, env)).status, 404);
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.ok(url.endsWith("/values/policy-v1.json"));
    if (options.method === "PUT") kv.set("policy-v1.json", options.body);
    return worker.fetch(request, env);
  });
  const options = { privateKey: keys.privateKey, token: "test", namespaceId: "test", accountId: "test" };
  await assert.rejects(publishPolicy(input, options, key));
  await publishPolicy({ ...input, revision: 1 }, options, key);
  await publishPolicy(input, options, key);
  await assert.rejects(publishPolicy(input, options, key));
  await assert.rejects(
    publishPolicy(
      { ...input, revision: 4 },
      { ...options, privateKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey },
      key,
    ),
  );
  const response = await worker.fetch(request, env);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal((await verifyReleasePolicy(await response.json(), key)).policy.revision, 3);
  assert.equal((await worker.fetch(new Request(request, { method: "HEAD" }), env)).body, null);
  assert.equal(kv.size, 1);
});
