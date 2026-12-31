import type { Agent, ExecutorAuthInfo, Turn } from "@ramulus/core";
import { accountHash, accountIdentity } from "../application/agents/account-target.ts";
import { createControlledAdapter } from "./controlled-adapter.ts";

export function createHandoffAdapter(id = "fake") {
  const adapter = createControlledAdapter(id);
  const probe = adapter.probe;
  adapter.probe = async (...args) => ({ ...(await probe(...args)), auth: handoffAccount(adapter.id).auth });
  return adapter;
}

/** A single synthetic identity shared by adapters exercising fork and switch controls. */
export function handoffAccount(executor: string, workspaceAccountId = "workspace-1") {
  const now = Date.now();
  const account: ExecutorAuthInfo["accounts"][number] = {
    id: "member-1",
    provider: "example",
    workspaceAccountId,
    organizationId: "org-1",
    source: "native_store",
    authKind: "subscription_oauth",
    stableIdentity: true,
    isActive: true,
    status: "active",
    email: null,
    displayName: "Fixture",
    orgOrWorkspace: null,
    plan: null,
    endpoint: null,
    expiresAt: null,
    rateLimits: {
      ordinaryUsageAllowed: true,
      spendControlReached: false,
      windows: [{ id: "hour", label: "Hour", usedPercent: 10, resetsAt: null }],
      updatedAt: now,
    },
  };
  const auth: ExecutorAuthInfo = {
    topology: "single-account",
    state: "authenticated",
    accounts: [account],
    activeAccountId: account.id,
    canSwitchAccount: false,
    canLogout: false,
    supportsIsolatedProfiles: false,
    methods: [],
    manualCommand: null,
    lastCheckedAt: now,
  };
  const subject = accountHash([executor, "native_default", null, accountIdentity(account)]);
  const accountHistory: Agent["accountHistory"] = {
    executor,
    subject,
    reference: null,
    revision: null,
    lease: null,
    organization: accountHash([account.provider, account.organizationId]),
  };
  const turn: Pick<Turn, "executor" | "accountAttempts"> = {
    executor,
    accountAttempts: [
      {
        subject,
        source: "native",
        route: "native_default",
        reference: null,
        revision: null,
        poolId: null,
        memberId: null,
        billing: "unknown",
        at: now,
        outcome: "completed",
      },
    ],
  };
  return { auth, accountHistory, turn };
}
