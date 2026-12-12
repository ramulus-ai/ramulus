// Shared Web Step-Up elevation state hook with cross-component pub/sub so unlocking in any
// surface (Settings › Peers, Accounts banner, Agents banner, or inside AuthWizard) immediately
// activates admin capabilities across the entire Workbench without reload.
import type { HostClient } from "@ramulus/client";
import type { StepUpStatus } from "@ramulus/core";
import { useCallback, useEffect, useState } from "react";
import type { PlatformKind } from "../../platform.ts";

type StepUpListener = (status: StepUpStatus) => void;
const listeners = new Set<StepUpListener>();

export function broadcastStepUpStatus(status: StepUpStatus): void {
  for (const listener of listeners) {
    try {
      listener(status);
    } catch {
      // ignore subscriber failure
    }
  }
}

export function useWebStepUpStatus(
  client: Pick<HostClient, "getStepUpStatus"> | undefined,
  platformKind: PlatformKind,
  enabled: boolean,
): {
  status: StepUpStatus | null;
  elevated: boolean;
  loading: boolean;
  refresh: () => Promise<void>;
} {
  const active = platformKind === "web" && enabled && Boolean(client?.getStepUpStatus);
  const [status, setStatus] = useState<StepUpStatus | null>(null);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!active || !client?.getStepUpStatus) return;
    setLoading(true);
    try {
      const next = await client.getStepUpStatus();
      setStatus(next);
      broadcastStepUpStatus(next);
    } catch {
      // Older Hosts without step-up endpoints remain quiet.
    } finally {
      setLoading(false);
    }
  }, [active, client]);

  useEffect(() => {
    if (!active) {
      setStatus(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void client
      ?.getStepUpStatus?.()
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    const onChange: StepUpListener = (next) => {
      if (!cancelled) setStatus(next);
    };
    listeners.add(onChange);
    return () => {
      cancelled = true;
      listeners.delete(onChange);
    };
  }, [active, client]);

  // Automatically drop local elevated flag once `expiresAt` passes.
  useEffect(() => {
    if (!status?.elevated || !status.expiresAt) return;
    const delay = Math.max(0, status.expiresAt - Date.now()) + 250;
    const timer = setTimeout(() => {
      const expired: StepUpStatus = { ...status, elevated: false, expiresAt: null };
      setStatus(expired);
      broadcastStepUpStatus(expired);
    }, delay);
    return () => clearTimeout(timer);
  }, [status]);

  return {
    status,
    elevated: Boolean(status?.elevated),
    loading,
    refresh,
  };
}
