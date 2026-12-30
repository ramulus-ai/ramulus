import { z } from "zod";

export const NativeUtility = z.enum(["delta"]);
export const NativePackage = z.enum(["gh", "android", "adb", "emulator", "axe", ...NativeUtility.options]);
export type NativePackage = z.infer<typeof NativePackage>;
export const NativeInstallId = z.enum([...NativePackage.options, "androidKit"]);
export type NativeInstallId = z.infer<typeof NativeInstallId>;
export const NativeInstallPlan = z.object({
  id: NativeInstallId,
  method: z.enum(["google", "brew", "winget", "sdk", "sdkmanager", "axe"]),
  packages: z.array(NativePackage),
});
export type NativeInstallPlan = z.infer<typeof NativeInstallPlan>;

const target = z.string().min(1).max(240);
const iosRuntime = z
  .string()
  .max(128)
  .regex(/^com\.apple\.CoreSimulator\.SimRuntime\.iOS-\d+(?:-\d+)*$/);
const iosModel = z
  .string()
  .max(160)
  .regex(/^com\.apple\.CoreSimulator\.SimDeviceType\.i(?:Phone|Pad)[\w.-]*$/);
export const NativeSimulatorName = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[\p{L}\p{N}][\p{L}\p{N}\p{M} _().-]*$/u)
  .refine((name) => name === name.trim());
export const NativeSimulatorCreate = z.strictObject({
  kind: z.literal("simCreate"),
  id: z.literal("sim:create"),
  name: NativeSimulatorName,
  runtime: iosRuntime,
  model: iosModel,
});
export type NativeSimulatorCreate = z.infer<typeof NativeSimulatorCreate>;
export const NativeSimulatorRuntime = z.object({
  id: iosRuntime,
  version: z.string().min(1).max(32),
  models: z.array(z.object({ id: iosModel, name: z.string().min(1).max(100) })).max(256),
});
export type NativeSimulatorRuntime = z.infer<typeof NativeSimulatorRuntime>;
export const NativeDevice = z.object({
  id: target,
  kind: z.enum(["android", "avd", "simulator", "apple"]),
  apple: z
    .object({
      family: z.enum(["iPhone", "iPad"]),
      model: z.string().max(100).optional(),
      transport: z.enum(["usb", "wifi"]).optional(),
      developerMode: z.boolean().optional(),
      capture: z.boolean(),
    })
    .optional(),
  name: z.string().max(160),
  detail: z.string().max(180),
  state: z.enum(["ready", "stopped", "offline", "unauthorized", "starting", "broken"]),
  avd: z.string().max(128).optional(),
  // Advisory only. Profile operations must recheck the current files and lock.
  avdProfileIssue: z.enum(["external", "locked", "unavailable"]).optional(),
  androidApi: z.number().int().positive().max(999).optional(),
  // Absent on older Hosts. Simulator input is opt-in and always target-bound.
  androidIme: z.literal("adbKeyboard").optional(),
  simulatorInput: z.enum(["axe", "setup", "incompatible"]).optional(),
  simulatorFamily: z.enum(["iPhone", "iPad"]).optional(),
});
export type NativeDevice = z.infer<typeof NativeDevice>;
// An unidentified emulator could be using any saved AVD. An offline phone
// does not pose the same ambiguity.
export function unidentifiedEmulator(devices: readonly NativeDevice[]) {
  return devices.find((device) => device.kind === "android" && /^emulator-\d+$/.test(device.detail) && !device.avd);
}
export const NativeAvdName = z
  .string()
  .regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/)
  .refine((value) => !value.endsWith(".") && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(value));
export const NativeAndroidImage = z
  .string()
  .regex(/^system-images;android-[1-9]\d{0,2};[a-z0-9_]{1,64};(?:arm64-v8a|x86_64)$/);
