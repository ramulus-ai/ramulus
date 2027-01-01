import type { ExecutorBinding, ExecutorBindingTarget } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { expect, it } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { completedProfileTarget, executorSignIn, reviewSignIn } from "./sign-in.ts";

it("distinguishes opening sign-in options from fixing an expired subscription and checking an unconfirmed login", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0, accountList: "study" });
  try {
    const state = await client.snapshot();
    const exec = state.executors.find((e) => e.id === "codex")!;
    const profile = state.agentProfiles![0]!;
    const binding = (target: ExecutorBindingTarget): ExecutorBinding => ({
      id: "binding",
      scope: { kind: "executor_default" },
      executor: exec.id,
      target,
      envOverrides: {},
      customBinary: null,
      updatedAt: 1,
    });
    const selected = binding({ kind: "isolated_profile", profileId: profile.id });
    const account = profile.lastAccountSummary!;
    const active = {
      ...account,
      isActive: true,
      stableIdentity: true,
      source: "native_store" as const,
      organizationId: "reviewed",
    };
    const guarded = reviewSignIn(undefined, undefined, {
      ...exec,
      auth: { ...exec.auth!, state: "authenticated", accounts: [active], activeAccountId: active.id },
    });
    expect(guarded.expectedLogin.sharedAccount).toMatchObject({ id: active.id, organizationId: "reviewed" });
    expect(guarded.expectedLogin.sharedAccount).not.toHaveProperty("email");
    expect(guarded.expectedLogin.sharedAccount).not.toHaveProperty("rateLimits");
    expect(reviewSignIn(undefined)).toEqual({
      expectedLogin: { bindingRevision: null, profileRevision: null },
      replacesCredential: false,
    });
    expect(reviewSignIn(selected, profile).expectedLogin).toEqual({
      bindingRevision: 1,
      profileRevision: profile.configRevision,
    });
    expect(reviewSignIn(binding({ kind: "host_credential", credentialId: "key" })).replacesCredential).toBe(true);
    expect(executorSignIn(exec, undefined, [])).toMatchObject({
      kind: "signIn",
      ready: true,
      label: "auth.chooseMethod",
    });
    expect(executorSignIn(exec, binding({ kind: "account_pool", poolId: "pool" }), [profile])).toEqual({
      kind: "pool",
      poolId: "pool",
    });
    expect(executorSignIn(exec, selected, [])).toEqual({ kind: "unavailable" });
    expect(executorSignIn(exec, selected, [{ ...profile, executor: "claude" }])).toEqual({ kind: "unavailable" });
    expect(executorSignIn(exec, selected, [{ ...profile, loginUnconfirmed: true }])).toMatchObject({ kind: "probe" });
    expect(executorSignIn(exec, selected, [{ ...profile, vaultSecretBacked: true }])).toMatchObject({ kind: "probe" });
    expect(executorSignIn(exec, selected, [{ ...profile, lastAccountSummary: null }])).toMatchObject({
      kind: "signIn",
      ready: false,
      label: "accounts.signIn",
    });
    const choose = (overrides: Partial<typeof account>) =>
      executorSignIn(exec, selected, [{ ...profile, lastAccountSummary: { ...account, ...overrides } }]);
    expect(choose({ status: "rate_limited" })).toMatchObject({ ready: true, label: "auth.chooseMethod" });
    expect(choose({ status: "invalid", authKind: "api_key" })).toMatchObject({
      ready: false,
      label: "auth.chooseMethod",
    });
    const expired = choose({ expiresAt: 1 });
    if (expired.kind !== "signIn") throw Error("Missing recovery");
    expect(expired.profile?.id).toBe(profile.id);
    expect(createI18n("zh-CN").t(expired.label)).toBe("重新登录");
    expect(createI18n("en").t(expired.label)).toBe("Re-authenticate");
  } finally {
    client.dispose();
  }
});

it("checks the account on the success screen before opening a profile draft", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0, accountList: "study" });
  try {
    const [profile] = (await client.snapshot()).agentProfiles!;
    if (!profile?.lastAccountSummary) throw Error("Missing fixture account");
    const account = { ...profile.lastAccountSummary, stableIdentity: true, organizationId: "a" };
    const session = { state: "succeeded", executor: profile.executor, profileId: profile.id, account } as const;
    const current = { ...profile, lastAccountSummary: account, configRevision: "verified" };
    expect(completedProfileTarget(session, current)).toEqual({
      kind: "isolated_profile",
      profileId: profile.id,
      expectedRevision: "verified",
    });
    expect(completedProfileTarget(session, { ...current, lastAccountSummary: { ...account, id: "other" } })).toBeNull();
    expect(
      completedProfileTarget(session, { ...current, lastAccountSummary: { ...account, organizationId: "b" } }),
    ).toBeNull();
    expect(completedProfileTarget(session, { ...current, loginUnconfirmed: true })).toBeNull();
    expect(completedProfileTarget({ ...session, account: null }, current)).toBeNull();
    expect(completedProfileTarget({ ...session, profileId: null }, current)).toBeNull();
    expect(completedProfileTarget(session, undefined)).toBeNull();
  } finally {
    client.dispose();
  }
});
