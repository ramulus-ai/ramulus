import { androidInputText, NATIVE_TEXT_MAX_BYTES, type NativeDevice, type NativeDeviceAction } from "@ramulus/core";
import type { T } from "../i18n.tsx";
import { formDialog } from "../ui/form-dialog.tsx";
import type { MenuItem, Overlays } from "../ui/overlays.tsx";

type Perform = (action: NativeDeviceAction) => Promise<void>;

export function deviceInputMenu(
  t: T,
  overlays: Overlays,
  device: NativeDevice,
  perform: Perform,
  enabled: boolean,
  androidKeyboard: boolean,
): MenuItem[] {
  const { id } = device;
  const android = device.kind === "android";
  const limited = android && device.androidIme !== "adbKeyboard";
  const rotate = (direction: Extract<NativeDeviceAction, { kind: "rotate" }>["direction"]) =>
    void perform({ kind: "rotate", id, direction });
  const button = (key: "paste" | "volumeUp" | "volumeDown" | "power" | "enter" | "backspace"): MenuItem => ({
    label: t(`mobileTools.${key}`),
    run: () => void perform({ kind: "button", id, button: key }),
  });
  const text = () =>
    formDialog(overlays, {
      title: t("mobileTools.text"),
      sub: device.name,
      ok: t("common.send"),
      fields: [
        {
          id: "text",
          label: t("mobileTools.focusedText"),
          maxLength: NATIVE_TEXT_MAX_BYTES,
          help: t(limited ? "mobileTools.androidText" : "mobileTools.simText"),
        },
      ],
      submit: async ({ text }) => {
        if (
          !text ||
          new TextEncoder().encode(text).length > NATIVE_TEXT_MAX_BYTES ||
          (limited && !androidInputText(text))
        )
          return { field: "text", message: t(limited ? "mobileTools.androidText" : "mobileTools.simText") };
        await perform({ kind: "text", id, text });
        return null;
      },
    });
  const rotations: MenuItem[] = [
    { label: t("mobileTools.left"), icon: "rotateCcw", run: () => rotate("left") },
    { label: t("mobileTools.right"), icon: "rotate", run: () => rotate("right") },
  ];
  if (android)
    rotations.push(
      { label: t("mobileTools.natural"), icon: "phone", run: () => rotate("natural") },
      { label: t("mobileTools.auto"), icon: "reload", run: () => rotate("auto") },
    );
  const items: MenuItem[] = [
    { label: t("mobileTools.text"), icon: "keyboard", disabled: !enabled, run: text },
    { label: t("mobileTools.rotate"), icon: "rotate", disabled: !enabled, submenu: rotations },
  ];
  if (android && androidKeyboard) items.splice(1, 0, { ...button("paste"), icon: "paste", disabled: !enabled });
  if (android)
    items.push({
      label: t("mobileTools.buttons"),
      icon: "volume",
      disabled: !enabled,
      submenu: [
        button("volumeUp"),
        button("volumeDown"),
        button("power"),
        { sep: true },
        button("enter"),
        button("backspace"),
      ],
    });
  return items;
}
