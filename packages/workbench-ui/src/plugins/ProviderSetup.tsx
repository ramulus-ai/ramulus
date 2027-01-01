import type { PluginInstallation } from "@ramulus/core";
import { useEffect, useId, useState } from "react";
import { useT } from "../i18n.tsx";
import { canManageAgentAuth } from "../settings/agents/use-agent-software.ts";
import { useWebStepUpStatus } from "../settings/agents/use-step-up.ts";
import { StepUpInlinePanel } from "../settings/host/StepUpInlinePanel.tsx";
import { useShell } from "../shell/context.ts";
import { useOverlays } from "../ui/overlays.tsx";
import { WizardFooter, WizardHead, WizardStep, WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { storeBuild } from "./channel.ts";
import { type PluginTarget, useDraftSupport } from "./connection.ts";

type Setup = { item: PluginInstallation; target: PluginTarget };
const validKey = (value: string) => /^[\x21-\x7e]{8,4096}$/.test(value.trim());

function available({ item, target }: Setup) {
  return (
    !storeBuild &&
    target.operator &&
    target.client.vault &&
    item.provider &&
    item.installedGeneration &&
    item.status === "active" &&
    !item.unavailable &&
    !item.dataLocked
  );
}

// Re-read the reviewed release, but never substitute a destination from that later read.
// Only the explicit account creation goes to Vault. Model discovery is a separate user action.
export async function createProviderAccount({ item, target }: Setup, label: string, key: string) {
  const { provider, installedGeneration } = item;
  const { vault } = target.client;
  const signal = AbortSignal.any([target.session, target.editingSession]);
  if (
    !available({ item, target }) ||
    !provider ||
    !installedGeneration ||
    !vault ||
    !target.online ||
    signal.aborted ||
    !label.trim() ||
    !validKey(key)
  )
    return false;
  const { installation: current } = await target.api.details(target.workspaceId, item.installationId, signal);
  if (
    signal.aborted ||
    !available({ item: current, target }) ||
    current.workspaceId !== target.workspaceId ||
    current.installationId !== item.installationId ||
    current.installedGeneration !== installedGeneration ||
    current.generation !== item.generation ||
    current.digest !== item.digest ||
    current.provider?.baseUrl !== provider.baseUrl ||
    current.provider.protocol !== provider.protocol
  )
    return false;
  await vault.create({
    kind: "custom_gateway",
    label: label.trim(),
    baseUrl: provider.baseUrl,
    provider: `${provider.protocol}-compatible`,
    secrets: { apiKey: key.trim() },
    metadata: {
      pluginProviderId: item.installationId,
      pluginProviderGeneration: String(installedGeneration),
      pluginProviderUrl: provider.baseUrl,
      pluginProviderProtocol: provider.protocol,
    },
  });
  return true;
}

export function ConnectProvider({ item, target, disabled }: Setup & { disabled: boolean }) {
  const t = useT();
  const overlays = useOverlays();
  if (!available({ item, target })) return null;
  return (
    <button
      type="button"
      className="btn sm"
      disabled={disabled || !target.online}
      aria-label={[t("plugins.addProvider"), item.title].join(" · ")}
      onClick={() =>
        overlays.dialog((close) => <ProviderSetup item={item} target={target} close={close} />, {
          title: t("plugins.addProvider"),
          cls: "wiz",
          sticky: true,
        })
      }
    >
      {t("plugins.addProvider")}
    </button>
  );
}

function ProviderSetup({ item, target, close }: Setup & { close: () => void }) {
  const api = useShell();
  const overlays = useOverlays();
  const t = useT();
  const id = useId();
  const source = api.host.directory?.sourceForWorkspace(target.address);
  const kind = source ? (source.local ? "local" : "remote") : api.host.getState().host?.kind;
  const stepUp = useWebStepUpStatus(target.client, api.platform.kind, target.online && kind === "local");
  const managed = canManageAgentAuth(api.platform.kind, kind, target.client.baseUrl, source, stepUp.elevated);
  const { support } = useDraftSupport(target);
  const [trusted, setTrusted] = useState(false);
  const [label, setLabel] = useState(item.title.slice(0, 120));
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"batch.changed" | "plugins.providerFailure">();
  useEffect(() => {
    const signal = AbortSignal.any([target.session, target.editingSession]);
    if (signal.aborted) close();
    else signal.addEventListener("abort", close, { once: true });
    return () => signal.removeEventListener("abort", close);
  }, [target, close]);
  const preset = item.provider;
  if (!preset) return null;
  const ready = managed && !busy && !error && trusted && !!label.trim() && validKey(key);
  const save = async () => {
    if (!ready) return;
    setBusy(true);
    try {
      if (!(await createProviderAccount({ item, target }, label, key))) {
        setError("batch.changed");
        return;
      }
      if (!target.session.aborted && !target.editingSession.aborted) {
        overlays.toast(t("set.saved"), { kind: "ok" });
        close();
      }
    } catch {
      // The Host may have saved the account even if its response was lost.
      setError("plugins.providerFailure");
    } finally {
      setKey("");
      setBusy(false);
    }
  };
  return (
    <div className="wiz-shell">
      <WizardStep stepKey="provider">
        <WizardHead title={item.title} sub={t(`accounts.gatewayProtocol.${preset.protocol}`)} />
        <code dir="ltr" style={{ overflowWrap: "anywhere" }}>
          {preset.baseUrl}
        </code>
        {preset.models ? (
          <div className="set-sub" dir="ltr" style={{ overflowWrap: "anywhere" }}>
            {preset.models.join(" · ")}
          </div>
        ) : null}
        {support && !support.features.includes("provider-reviews") ? (
          <div className="set-sub">{t("plugins.providerUnavailable")}</div>
        ) : null}
        {error ? (
          <div role="alert">{t(error)}</div>
        ) : !managed ? (
          api.platform.kind === "web" && kind === "local" && target.client.startStepUp ? (
            <StepUpInlinePanel compact client={target.client} />
          ) : (
            <div role="status">{t("plugins.accessDenied")}</div>
          )
        ) : (
          <>
            <WizardToggleList>
              <WizardToggleRow
                title={t("plugins.providerTrust")}
                description={t("plugins.providerNotice")}
                disabled={busy}
                checked={trusted}
                onChange={(value) => {
                  setTrusted(value);
                  setKey("");
                }}
              />
            </WizardToggleList>
            {trusted ? (
              <>
                <div className="field">
                  <label htmlFor={id}>{t("accounts.vaultLabel")}</label>
                  <input
                    id={id}
                    className="input"
                    disabled={busy}
                    maxLength={120}
                    value={label}
                    onChange={(e) => setLabel(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${id}-key`}>{t("accounts.vaultSecret")}</label>
                  <input
                    id={`${id}-key`}
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    className="input mono"
                    disabled={busy}
                    value={key}
                    onChange={(e) => setKey(e.target.value)}
                  />
                  {key && !validKey(key) ? <span role="status">{t("plugins.providerKey")}</span> : null}
                </div>
              </>
            ) : null}
          </>
        )}
      </WizardStep>
      <WizardFooter
        primaryType="button"
        primaryLabel={t("plugins.addProvider")}
        primaryBusy={busy}
        primaryDisabled={!ready}
        onPrimary={save}
        onCancel={close}
        cancelDisabled={busy}
      />
    </div>
  );
}
