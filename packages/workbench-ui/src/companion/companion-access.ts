import {
  type CompanionInstanceConfig,
  companionExecutorSettings,
  DEFAULT_COMPANION_PERMISSION_MODE,
  type ExecutorInfo,
  effectivePermissionMode,
  type HostCompanionDefaults,
  type PermissionMode,
} from "@ramulus/core";
import { useHostTree } from "../host.tsx";
import { type T, useT } from "../i18n.tsx";
import { confirmHostFullAccess, permissionHostKey } from "../model/host-permission-settings.ts";
import { useShell } from "../shell/context.ts";
import { findExecutorByRawKey } from "../state/composer-memory.ts";
import { rawCompanionId } from "./companion-ref.ts";

type AccessConfig = Pick<CompanionInstanceConfig, "mainExec" | "workerExec" | "permissionMode" | "workspaceGrants">;
const noExecutors: readonly ExecutorInfo[] = [];

// The directory's top-level defaults belong to the primary Host, which can
// differ from the Host selected in the wizard or the current conversation.
export function useCompanionHost(hostId: string | null | undefined) {
  const { directory } = useShell().host;
  const source = useHostTree((s) => s.hostSources?.find((item) => (item.host?.id ?? item.key) === hostId));
  const hostDefaults = useHostTree((s) => {
    const defaults =
      source && directory?.hostState ? directory.hostState(source.key)?.companionDefaults : s.companionDefaults;
    return defaults?.hostId === hostId ? (defaults ?? null) : null;
  });
  const executors = useHostTree((s) =>
    directory ? (source ? directory.executors(source.key) : noExecutors) : s.executors,
  );
  return { source, hostDefaults, executors };
}

/** Keep the requested mode separate from the mode the main executor can run. */
export function resolveCompanionAccess(
  t: T,
  defaults: HostCompanionDefaults | null,
  executors: readonly ExecutorInfo[],
  config: AccessConfig | null,
) {
  const selection = companionExecutorSettings(defaults, config, "main", { executors });
  const executor = findExecutorByRawKey(executors, selection.executor ?? "codex");
  const resolve = (mode: PermissionMode) => (executor ? effectivePermissionMode(executor.capabilities, mode) : mode);
  const hostMode = defaults?.permissionMode ?? DEFAULT_COMPANION_PERMISSION_MODE;
  const requestedMode = config?.permissionMode ?? hostMode;
  const effectiveMode = resolve(requestedMode);
  const inheritedMode = resolve(hostMode);
  const policy = defaults ? t(`companion.wsPolicy.${defaults.defaultWorkspacePolicy}`) : t("common.loading");
  const grants = config?.workspaceGrants.length ?? 0;
  return {
    executor,
    supportedModes: executor?.capabilities.permissionModes,
    effectiveMode,
    inheritedMode,
    requestedMode,
    inheritLabel: t("companion.access.inherit", { mode: t(`perm.${inheritedMode}`) }),
    adjustment:
      effectiveMode !== requestedMode
        ? t("companion.access.adjusted", {
            requested: t(`perm.${requestedMode}`),
            effective: t(`perm.${effectiveMode}`),
          })
        : null,
    workspaceLabel: grants ? `${policy} · ${t("companion.wsAccess.overrideCount", { n: grants })}` : policy,
  };
}

export function useCompanionAccess(hostId: string | null | undefined, config: CompanionInstanceConfig | null) {
  const api = useShell();
  const t = useT();
  const host = useCompanionHost(hostId);
  const access = resolveCompanionAccess(t, host.hostDefaults, host.executors, config);
  const ready = Boolean(config && config.hostId === hostId && host.hostDefaults);
  const confirmChange = async (mode: PermissionMode | null) => {
    if (!ready || !config || (mode && access.supportedModes && !access.supportedModes.includes(mode))) return false;
    if ((mode ?? access.inheritedMode) !== "full" || access.effectiveMode === "full") return true;
    return confirmHostFullAccess(
      api,
      t,
      permissionHostKey(api.host, { hostId: config.hostId }),
      `companion:${rawCompanionId(config.companionId)}`,
    );
  };
  return { ...host, ...access, ready, confirmChange };
}
