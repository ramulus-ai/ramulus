import { type HostClient, HostRequestError, newCommandId } from "@ramulus/client";
import type { NativeOperation, NativeResult } from "@ramulus/core";

export type ApkInstall = { kind: "apk"; id: string; file: File; open?: true };
type Devices = NonNullable<HostClient["nativeDevices"]>;

// Recovery only queries the original receipt. In particular never resubmit a
// gesture, even if the device has disappeared and come back with the same name.
export async function runNative(
  devices: Devices,
  instance: string,
  action: NativeOperation | ApkInstall,
  signal: AbortSignal,
  progress?: (component: NonNullable<NativeResult["component"]>) => void,
): Promise<NativeResult> {
  const key = { instance, commandId: newCommandId() };
  let result: NativeResult | undefined;
  try {
    if (action.kind === "apk") {
      if (!devices.installApk) return { ...key, state: "unavailable" };
      result = await devices.installApk(
        { ...key, id: action.id, ...(action.open ? { open: true } : {}) },
        action.file,
        signal,
      );
    } else result = await devices.perform({ ...key, action }, signal);
  } catch (e) {
    if (e instanceof HostRequestError && [401, 403, 404].includes(e.status)) return { ...key, state: "unavailable" };
    if (e instanceof HostRequestError && [400, 413].includes(e.status)) return { ...key, state: "failed" };
  }
  return waitNative(devices, key, action.kind, signal, result, progress);
}

export async function waitNative(
  devices: Devices,
  key: Pick<NativeResult, "instance" | "commandId">,
  kind: NativeOperation["kind"] | "apk" | "upload",
  signal: AbortSignal,
  initial?: NativeResult,
  progress?: (component: NonNullable<NativeResult["component"]>) => void,
  transfer?: (phase: NonNullable<NativeResult["transfer"]>) => void,
): Promise<NativeResult> {
  let result = initial;
  const deadline =
    Date.now() + (kind === "install" || kind === "avdImage" ? 1800000 : kind === "restart" ? 250000 : 210000);
  let polls = 0;
  let failures = 0;
  while (!signal.aborted && Date.now() < deadline) {
    if (result && result.state !== "running") return result;
    if (result?.component) progress?.(result.component);
    if (result?.transfer) transfer?.(result.transfer);
    const delay =
      kind === "install" || kind === "avdImage"
        ? Math.min(3000, 1000 + polls++ * 250)
        : ["start", "stop", "restart", "coldBoot", "erase", "apk", "snapshot"].includes(kind)
          ? 650
          : Math.min(1000, 120 + polls++ * 120);
    await new Promise((resolve) => setTimeout(resolve, failures ? 900 : delay));
    if (signal.aborted) break;
    try {
      result = await devices.result(key, signal);
      failures = 0;
    } catch {
      if (++failures >= (kind === "install" ? 10 : 3)) break;
    }
  }
  return { ...key, state: "unknown" };
}
