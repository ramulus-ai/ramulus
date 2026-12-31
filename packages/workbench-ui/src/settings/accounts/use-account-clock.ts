import type { AccountPool, AccountSummary, AgentProfile, ExecutorInfo, UsageExecutorQuota } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useStreamHidden } from "../../workbench/use-now.ts";

export function useAccountClock({
  profiles,
  executors,
  quotas,
  pools,
}: {
  profiles?: readonly AgentProfile[] | undefined;
  executors?: readonly ExecutorInfo[] | undefined;
  quotas?: readonly UsageExecutorQuota[] | null | undefined;
  pools?: readonly AccountPool[] | undefined;
}) {
  const hidden = useStreamHidden();
  const [tick, setTick] = useState(Date.now);
  const { now, deadline } = useMemo(() => {
    const now = Math.max(tick, Date.now());
    let deadline = Infinity;
    const watch = (time?: number | null) => {
      if (time != null && time > now) deadline = Math.min(deadline, time);
    };
    const watchAccount = (account?: AccountSummary | null) => {
      watch(account?.expiresAt);
      for (const window of account?.rateLimits?.windows ?? []) watch(window.resetsAt);
    };
    for (const profile of profiles ?? []) watchAccount(profile.lastAccountSummary);
    for (const executor of executors ?? []) {
      for (const account of executor.auth?.accounts ?? []) watchAccount(account);
    }
    for (const quota of quotas ?? []) {
      for (const window of quota.windows) watch(window.resetsAt);
    }
    for (const pool of pools ?? []) {
      for (const health of Object.values(pool.health ?? {})) watch(health.cooldownUntil);
      for (const entry of pool.modelCooldowns ?? []) watch(entry.cooldownUntil);
    }
    return { now, deadline };
  }, [tick, profiles, executors, quotas, pools]);
  useEffect(() => {
    if (hidden || deadline <= now || !Number.isFinite(deadline)) return;
    const delay = Math.min(2_147_483_647, Math.max(0, deadline - Date.now()));
    const timer = setTimeout(() => setTick(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [deadline, hidden, now]);
  return now;
}
