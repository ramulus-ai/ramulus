import type { NativeSimulatorCreate, NativeSimulatorRuntime } from "@ramulus/core";
import { type NativeAvdAction, type NativeAvdManager, NativeAvdName, type NativeDevice } from "@ramulus/core";
import { type ReactNode, useState } from "react";
import { type T, useT } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { formDialog } from "../ui/form-dialog.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { WizardFooter, WizardHead, WizardOptionCard, WizardOptionGroup, WizardStep } from "../ui/Wizard.tsx";
import { CreateSimulator } from "./CreateSimulator.tsx";
import { type DevicePlatform, PlatformPicker } from "./DeviceConnection.tsx";

type Submit = (action: NativeAvdAction) => Promise<string | null>;
type Options = { tools: NativeAvdManager; devices: NativeDevice[]; submit: Submit };
function validate(name: string, list: NativeDevice[], t: T) {
  if (!NativeAvdName.safeParse(name).success) return t("mobileTools.avdInvalid");
  if (
    list.some(
      (device) => (device.avd ?? (device.kind === "avd" ? device.name : "")).toLowerCase() === name.toLowerCase(),
    )
  )
    return t("mobileTools.avdDuplicate");
}
type CreateOptions = {
  android: Options | null;
  runtimes: NativeSimulatorRuntime[] | undefined;
  devices: NativeDevice[];
  submit: (action: NativeSimulatorCreate) => Promise<string | null>;
};
export function createDevice(api: ShellApi, options: CreateOptions, onClose: () => void) {
  api.overlays.dialog((close) => <CreateDevice {...options} close={close} />, {
    title: api.t("mobileTools.avdCreate"),
    cls: "wiz",
    onClose,
  });
}
function CreateDevice({ android, runtimes, devices, submit, close }: CreateOptions & { close: () => void }) {
  const [platform, change] = useState<DevicePlatform>(android ? "android" : "apple");
  const picker = (busy: boolean) =>
    android && runtimes ? <PlatformPicker value={platform} change={change} disabled={busy} /> : null;
  return platform === "android" && android ? (
    <CreateAndroid {...android} picker={picker} close={close} />
  ) : (
    <CreateSimulator runtimes={runtimes ?? []} devices={devices} submit={submit} close={close} picker={picker} />
  );
}
function CreateAndroid({
  tools,
  devices,
  submit,
  close,
  picker,
}: Options & { close: () => void; picker: (busy: boolean) => ReactNode }) {
  const t = useT();
  const api = useShell();
  const [name, setName] = useState("");
  const [profile, select] = useState<"pixel_6" | "pixel_tablet">("pixel_6");
  const [image, choose] = useState(tools.images[0] ?? "");
  const [busy, pending] = useState(false);
  const [error, fail] = useState<string | null>(null);
  const invalid = validate(name, devices, t);
  const submitImage = async () => {
    if (!tools.install || busy) return;
    if (
      !(await api.overlays.confirm({
        title: t("mobileTools.avdInstall"),
        body: tools.install,
        ok: t("mobileTools.avdInstall"),
      }))
    )
      return;
    pending(true);
    const issue = await submit({ kind: "avdImage", id: "avd:image", image: tools.install });
    pending(false);
    if (issue) fail(issue);
    else choose(tools.install);
  };
  const images = image && !tools.images.includes(image) ? [...tools.images, image] : tools.images;
  return (
    <form
      className="wiz-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (invalid || busy || !image) return;
        pending(true);
        const issue = await submit({ kind: "avdCreate", id: `avd:${name}`, profile, image });
        pending(false);
        if (issue) fail(issue);
        else close();
      }}
    >
      <WizardStep stepKey="android">
        {picker(busy)}
        <WizardHead title={t("mobileTools.avdProfile")} />
        <WizardOptionGroup layout="grid" label={t("mobileTools.avdProfile")}>
          {(["pixel_6", "pixel_tablet"] as const).map((id) => (
            <WizardOptionCard
              key={id}
              selected={profile === id}
              icon={id === "pixel_tablet" ? "tablet" : "phone"}
              title={t(id === "pixel_6" ? "mobileTools.avdPhone" : "mobileTools.avdTablet")}
              onSelect={() => select(id)}
              disabled={busy}
            />
          ))}
        </WizardOptionGroup>
        <div className="field">
          <span className="lbl">{t("mobileTools.avdSystem")}</span>
          {images.length > 0 && (
            <WizardOptionGroup label={t("mobileTools.avdSystem")}>
              {images.map((pkg) => {
                const [, version, tag, arch] = pkg.split(";");
                return (
                  <WizardOptionCard
                    key={pkg}
                    compact
                    selected={image === pkg}
                    title={t("mobileTools.avdApi", { level: version?.slice(8) ?? "" })}
                    description={`${tag} · ${arch}`}
                    disabled={busy}
                    onSelect={() => choose(pkg)}
                  />
                );
              })}
            </WizardOptionGroup>
          )}
          {tools.install && !images.includes(tools.install) ? (
            <button type="button" className="btn" disabled={busy} onClick={() => void submitImage()}>
              {t("mobileTools.avdInstall")}
            </button>
          ) : (
            !images.length && <span role="alert">{t("mobileTools.avdSetup")}</span>
          )}
        </div>
        <label className="field">
          <span className="lbl">{t("common.name")}</span>
          <input
            className="input"
            value={name}
            maxLength={64}
            placeholder={profile === "pixel_6" ? "Pixel_6" : "Pixel_Tablet"}
            disabled={busy}
            onChange={(e) => {
              setName(e.target.value);
              fail(null);
            }}
          />
        </label>
        {(error || (name && invalid)) && (
          <div role="alert" className="device-issue">
            {error ?? invalid}
          </div>
        )}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        cancelDisabled={busy}
        primaryBusy={busy}
        primaryDisabled={busy || !!invalid || !image}
        primaryLabel={t("mobileTools.avdCreate")}
      />
    </form>
  );
}
export function avdMenu(api: ShellApi, device: NativeDevice, options: Options): MenuItem[] {
  const t = api.t;
  function open(kind: "avdCopy" | "avdRename" | "avdDelete") {
    const title = t(`mobileTools.${kind}`);
    const remove = kind === "avdDelete";
    formDialog(api.overlays, {
      title,
      ok: title,
      sub: remove
        ? t("mobileTools.avdWarning", { name: device.name })
        : kind === "avdCopy"
          ? t("mobileTools.avdFresh", { name: device.name })
          : device.name,
      fields: [
        {
          id: "name",
          label: t(remove ? "mobileTools.confirmDevice" : "common.name"),
          maxLength: 64,
          placeholder: device.name,
          ...(kind === "avdRename" ? { value: device.name } : {}),
        },
      ],
      submit: async ({ name = "" }) => {
        const problem = remove
          ? name !== device.name
            ? t("mobileTools.mismatch")
            : null
          : validate(name, options.devices, t);
        if (problem) return { field: "name", message: problem };
        const issue = await options.submit(
          kind === "avdDelete" ? { kind, id: device.id, confirmName: name } : { kind, id: device.id, name },
        );
        return issue ? { field: "_", message: issue } : null;
      },
    });
  }
  return [
    { label: t("mobileTools.avdCopy"), icon: "copy", run: () => open("avdCopy") },
    { label: t("mobileTools.avdRename"), icon: "edit", run: () => open("avdRename") },
    { label: t("mobileTools.avdDelete"), icon: "trash", danger: true, run: () => open("avdDelete") },
  ];
}
