import type { AdbDeviceInfo } from "@ramulus/client";

export const ANDROID_KEYCODE = {
  HOME: 3,
  BACK: 4,
  RECENTS: 187,
  POWER: 26,
  VOL_UP: 24,
  VOL_DOWN: 25,
  WAKE: 224,
  ENTER: 66,
  BACKSPACE: 67,
} as const;

export function formatDeviceLabel(device: Pick<AdbDeviceInfo, "manufacturer" | "model" | "serial">): string {
  const mfg = device.manufacturer?.trim();
  const model = device.model?.trim();
  if (mfg && model) {
    return model.toLowerCase().startsWith(mfg.toLowerCase()) ? model : `${mfg} ${model}`;
  }
  return model || mfg || device.serial;
}

export function sanitizeFilenameSegment(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "device"
  );
}
