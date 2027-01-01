import {
  type AgentProfile,
  type AuthSessionView,
  type ExecutorBinding,
  type ExecutorInfo,
  sameLoginIdentity,
  sharedLoginIdentity,
  uniqueActiveAccount,
  unscopeIdentifier,
} from "@ramulus/core";
import { accountStatus } from "./account-quotas.ts";

// Freeze what the person reviewed, including the absence of a default. The
// SDK's submission-time snapshot may already point at a different credential.
export function reviewSignIn(binding: ExecutorBinding | undefined, profile?: AgentProfile, executor?: ExecutorInfo) {
  const shared =
    executor &&
    !profile &&
    (!binding || binding.target.kind === "native_default" || binding.target.kind === "native_account");
  return {
    expectedLogin: {
      bindingRevision: binding?.updatedAt ?? null,
      profileRevision: profile?.configRevision ?? null,
      ...(shared && { sharedAccount: sharedLoginIdentity(uniqueActiveAccount(executor.auth)) }),
    },
    replacesCredential: binding?.target.kind === "host_credential",
  };
}

export function completedProfileTarget(
  session: Pick<AuthSessionView, "state" | "account" | "executor" | "profileId">,
  profile: AgentProfile | undefined,
) {
  if (
    session.state !== "succeeded" ||
    !session.account?.stableIdentity ||
    !profile?.configRevision ||
    profile.loginUnconfirmed ||
    profile.importRecovery ||
    session.executor !== profile.executor ||
    session.profileId !== profile.id ||
    !sameLoginIdentity(session.account, profile.lastAccountSummary)
  )
    return null;
  return { kind: "isolated_profile", profileId: profile.id, expectedRevision: profile.configRevision } as const;
}

export function profileNeedsCheck(profile: AgentProfile) {
  return Boolean(
    profile.importRecovery || profile.vaultSecretBacked || (profile.loginUnconfirmed && profile.lastAccountSummary),
  );
}

// Both settings entry points must describe the same destination they will open.
// A pool or a missing profile must never fall back to the shared CLI login.
export function executorSignIn(
  executor: ExecutorInfo,
  binding: ExecutorBinding | undefined,
  profiles: readonly AgentProfile[],
  sharedStatus?: ReturnType<typeof accountStatus>,
) {
  const target = binding?.target;
  const active = uniqueActiveAccount(executor.auth);
  if (target?.kind === "account_pool") return { kind: "pool", poolId: target.poolId } as const;
  const profile =
    target?.kind === "isolated_profile"
      ? profiles.find((p) => p.id === target.profileId && p.executor === unscopeIdentifier(executor.id))
      : undefined;
  if (
    !profile &&
    (target?.kind === "isolated_profile" || executor.auth?.accounts.some((item) => item.source === "isolated_profile"))
  ) {
    return { kind: "unavailable" } as const;
  }
  if (profile && profileNeedsCheck(profile)) {
    return { kind: "probe", profile } as const;
  }

  const account = profile ? profile.lastAccountSummary : active;
  const status = profile ? accountStatus(account) : (sharedStatus ?? accountStatus(account));
  const expired = status === "expired" || status === "invalid";
  const established = !!account || (!profile && executor.auth?.state === "authenticated");
  const ready = established && !expired && executor.readiness.status !== "needs-login";
  const label =
    ready || (expired && account?.authKind !== "subscription_oauth")
      ? "auth.chooseMethod"
      : expired
        ? "accounts.relogin"
        : "accounts.signIn";
  return { kind: "signIn", profile, ready, label } as const;
}