export const NativeAvdManager = z.object({
  images: z.array(NativeAndroidImage).max(128),
  install: NativeAndroidImage.optional(),
});
export type NativeAvdManager = z.infer<typeof NativeAvdManager>;
export const NativeInventory = z.object({
  instance: z.string(),
  devices: z.array(NativeDevice),
  // Only requested by clients that understand physical Apple targets.
  apple: z
    .object({
      discovery: z.enum(["available", "setup", "unavailable"]),
      runtimes: z.array(NativeSimulatorRuntime).max(64).optional(),
    })
    .optional(),
  // Omitted by older Hosts. Never probe support by trying an operation.
  management: z.boolean().optional(),
  apkLaunch: z.boolean().optional(),
  androidKeyboard: z.boolean().optional(),
  androidSnapshots: z.boolean().optional(),
  androidPreview: z.boolean().optional(),
  androidVideo: z.boolean().optional(),
  androidContact: z.boolean().optional(),
  androidArtwork: z.boolean().optional(),
  androidFiles: z.boolean().optional(),
  avdManager: NativeAvdManager.optional(),
  issues: z.array(z.enum(["adb", "emulator", "simctl"])),
});
export type NativeInventory = z.infer<typeof NativeInventory>;
// A preview packet starts with a big-endian uint32 byte count. Zero
// confirms the previous frame. Renewal ends a bounded, authenticated read.
export const NATIVE_PREVIEW_TYPE = "application/x-ramulus-device-preview-v1";
export const NATIVE_PREVIEW_RENEW = 0xffffffff;
export const NATIVE_FRAME_MAX_BYTES = 24 * 1024 * 1024;
export const NATIVE_APK_MAX_BYTES = 128 * 1024 * 1024;
export const NATIVE_TEXT_MAX_BYTES = 256;
// adb shell retokenizes input text. Keep the remote token free of control,
// quoting and expansion characters, including adb's literal %s escape.
export function androidInputText(text: string) {
  return /^[a-zA-Z0-9_.,:@/+ =-]+$/.test(text);
}
export const NativeAppId = z
  .string()
  .max(255)
  .regex(/^[a-zA-Z0-9_][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)+$/);
const NativeAppInfo = z.object({
  id: NativeAppId,
  label: z.string().min(1).max(120).optional(),
  version: z.string().min(1).max(48).optional(),
});
export const NativeApps = z.object({
  apps: z.array(NativeAppId).max(4096),
  details: z.array(NativeAppInfo).max(4096).optional(),
});
export type NativeApps = z.infer<typeof NativeApps>;

// Emulator console tokens, never paths or quick-boot state.
export const NativeSnapshotName = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/)
  .refine((name) => !/^default_boot$/i.test(name));
const avdName = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/);
export const NativeSnapshots = z.object({
  snapshots: z
    .array(z.object({ name: NativeSnapshotName, savedAt: z.number().int().nonnegative().optional() }))
    .max(1024),
});
export type NativeSnapshots = z.infer<typeof NativeSnapshots>;
export const NATIVE_FILE_MAX_BYTES = 32 * 1024 * 1024;
export const NATIVE_DOWNLOADS = "/sdcard/Download";
export const NativeFileName = z
  .string()
  .min(1)
  .max(180)
  .regex(/^[\p{L}\p{N}_][\p{L}\p{N}\p{M} _.()+-]*$/u)
  .refine(
    (name) => !/[. ]$/.test(name) && !/[\p{Cc}\p{Cf}]/u.test(name) && new TextEncoder().encode(name).length <= 240,
  );
