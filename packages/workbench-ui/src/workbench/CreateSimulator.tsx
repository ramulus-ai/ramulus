import {
  type NativeDevice,
  type NativeSimulatorCreate,
  NativeSimulatorName,
  type NativeSimulatorRuntime,
} from "@ramulus/core";
import { type ReactNode, useState } from "react";
import { useT } from "../i18n.tsx";
import { WizardFooter, WizardOptionCard, WizardOptionGroup, WizardStep } from "../ui/Wizard.tsx";

type Props = {
  runtimes: NativeSimulatorRuntime[];
  devices: NativeDevice[];
  submit: (action: NativeSimulatorCreate) => Promise<string | null>;
  close: () => void;
  picker: (busy: boolean) => ReactNode;
};

export function CreateSimulator({ runtimes, devices, submit, close, picker }: Props) {
  const t = useT();
  const [runtimeId, setRuntime] = useState("");
  const [modelId, setModel] = useState("");
  const [family, setFamily] = useState<"iPhone" | "iPad">("iPhone");
  const [edited, setName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const runtime = runtimes.find((r) => r.id === runtimeId) ?? runtimes[0];
  const families = (["iPhone", "iPad"] as const).filter((f) => runtime?.models.some((m) => m.id.includes(`.${f}`)));
  const chosen = families.find((f) => f === family) ?? families[0];
  const models = runtime?.models.filter((m) => m.id.includes(`.${chosen}`)) ?? [];
  const model = models.find((m) => m.id === modelId) ?? models[0];
  const name = edited ?? model?.name ?? "";
  const invalid = !NativeSimulatorName.safeParse(name).success
    ? t("mobileTools.simName")
    : devices.some((d) => d.kind === "simulator" && d.name.toLowerCase() === name.toLowerCase())
      ? t("mobileTools.avdDuplicate")
      : null;

  return (
    <form
      className="wiz-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!runtime || !model || invalid || busy) return;
        setBusy(true);
        const issue = await submit({ kind: "simCreate", id: "sim:create", runtime: runtime.id, model: model.id, name });
        setBusy(false);
        if (issue) setError(issue);
        else close();
      }}
    >
      <WizardStep stepKey="ios">
        {picker(busy)}
        {runtime && model ? (
          <>
            <WizardOptionGroup layout="grid" label={t("mobileTools.avdProfile")}>
              {families.map((f) => (
                <WizardOptionCard
                  key={f}
                  selected={chosen === f}
                  title={f}
                  icon={f === "iPad" ? "tablet" : "phone"}
                  disabled={busy}
                  onSelect={() => {
                    setFamily(f);
                    setModel("");
                    setError(null);
                  }}
                />
              ))}
            </WizardOptionGroup>
            <div className="device-sim-fields">
              <label className="field">
                <span className="lbl">{t("mobileTools.osVersion")}</span>
                <select
                  className="input"
                  value={runtime.id}
                  disabled={busy}
                  onChange={(e) => {
                    setRuntime(e.target.value);
                    setError(null);
                  }}
                >
                  {runtimes.map((r) => (
                    <option key={r.id} value={r.id}>
                      {chosen === "iPad" ? "iPadOS" : "iOS"} {r.version}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span className="lbl">{t("mobileTools.model")}</span>
                <select
                  className="input"
                  value={model.id}
                  disabled={busy}
                  onChange={(e) => {
                    setModel(e.target.value);
                    setError(null);
                  }}
                >
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="field">
              <span className="lbl">{t("common.name")}</span>
              <input
                className="input"
                value={name}
                disabled={busy}
                maxLength={64}
                onChange={(e) => {
                  setName(e.target.value);
                  setError(null);
                }}
              />
            </label>
            {(error || invalid) && (
              <div role="alert" className="device-issue">
                {error ?? invalid}
              </div>
            )}
          </>
        ) : (
          <p className="device-setup-note">{t("mobileTools.simRuntime")}</p>
        )}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        cancelDisabled={busy}
        primaryBusy={busy}
        primaryDisabled={busy || !!invalid || !model}
        primaryLabel={model ? t("mobileTools.avdCreate") : undefined}
      />
    </form>
  );
}
