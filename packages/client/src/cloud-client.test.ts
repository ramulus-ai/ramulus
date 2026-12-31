import {
  type CloudBindRequest,
  type CloudHostDirectoryEntry,
  cloudClaimProofPayload,
  cloudClaimRefusalPayload,
  type DeviceGrant,
  HostAccessRoutes,
  hostProofPayload,
  type PendingCloudClaim,
  type RemoteHostBinding,
} from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { createCloudClient } from "./cloud-client.ts";
import { createHostClient } from "./host-client.ts";
import { CloudClaimNotIssuedError, type CloudClaimStorage, claimCloudHost, type RouteFetch } from "./remote-host.ts";

function toB64Url(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromB64Url(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

describe("createCloudClient & claimCloudHost", () => {
  it.each([undefined, "nightly"] as const)(
    "keeps every vault operation and usage query in the %s scope on unsupported servers",
    async (distribution) => {
      const seen: string[] = [];
      const client = createCloudClient({
        ...(distribution ? { distribution } : {}),
        fetch: async (input, init) => {
          seen.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
          return Response.json({ error: { code: "not_found", message: "Unsupported API" } }, { status: 404 });
        },
      });
      const token = "local-fixture";
      const operations = [
        client.getSyncVault(token),
        client.putSyncVault(token, { kdfSalt: "salt", kdfIterations: 310000, keyCheck: "check" }),
        client.pullSync(token, { namespace: "preferences" }),
        client.pushSync(token, [], undefined, 1),
        client.clearSync(token, true, undefined, 1),
        client.startVaultHandoff(token, "{}"),
        client.lookupVaultHandoff(token, "000000"),
        client.approveVaultHandoff(token, "000000", "sealed"),
        client.pollVaultHandoff(token, "device"),
        client.getBillingStatus(token),
      ];
      for (const result of await Promise.allSettled(operations)) expect(result.status).toBe("rejected");
      const base = distribution ? "/v1/nightly" : "/v1";
      expect(seen).toEqual(
        [
          "GET /sync/vault",
          "PUT /sync/vault",
          "GET /sync/pull",
          "POST /sync/push",
          "DELETE /sync",
          "POST /sync/handoff/start",
          "POST /sync/handoff/lookup",
          "POST /sync/handoff/approve",
          "GET /sync/handoff/device",
          "GET /billing/status",
        ].map((route) => route.replace("/", `${base}/`)),
      );
    },
  );

  it("prepares PKCE S256 OAuth URLs, exchanges codes, verifies Email OTP, handles Device Flow, and deletes account", async () => {
    const now = Date.now();
    const user = {
      id: "u_test_1",
      email: "dev@ramulus.dev",
      emailVerified: true,
      displayName: "Dev",
      avatarUrl: null,
      plan: "free" as const,
      createdAt: now,
    };
    const entitlements = {
      accountId: user.id,
      plan: "free" as const,
      relayTier: "free" as const,
      relayDailyFrameLimit: 40_000,
      maxOnlineHosts: 3,
      computerLiveRelay: false,
      largeMediaRelay: false,
      cloudSync: false,
      issuedAt: now,
      expiresAt: now + 86_400_000,
      offlineGraceMs: 7 * 86_400_000,
    };
    const session = {
      accessToken: "eyJ0eXAiOiJKV1QiLCJhbGciOiJFZERTQSJ9.payload.sig",
      refreshToken: "rmr_refresh_token_1234567890",
      expiresAt: now + 900_000,
      user,
      entitlements,
      entitlementsJwt: "eyJ0eXAiOiJKV1QiLCJhbGciOiJFZERTQSJ9.entitlements.sig",
    };

    let sawDeleteConfirm = false;
    let devicePollCount = 0;

    const client = createCloudClient({
      controlPlaneUrl: "https://api.ramulus.app",
      fetch: async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === "/v1/auth/providers") {
          return new Response(
            JSON.stringify({
              controlPlaneUrl: "https://api.ramulus.app",
              relayUrl: "wss://relay.ramulus.app",
              providers: { github: true, google: true, email: true },
              legal: { privacyUrl: "https://ramulus.dev/privacy", termsUrl: "https://ramulus.dev/terms" },
            }),
            { status: 200 },
          );
        }
        if (url.pathname === "/v1/auth/token") {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          expect(body.grant_type).toBe("authorization_code");
          expect(typeof body.code_verifier).toBe("string");
          return new Response(JSON.stringify(session), { status: 200 });
        }
        if (url.pathname === "/v1/auth/email/start") {
          return new Response(
            JSON.stringify({
              challengeId: "otp_123",
              email: "dev@ramulus.dev",
              expiresAt: now + 600_000,
              cooldownSec: 45,
            }),
            { status: 200 },
          );
        }
        if (url.pathname === "/v1/auth/email/verify") {
          return new Response(JSON.stringify(session), { status: 200 });
        }
        if (url.pathname === "/v1/auth/device/poll") {
          devicePollCount += 1;
          if (devicePollCount === 1) {
            return new Response(JSON.stringify({ status: "pending" }), { status: 202 });
          }
          return new Response(JSON.stringify({ status: "approved", ...session }), { status: 200 });
        }
        if (url.pathname === "/v1/account" && init?.method === "DELETE") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { confirm?: string };
          sawDeleteConfirm = body.confirm === "DELETE";
          return new Response(JSON.stringify({ ok: true, deletedAccountId: user.id }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: { code: "not_found", message: url.pathname } }), { status: 404 });
      },
    });

    const providers = await client.getProviders();
    expect(providers.providers).toEqual({ github: true, google: true, email: true });

    const pkce = await client.prepareOAuthPkce("github", "https://ramulus.app/auth/callback", "web");
    const parsedAuth = new URL(pkce.authorizeUrl);
    expect(parsedAuth.pathname).toBe("/v1/auth/oauth/github/start");
    expect(parsedAuth.searchParams.get("code_challenge_method")).toBe("S256");
    expect(parsedAuth.searchParams.get("code_challenge")).toBe(pkce.codeChallenge);
    expect(parsedAuth.searchParams.get("state")).toBe(pkce.state);

    const exchanged = await client.exchangeOAuthCode({
      code: "rmc_code_1",
      codeVerifier: pkce.codeVerifier,
      redirectUri: pkce.redirectUri,
    });
    expect(exchanged.user.email).toBe("dev@ramulus.dev");

    const otpStart = await client.startEmailOtp("dev@ramulus.dev");
    expect(otpStart.challengeId).toBe("otp_123");
    const otpSession = await client.verifyEmailOtp({
      challengeId: otpStart.challengeId,
      email: "dev@ramulus.dev",
      code: "123456",
    });
    expect(otpSession.user.id).toBe(user.id);

    const firstPoll = await client.pollDeviceAuth("rmd_123");
    expect(firstPoll.status).toBe("pending");
    const secondPoll = await client.pollDeviceAuth("rmd_123");
    expect(secondPoll.status).toBe("approved");

    const del = await client.deleteAccount(session.accessToken);
    expect(del.ok).toBe(true);
    expect(sawDeleteConfirm).toBe(true);
  });

  it("requires a reviewed binding before sending Cloud writes, even with a legacy JavaScript caller", async () => {
    const requests: unknown[] = [];
    const client = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      fetch: async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return Response.json({ added: [], skipped: [], failed: [], totalEligible: 0 });
      },
    });
    // @ts-expect-error A legacy payload without a reviewed binding cannot be delegated.
    await expect(client.bindCloudAccount!({} as CloudBindRequest)).rejects.toMatchObject({
      code: "cloud_binding_required",
    });
    // @ts-expect-error A missing binding must fail before an older Host can ignore the guard.
    await expect(client.unbindCloudAccount!()).rejects.toMatchObject({ code: "cloud_binding_required" });
    // @ts-expect-error Cloud Mesh mutations also require a reviewed binding.
    await expect(client.setCloudMeshOptIn!(true)).rejects.toMatchObject({ code: "cloud_binding_required" });
    // @ts-expect-error A legacy mesh sync cannot silently acquire the current binding.
    await expect(client.syncCloudMeshPeers!()).rejects.toMatchObject({ code: "cloud_binding_required" });
    expect(requests).toHaveLength(0);
    const expectedBinding = {
      hostId: "host",
      dataEpoch: "epoch",
      revision: "r1",
      accountId: "u",
      controlPlaneUrl: "https://example.invalid",
    };
    await client.syncCloudMeshPeers!(undefined, expectedBinding);
    expect(requests).toEqual([{ expectedBinding }]);
  });

  it("requires durable pairing storage in types and before any runtime probe", async () => {
    let probes = 0;
    const route: RouteFetch = () => {
      probes++;
      throw new Error("unexpected probe");
    };
    const entry = {} as CloudHostDirectoryEntry;
    // @ts-expect-error The legacy three-argument SDK call lacks durable storage.
    await expect(claimCloudHost(entry, "fixture", "Device")).rejects.toMatchObject({
      code: "cloud_claim_storage_required",
    });
    // @ts-expect-error A custom transport and signal do not provide durable storage.
    await expect(claimCloudHost(entry, "fixture", "Device", route, undefined)).rejects.toMatchObject({
      code: "cloud_claim_storage_required",
    });
    expect(probes).toBe(0);
  });

  it("ends only unissued Cloud pairings and recovers the original device after response loss", async () => {
    const hostPair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
    const hostPublicKey = toB64Url(
      new Uint8Array((await crypto.subtle.exportKey("spki", hostPair.publicKey)) as ArrayBuffer),
    );
    const hostId = "host_studio_1";
    const dataEpoch = "epoch_1";
    let verifiedClaimProof = false;

    const entry: CloudHostDirectoryEntry = {
      hostId,
      hostPublicKey,
      dataEpoch,
      name: "Studio Mac",
      platform: "darwin",
      version: "0.1.0",
      routes: [{ kind: "lan", origin: "http://192.168.1.99:4317" }],
      relayEdge: null,
      online: true,
      lastSeenAt: Date.now(),
      boundAt: Date.now(),
    };
    let requests = 0;
    let checks = 0;
    let pending: PendingCloudClaim[] = [];
    let hosts: { binding: RemoteHostBinding }[] = [];
    let grant: DeviceGrant | undefined;
    let issuedToken = "";
    let refused = false;
    let denyBeforeIssuing = true;
    let refusal = "";
    let allowSave = false;
    const accessToken = "synthetic-cloud-access-token";
    const transport: RouteFetch = () => async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === HostAccessRoutes.proof) {
        const nonce = url.searchParams.get("nonce") ?? "";
        const identity = { hostId, dataEpoch, instanceId: "inst_1", publicKey: hostPublicKey };
        const sigBytes = await crypto.subtle.sign("Ed25519", hostPair.privateKey, hostProofPayload(identity, nonce));
        const signature = toB64Url(new Uint8Array(sigBytes));
        return new Response(JSON.stringify({ ...identity, nonce, signature }), { status: 200 });
      }
      if (url.pathname === HostAccessRoutes.sessionGrant) {
        checks++;
        expect(new Headers(init?.headers).get("authorization")).toBe(`Ramulus-Device ${issuedToken}`);
        return refused ? new Response(null, { status: 401 }) : Response.json(grant);
      }
      if (url.pathname === HostAccessRoutes.cloudClaim) {
        requests++;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          accessToken: string;
          name: string;
          devicePublicKey: string;
          deviceToken: string;
          proof: string;
        };
        const devPub = await crypto.subtle.importKey("spki", fromB64Url(body.devicePublicKey), "Ed25519", false, [
          "verify",
        ]);
        verifiedClaimProof = await crypto.subtle.verify(
          "Ed25519",
          devPub,
          fromB64Url(body.proof),
          cloudClaimProofPayload(hostId, body),
        );
        expect(pending).toHaveLength(1);
        expect(pending[0]).toMatchObject({
          hostId,
          phase: "submitted",
          devicePublicKey: body.devicePublicKey,
          name: body.name,
          deviceToken: body.deviceToken,
        });
        expect(JSON.stringify(pending)).not.toContain(accessToken);
        if (denyBeforeIssuing) {
          const code = "cloud_token_expired";
          refusal = toB64Url(
            new Uint8Array(
              await crypto.subtle.sign(
                "Ed25519",
                hostPair.privateKey,
                cloudClaimRefusalPayload(hostId, dataEpoch, body, code),
              ),
            ),
          );
          return Response.json({ error: { code, detail: { refusal } } }, { status: 401 });
        }
        issuedToken = body.deviceToken;
        grant = {
          origin: "cloud",
          id: "grant_cloud_1",
          name: body.name,
          devicePublicKey: body.devicePublicKey,
          scope: "full",
          workspaceIds: [],
          capabilities: ["read", "operate", "dispatch", "admin"],
          paths: ["lan"],
          expiresAt: Date.now() + 86_400_000,
          revokedAt: null,
        };
        throw new TypeError("Device issued, response lost");
      }
      return new Response("not found", { status: 404 });
    };
    function storage(): CloudClaimStorage {
      return {
        owner: { accountId: "u-fixture", controlPlaneUrl: "https://example.invalid", assertCurrent() {} },
        read: async () => structuredClone({ hosts, pendingCloudClaims: pending }),
        update: async (change) => {
          pending = change(pending);
        },
        commit: async (binding) => {
          if (!allowSave) throw new Error("quota exceeded");
          hosts = [{ binding }];
        },
      };
    }
    const connect = (store: CloudClaimStorage = storage(), name = "Safari on iPhone") =>
      claimCloudHost(entry, accessToken, name, transport, undefined, store);
    await expect(
      connect({
        ...storage(),
        update: async () => {
          throw new Error("no storage");
        },
      }),
    ).rejects.toThrow("no storage");
    await expect(connect({ ...storage(), update: async () => {} })).rejects.toMatchObject({
      code: "cloud_claim_changed",
    });
    const unissued = async () => {
      try {
        await connect(storage());
      } catch (error) {
        if (error instanceof CloudClaimNotIssuedError) return error;
        throw error;
      }
      throw new Error("Expected an unissued pairing");
    };
    // Crash immediately after durable preparation. A new SDK instance may
    // explicitly end this operation, even while the route is unavailable.
    await expect(
      connect({
        ...storage(),
        update: async (change) => {
          pending = change(pending);
          throw new Error("interrupted after pre-save");
        },
      }),
    ).rejects.toThrow("interrupted after pre-save");
    const interrupted = await unissued();
    expect(interrupted.reason).toBe("prepared");
    expect(requests).toBe(0);
    expect(checks).toBe(0);
    const prepared = structuredClone(pending);
    pending = pending.map((item) => ({ ...item, phase: "submitted" }));
    await expect(interrupted.end()).rejects.toMatchObject({ code: "cloud_claim_changed" });
    pending = prepared;
    await (await unissued()).end();
    expect(pending).toHaveLength(0);
    let writes = 0;
    await expect(
      connect({
        ...storage(),
        update: async (change) => {
          pending = change(pending);
          if (++writes === 2) throw new Error("registry acknowledged too late");
        },
      }),
    ).rejects.toMatchObject({ reason: "prepared" });
    expect(requests).toBe(0);
    expect(pending[0]?.phase).toBe("prepared");
    await (await unissued()).end();
    expect(pending).toHaveLength(0);
    const denial = await unissued();
    expect(denial.reason).toBe("not_issued");
    expect(pending[0]?.phase).toBe("not_issued");
    expect(JSON.stringify(denial)).not.toContain(accessToken);
    expect(JSON.stringify(pending)).not.toContain(refusal);
    const denied = structuredClone(pending);
    const afterRestart = await unissued();
    expect(pending).toEqual(denied);
    expect(requests).toBe(1);
    expect(checks).toBe(0);
    await afterRestart.end();
    expect(pending).toHaveLength(0);
    expect(requests).toBe(1);
    denyBeforeIssuing = false;
    await expect(connect()).rejects.toMatchObject({ code: "cloud_claim_pending" });
    await expect(denial.end()).rejects.toMatchObject({ code: "cloud_claim_changed" });
    const original = structuredClone(pending);
    expect(original[0]?.phase).toBe("submitted");
    expect(original[0]?.deviceToken).not.toBe(denied[0]?.deviceToken);
    expect(requests).toBe(2);
    await expect(connect(storage(), "Different name")).rejects.toMatchObject({ code: "cloud_claim_pending" });
    expect(pending).toEqual(original);
    expect(hosts).toHaveLength(0);
    allowSave = true;
    refused = true;
    await expect(connect()).rejects.toMatchObject({ code: "cloud_claim_pending" });
    pending = pending.map(({ phase: _legacy, ...rest }) => rest);
    await expect(connect()).rejects.toMatchObject({ code: "cloud_claim_pending" });
    expect(requests).toBe(2);
    pending = structuredClone(original);
    refused = false;
    if (!grant) throw new Error("Missing synthetic grant");
    const approved: DeviceGrant = grant;
    for (const change of [{ revokedAt: Date.now() }, { expiresAt: 1 }, { devicePublicKey: "x".repeat(43) }]) {
      grant = { ...approved, ...change };
      await expect(connect()).rejects.toMatchObject({
        code: "devicePublicKey" in change ? "cloud_claim_changed" : "cloud_claim_inactive",
      });
      expect(pending).toEqual(original);
    }
    grant = approved;
    await expect(connect({ ...storage(), commit: async () => {} })).rejects.toMatchObject({
      code: "cloud_claim_changed",
    });
    expect(pending).toEqual(original);
    await expect(
      connect({
        ...storage(),
        commit: async (binding) => {
          hosts = [{ binding: { ...binding, grant: { ...binding.grant, name: "Unrelated" } } }];
        },
      }),
    ).rejects.toMatchObject({ code: "cloud_claim_changed" });
    expect(pending).toEqual(original);
    const binding = await connect(storage(), "Renamed device");
    expect(pending).toHaveLength(0);
    expect(binding.grant.name).toBe("Safari on iPhone");
    expect(binding.token).toBe(issuedToken);
    expect(await connect()).toEqual(binding);
    refused = true;
    await expect(connect()).rejects.toMatchObject({ code: "cloud_claim_pending" });
    expect(checks).toBe(11);
    expect(requests).toBe(2);
    const { origin: _origin, ...legacyGrant } = binding.grant;
    hosts = [{ binding: { ...binding, grant: legacyGrant } }];
    await expect(connect()).rejects.toMatchObject({ code: "cloud_claim_changed" });
    expect(requests).toBe(2);
    // A refusal for an older attempt, or an unsigned error from a legacy Host,
    // cannot clear a submitted operation. Recovery only queries its grant.
    hosts = [];
    for (const detail of [{ refusal }, {}]) {
      pending = [];
      const oldHost: RouteFetch = (route, id) => async (input, init) => {
        if (String(input).endsWith(HostAccessRoutes.cloudClaim)) {
          return Response.json({ error: { code: "cloud_token_expired", detail } }, { status: 401 });
        }
        return transport(route, id)(input, init);
      };
      await expect(claimCloudHost(entry, accessToken, "Other", oldHost, undefined, storage())).rejects.toMatchObject({
        code: "cloud_claim_pending",
      });
      expect(pending[0]?.phase).toBe("submitted");
    }
    expect(verifiedClaimProof).toBe(true);
    expect(binding.hostId).toBe(hostId);
    expect(binding.name).toBe("Studio Mac");
    expect(binding.grant.scope).toBe("full");
    expect(binding.routes).toEqual([{ kind: "lan", origin: "http://192.168.1.99:4317" }]);
  });

  it("reads billing plans/status and parses structured 429 rate_limited & 403 plan_limit_exceeded errors", async () => {
    const now = Date.now();
    const client = createCloudClient({
      controlPlaneUrl: "https://api.ramulus.app",
      fetch: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === "/v1/billing/plans") {
          return new Response(
            JSON.stringify({
              billingLive: false,
              provider: null,
              currency: "USD",
              mainland: { currency: "CNY", billing: "prepaid_month", hostsIncluded: false, minimumTeamSeats: 2 },
              provisional: true,
              availability: "coming_soon",
              plans: [
                {
                  plan: "free",
                  relayTier: "free",
                  relayDailyFrameLimit: 15_000,
                  maxOnlineHosts: 2,
                  computerLiveRelay: false,
                  largeMediaRelay: false,
                  emailTaskDigest: false,
                  cloudSync: true,
                  maxSyncRecords: 150,
                  maxSyncBytes: 2_097_152,
                  maxActiveShares: 10,
                  maxShareTtlDays: 7,
                  pushDailyLimit: 50,
                  apiRpm: 60,
                  peerMesh: true,
                  monthlyPriceUsd: 0,
                  monthlyPriceCny: 0,
                  yearlyPriceUsd: 0,
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.pathname === "/v1/billing/status") {
          return new Response(
            JSON.stringify({
              billingLive: false,
              provider: null,
              checkoutAvailable: false,
              portalAvailable: false,
              subscription: {
                plan: "free",
                status: "free",
                provider: null,
                billingInterval: null,
                currentPeriodEnd: null,
                cancelAtPeriodEnd: false,
                trialEndsAt: null,
              },
              entitlements: {
                accountId: "u_1",
                plan: "free",
                relayTier: "free",
                relayDailyFrameLimit: 15_000,
                maxOnlineHosts: 2,
                computerLiveRelay: false,
                largeMediaRelay: false,
                emailTaskDigest: false,
                cloudSync: true,
                maxSyncRecords: 150,
                maxSyncBytes: 2_097_152,
                maxActiveShares: 10,
                maxShareTtlDays: 7,
                pushDailyLimit: 50,
                apiRpm: 60,
                peerMesh: true,
                issuedAt: now,
                expiresAt: now + 86_400_000,
                offlineGraceMs: 604_800_000,
              },
              entitlementsJwt: "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ1XzEifQ.sig",
              usage: { boundHosts: 1, syncRecords: 4, syncBytes: 4096, activeShares: 0 },
            }),
            { status: 200 },
          );
        }
        if (url.pathname === "/v1/billing/checkout") {
          return new Response(
            JSON.stringify({
              error: {
                code: "plan_limit_exceeded",
                message: "Limit reached",
                resource: "hosts",
                limit: 2,
                current: 2,
                upgradeSuggested: true,
              },
            }),
            { status: 403 },
          );
        }
        return new Response(
          JSON.stringify({ error: { code: "rate_limited", message: "Slow down", retryAfterSec: 12 } }),
          { status: 429, headers: { "retry-after": "12" } },
        );
      },
    });

    const catalog = await client.getBillingPlans();
    expect(catalog.billingLive).toBe(false);
    expect(catalog.mainland?.hostsIncluded).toBe(false);
    expect(catalog.plans[0]?.monthlyPriceCny).toBe(0);
    expect(catalog.provisional).toBe(true);
    expect(catalog.availability).toBe("coming_soon");
    expect(catalog.plans[0]?.maxSyncRecords).toBe(150);

    const status = await client.getBillingStatus("tok");
    expect(status.usage.boundHosts).toBe(1);
    expect(status.entitlements.maxActiveShares).toBe(10);

    await expect(client.createBillingCheckout("tok", { plan: "pro", interval: "month" })).rejects.toMatchObject({
      status: 403,
      code: "plan_limit_exceeded",
      resource: "hosts",
      limit: 2,
      upgradeSuggested: true,
    });
    await expect(client.createBillingPortal("tok")).rejects.toMatchObject({
      status: 429,
      code: "rate_limited",
      retryAfterSec: 12,
    });
  });

  it("handles Cloud Sandbox Host availability fallback (404 -> coming_soon) and live CRUD lifecycle", async () => {
    const now = Date.now();
    // 1. Pre-launch Control Plane returning 404 degrades gracefully to coming_soon
    const preLaunchClient = createCloudClient({
      controlPlaneUrl: "https://api.ramulus.app",
      fetch: async () =>
        new Response(JSON.stringify({ error: { code: "not_found", message: "Not found" } }), { status: 404 }),
    });
    const availFallback = await preLaunchClient.getSandboxAvailability();
    expect(availFallback).toEqual({
      available: false,
      reason: "coming_soon",
      waitlistUrl: "https://ramulus.dev/pricing/#pricing-waitlist",
    });
    expect(await preLaunchClient.listSandboxes("tok")).toEqual([]);

    // 2. Live Control Plane returning availability, create, list, stop
    const sandbox = {
      sandboxId: "sb_live_1",
      hostId: "host-sb-live-1",
      name: "Cloud Sandbox",
      status: "running" as const,
      region: "us" as const,
      template: "starter" as const,
      createdAt: now,
      expiresAt: now + 3_600_000,
      hostEntry: {
        hostId: "host-sb-live-1",
        hostPublicKey: "K".repeat(43),
        dataEpoch: "epoch-sb-live-1",
        name: "Cloud Sandbox",
        platform: "linux",
        version: "1.0.0",
        routes: [{ kind: "relay" as const, origin: "wss://relay.ramulus.app", hostPublicKey: "K".repeat(43) }],
        relayEdge: "us-west",
        online: true,
        managedKind: "cloud_sandbox" as const,
        lastSeenAt: now,
        boundAt: now,
      },
    };
    const liveClient = createCloudClient({
      controlPlaneUrl: "https://api.ramulus.app",
      fetch: async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === "/v1/sandboxes/availability") {
          return new Response(
            JSON.stringify({
              available: true,
              regions: ["auto", "us"],
              templates: ["starter", "node"],
              activeSandboxes: [sandbox],
            }),
            { status: 200 },
          );
        }
        if (url.pathname === "/v1/sandboxes" && (!init?.method || init.method === "GET")) {
          return new Response(JSON.stringify({ sandboxes: [sandbox] }), { status: 200 });
        }
        if (url.pathname === "/v1/sandboxes" && init?.method === "POST") {
          return new Response(JSON.stringify(sandbox), { status: 201 });
        }
        if (url.pathname === "/v1/sandboxes/sb_live_1" && init?.method === "DELETE") {
          return new Response(JSON.stringify({ ok: true, sandboxId: "sb_live_1" }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: { code: "not_found", message: url.pathname } }), { status: 404 });
      },
    });

    const avail = await liveClient.getSandboxAvailability("tok");
    expect(avail.available).toBe(true);
    expect(avail.activeSandboxes).toHaveLength(1);
    expect(avail.activeSandboxes?.[0]?.hostEntry?.managedKind).toBe("cloud_sandbox");

    const listed = await liveClient.listSandboxes("tok");
    expect(listed[0]?.sandboxId).toBe("sb_live_1");

    const created = await liveClient.createSandbox("tok", { region: "us", template: "starter" });
    expect(created.hostId).toBe("host-sb-live-1");

    const stopped = await liveClient.stopSandbox("tok", "sb_live_1");
    expect(stopped).toEqual({ ok: true, sandboxId: "sb_live_1" });
  });

  it("supports sandbox lifecycle (get/wake/sleep/destroy), checkpoints, previews, project resources, and 404/501 graceful fallbacks", async () => {
    const now = Date.now();
    // 1. Pre-launch 404/501 graceful fallbacks on read/list methods
    const fallbackClient = createCloudClient({
      controlPlaneUrl: "https://api.ramulus.app",
      fetch: async () =>
        new Response(JSON.stringify({ error: { code: "not_implemented", message: "Not yet enabled" } }), {
          status: 501,
        }),
    });
    expect(await fallbackClient.getSandbox("tok", "sb_1")).toBeNull();
    expect(await fallbackClient.listSandboxCheckpoints("tok", "sb_1")).toEqual([]);
    expect(await fallbackClient.listSandboxPreviews("tok", "sb_1")).toEqual([]);
    expect(await fallbackClient.listProjectCloudResources("tok", "proj_1")).toEqual([]);

    // 2. Live endpoints
    const baseSandbox = {
      sandboxId: "sb_hib_1",
      hostId: "host-sb-hib-1",
      name: "Hibernating Sandbox",
      status: "running" as const,
      region: "us" as const,
      template: "fullstack" as const,
      size: "m" as const,
      mode: "hibernating" as const,
      orgId: "org_1",
      projectId: "proj_1",
      networkPolicy: "restricted" as const,
      checkpointsCount: 1,
      lastActiveAt: now,
      idleTimeoutSec: 900,
      previewUrls: [{ port: 3000, url: "https://3000-sb.ramulus.app", label: "Web", shareable: true }],
      usage: { activeMinutesMonth: 42, activeMinutesQuota: 600, diskUsedBytes: 1024, diskLimitBytes: 10_000_000 },
      createdAt: now,
      expiresAt: null,
    };
    const checkpoint = {
      checkpointId: "cp_1",
      sandboxId: "sb_hib_1",
      label: "Before refactor",
      sizeBytes: 4096,
      createdAt: now,
      status: "ready" as const,
    };
    const preview = {
      port: 5173,
      url: "https://5173-sb.ramulus.app",
      label: "Vite",
      shareable: true,
      expiresAt: now + 3_600_000,
    };
    const resource = {
      id: "res_gw_1",
      kind: "gateway" as const,
      name: "AI Gateway",
      status: "ready",
      consoleUrl: "https://ramulus.app/cloud/gateway",
      endpointUrl: "https://gw.ramulus.app/v1",
      updatedAt: now,
    };

    const client = createCloudClient({
      controlPlaneUrl: "https://api.ramulus.app",
      fetch: async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === "/v1/sandboxes/sb_hib_1" && (!init?.method || init.method === "GET")) {
          return new Response(JSON.stringify(baseSandbox), { status: 200 });
        }
        if (url.pathname === "/v1/sandboxes/sb_hib_1/sleep" && init?.method === "POST") {
          return new Response(JSON.stringify({ ...baseSandbox, status: "sleeping" }), { status: 200 });
        }
        if (url.pathname === "/v1/sandboxes/sb_hib_1/wake" && init?.method === "POST") {
          return new Response(JSON.stringify({ ...baseSandbox, status: "running" }), { status: 200 });
        }
        if (
          url.pathname === "/v1/sandboxes/sb_hib_1" &&
          url.searchParams.get("destroy") === "1" &&
          init?.method === "DELETE"
        ) {
          return new Response(JSON.stringify({ ok: true, sandboxId: "sb_hib_1" }), { status: 200 });
        }
        if (url.pathname === "/v1/sandboxes/sb_hib_1/checkpoints" && (!init?.method || init.method === "GET")) {
          return new Response(JSON.stringify({ checkpoints: [checkpoint] }), { status: 200 });
        }
        if (url.pathname === "/v1/sandboxes/sb_hib_1/checkpoints" && init?.method === "POST") {
          return new Response(JSON.stringify(checkpoint), { status: 201 });
        }
        if (url.pathname === "/v1/sandboxes/sb_hib_1/checkpoints/cp_1/restore" && init?.method === "POST") {
          return new Response(JSON.stringify(baseSandbox), { status: 200 });
        }
        if (url.pathname === "/v1/sandboxes/sb_hib_1/previews" && (!init?.method || init.method === "GET")) {
          return new Response(JSON.stringify({ previews: [preview] }), { status: 200 });
        }
        if (url.pathname === "/v1/sandboxes/sb_hib_1/previews" && init?.method === "POST") {
          return new Response(JSON.stringify(preview), { status: 201 });
        }
        if (url.pathname === "/v1/projects/proj_1/resources" && (!init?.method || init.method === "GET")) {
          return new Response(JSON.stringify({ resources: [resource] }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: { code: "not_found", message: url.pathname } }), { status: 404 });
      },
    });

    const fetched = await client.getSandbox("tok", "sb_hib_1");
    expect(fetched?.mode).toBe("hibernating");
    expect(fetched?.size).toBe("m");
    expect(fetched?.previewUrls?.[0]?.port).toBe(3000);

    const slept = await client.sleepSandbox("tok", "sb_hib_1");
    expect(slept.status).toBe("sleeping");

    const woken = await client.wakeSandbox("tok", "sb_hib_1");
    expect(woken.status).toBe("running");

    const cps = await client.listSandboxCheckpoints("tok", "sb_hib_1");
    expect(cps).toHaveLength(1);
    expect(cps[0]?.checkpointId).toBe("cp_1");

    const createdCp = await client.createSandboxCheckpoint("tok", "sb_hib_1", { label: "Before refactor" });
    expect(createdCp.label).toBe("Before refactor");

    const restored = await client.restoreSandboxCheckpoint("tok", "sb_hib_1", "cp_1");
    expect(restored.sandboxId).toBe("sb_hib_1");

    const previews = await client.listSandboxPreviews("tok", "sb_hib_1");
    expect(previews[0]?.port).toBe(5173);

    const shared = await client.createSandboxPreviewShare("tok", "sb_hib_1", { port: 5173, label: "Vite" });
    expect(shared.url).toBe("https://5173-sb.ramulus.app");

    const resources = await client.listProjectCloudResources("tok", "proj_1");
    expect(resources[0]?.kind).toBe("gateway");

    const destroyed = await client.destroySandbox("tok", "sb_hib_1");
    expect(destroyed).toEqual({ ok: true, sandboxId: "sb_hib_1" });
  });
});