export const NativeFiles = z.object({
  files: z.array(z.object({ name: NativeFileName, size: z.number().int().nonnegative() })).max(4096),
});
export type NativeFiles = z.infer<typeof NativeFiles>;
export const NativeRead = z.discriminatedUnion("kind", [
  z.strictObject({
    id: target,
    kind: z.literal("screen"),
    previous: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  }),
  z.strictObject({ id: target, kind: z.literal("preview") }),
  z.strictObject({ id: target, kind: z.literal("video"), avd: avdName }),
  z.strictObject({ id: target, kind: z.literal("logs") }),
  z.strictObject({ id: target, kind: z.literal("apps") }),
  z.strictObject({ id: target, kind: z.literal("files"), avd: avdName }),
  z.strictObject({ id: target, kind: z.literal("download"), avd: avdName, name: NativeFileName }),
  z.strictObject({ id: target, kind: z.literal("appIcon"), appId: NativeAppId }),
  z.strictObject({
    id: target,
    kind: z.literal("snapshotImage"),
    avd: avdName,
    name: NativeSnapshotName,
    savedAt: z.number().int().nonnegative(),
  }),
  z.strictObject({ id: target, kind: z.literal("snapshots"), avd: avdName }),
]);
export type NativeRead = z.infer<typeof NativeRead>;
const coordinate = z.number().int().min(0).max(16383);
const dimension = z.number().int().min(1).max(16384);
const point = {
  x: coordinate,
  y: coordinate,
  // Simulator gestures must refer to the frame that was on screen at pointer-down.
  frame: z.strictObject({ width: dimension, height: dimension }).optional(),
};
export const NativeDeviceAction = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("snapshot"),
    id: target,
    avd: avdName,
    name: NativeSnapshotName,
    operation: z.enum(["save", "load", "delete"]),
  }),
  z.strictObject({ kind: z.literal("start"), id: target }),
  z.strictObject({ kind: z.literal("stop"), id: target }),
  z.strictObject({ kind: z.literal("restart"), id: target }),
  z.strictObject({ kind: z.literal("coldBoot"), id: target }),
  z.strictObject({ kind: z.literal("erase"), id: target, confirmName: target }),
  z.strictObject({
    kind: z.literal("app"),
    id: target,
    appId: NativeAppId,
    operation: z.enum(["launch", "terminate", "clear", "uninstall"]),
  }),
  z.strictObject({ kind: z.literal("rotate"), id: target, direction: z.enum(["left", "right", "natural", "auto"]) }),
  z.strictObject({
    kind: z.literal("button"),
    id: target,
    button: z.enum([
      "volumeUp",
      "volumeDown",
      "power",
      "enter",
      "backspace",
      "up",
      "down",
      "left",
      "right",
      "delete",
      "paste",
    ]),
  }),
  z.strictObject({
    kind: z.literal("text"),
    id: target,
    text: z
      .string()
      .min(1)
      .max(NATIVE_TEXT_MAX_BYTES)
      .refine((s) => !/\p{Cc}/u.test(s) && new TextEncoder().encode(s).length <= NATIVE_TEXT_MAX_BYTES),
  }),
  z.strictObject({ kind: z.literal("key"), id: target, key: z.enum(["home", "back", "recent"]) }),
  z.strictObject({ kind: z.literal("tap"), id: target, ...point }),
  z.strictObject({
    kind: z.literal("contact"),
    id: target.regex(/^android:/),
    contact: z.string().uuid(),
    phase: z.enum(["down", "move", "up", "cancel"]),
    x: coordinate,
    y: coordinate,
  }),
  z.strictObject({
    kind: z.literal("swipe"),
    id: target,
    ...point,
    endX: coordinate,
    endY: coordinate,
    duration: z.number().int().min(80).max(1500),
  }),
]);
export type NativeDeviceAction = z.infer<typeof NativeDeviceAction>;
export const NativeAvdAction = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("avdCreate"),
    id: target,
    image: NativeAndroidImage,
    profile: z.enum(["pixel_6", "pixel_tablet"]),
  }),
  z.strictObject({ kind: z.literal("avdCopy"), id: target, name: NativeAvdName }),
  z.strictObject({ kind: z.literal("avdRename"), id: target, name: NativeAvdName }),
  z.strictObject({ kind: z.literal("avdDelete"), id: target, confirmName: NativeAvdName }),
  z.strictObject({ kind: z.literal("avdImage"), id: z.literal("avd:image"), image: NativeAndroidImage }),
]);
export type NativeAvdAction = z.infer<typeof NativeAvdAction>;
export const NativeOperation = z.union([
  NativeSimulatorCreate,
  NativeAvdAction,
  NativeDeviceAction,
  z.strictObject({ kind: z.literal("install"), id: NativeInstallId }),
  z.strictObject({
    kind: z.literal("install"),
    id: z.literal("batch"),
    packages: z
      .array(NativePackage)
      .min(1)
      .max(NativePackage.options.length)
      .refine((ids) => new Set(ids).size === ids.length),
  }),
]);
export type NativeOperation = z.infer<typeof NativeOperation>;
export const NativeOperationKey = z.strictObject({
  instance: z.string().uuid(),
  commandId: z.string().regex(/^c-[0-9a-f-]{32,36}$/),
});
export const NativeRequest = NativeOperationKey.extend({ action: NativeOperation });
export type NativeRequest = z.infer<typeof NativeRequest>;
export const NativeApkRequest = NativeOperationKey.extend({ id: target, open: z.literal(true).optional() });
export type NativeApkRequest = z.infer<typeof NativeApkRequest>;
export const NativeUpload = NativeOperationKey.extend({
  id: target.regex(/^android:/),
  avd: avdName,
  name: NativeFileName,
  replace: z.literal(true).optional(),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});
export type NativeUpload = z.infer<typeof NativeUpload>;
export const NativeInstallItem = z.object({
  id: NativePackage,
  state: z.enum(["waiting", "running", "ok", "present", "manual", "failed", "unknown", "unavailable"]),
});
export type NativeInstallItem = z.infer<typeof NativeInstallItem>;
export const NativeResult = NativeOperationKey.extend({
  state: z.enum(["running", "ok", "failed", "unavailable", "busy", "manual", "unknown", "conflict"]),
  opened: z.boolean().optional(),
  transfer: z.enum(["writing", "checking", "cancelled"]).optional(),
  installing: NativeInstallId.or(z.literal("batch")).optional(),
  items: z.array(NativeInstallItem).max(NativePackage.options.length).optional(),
  component: NativePackage.optional(),
});
export type NativeResult = z.infer<typeof NativeResult>;
export const NativeLogs = z.object({ text: z.string().max(128 * 1024) });
export const NativeRoutes = {
  inventory: "/api/system/cli/native/devices",
  read: "/api/system/cli/native/read",
  perform: "/api/system/cli/native/perform",
  apk: "/api/system/cli/native/apk",
  upload: "/api/system/cli/native/upload",
  cancelUpload: "/api/system/cli/native/upload/cancel",
  result: "/api/system/cli/native/result",
} as const;
