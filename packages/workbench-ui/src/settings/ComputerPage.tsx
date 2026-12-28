// Settings › Computer: dedicated lazy page for Ramulus Computer settings (screen sharing, access, display and input).
import type { HostStore } from "@ramulus/client";
import { useMemo } from "react";
import { ComputerSettingsSection } from "../computer/ComputerSettingsSection.tsx";
import { HostProvider, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { ShellContext, useShell } from "../shell/context.ts";
import { HostPicker, PageHead } from "./controls.tsx";

export function ComputerPage({ hostKey, setHostKey }: { hostKey: string; setHostKey: (key: string) => void }) {
  const api = useShell();
  const t = useT();
  const connection = useHostTree((s) => s.connection);
  const sources = useHostTree((s) => s.hostSources);
  const activeSource = sources?.find((src) => src.key === hostKey) ?? sources?.[0];
  const effectiveKey = activeSource?.key ?? "local";
  const connected = activeSource ? activeSource.enabled && activeSource.connection === "live" : connection === "live";

  const scopedHost: HostStore = useMemo(() => {
    if (!activeSource || activeSource.local || !api.host.directory) return api.host;
    const dir = api.host.directory;
    const targetClient = dir.clientForHost?.(effectiveKey) ?? api.host.client;
    return Object.assign(Object.create(Object.getPrototypeOf(api.host)), api.host, {
      client: targetClient,
      getState: () => dir.hostState?.(effectiveKey) ?? api.host.getState(),
    });
  }, [activeSource, effectiveKey, api.host]);

  const scopedApi = useMemo(() => (scopedHost === api.host ? api : { ...api, host: scopedHost }), [api, scopedHost]);

  return (
    <>
      <PageHead
        title={t("set.computer")}
        actions={
          sources && sources.length > 1 && <HostPicker sources={sources} value={effectiveKey} onChange={setHostKey} />
        }
      />
      <HostProvider store={scopedHost}>
        <ShellContext.Provider value={scopedApi}>
          <ComputerSettingsSection
            key={effectiveKey}
            connected={connected}
            hostKey={activeSource && !activeSource.local ? effectiveKey : null}
          />
        </ShellContext.Provider>
      </HostProvider>
    </>
  );
}
