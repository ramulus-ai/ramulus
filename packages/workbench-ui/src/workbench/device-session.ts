import type { NativeDevice } from "@ramulus/core";
import { useSyncExternalStore } from "react";

// A saved emulator and its live transport share only the verified AVD name.
// Keep these hints in the connected client's memory. Never retain pixels here.
function identity(device: NativeDevice) {
  return device.avd ? `avd:${device.avd}` : device.id;
}

type BootState = "running" | "checking" | "unresolved";

export class DeviceSession {
  private readonly listeners = new Set<() => void>();
  private boots = new Map<string, BootState>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly sizes = new Map<string, number>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  snapshot = () => this.boots;

  boot(device: NativeDevice) {
    return this.boots.get(identity(device));
  }

  private setBoot(key: string, state?: BootState) {
    if (this.boots.get(key) === state) return;
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    if (state === "checking")
      this.timers.set(
        key,
        setTimeout(() => this.setBoot(key, "unresolved"), 90000),
      );
    this.boots = new Map(this.boots);
    if (state) this.boots.set(key, state);
    else this.boots.delete(key);
    for (const listener of this.listeners) listener();
  }

  begin(device: NativeDevice) {
    const key = identity(device);
    if (this.boots.has(key)) return;
    this.setBoot(key, "running");
    return (unknown: boolean) => {
      this.setBoot(key, unknown ? "checking" : undefined);
    };
  }

  reconcile(devices: readonly NativeDevice[]) {
    for (const device of devices) {
      if (device.state === "ready" && this.boot(device) !== "running") this.setBoot(identity(device));
    }
  }

  acknowledge(keys: readonly string[]) {
    for (const key of keys) if (this.boots.get(key) === "unresolved") this.setBoot(key);
  }

  ratio(device: NativeDevice) {
    return this.sizes.get(identity(device));
  }

  remember(device: NativeDevice, width: number, height: number) {
    if (!(width > 0 && height > 0)) return;
    const key = identity(device);
    if (this.sizes.get(key) === width / height) return;
    this.sizes.delete(key);
    if (this.sizes.size >= 64) {
      const oldest = this.sizes.keys().next().value;
      if (oldest !== undefined) this.sizes.delete(oldest);
    }
    this.sizes.set(key, width / height);
  }
}

const sessions = new WeakMap<object, { scope: string; instance: string | undefined; session: DeviceSession }>();
export function useDeviceSession(client: object, scope: string, instance: string | undefined) {
  let current = sessions.get(client);
  if (!current || current.scope !== scope || (instance && current.instance !== instance)) {
    current = { scope, instance, session: new DeviceSession() };
    sessions.set(client, current);
  }
  const { session } = current;
  const boots = useSyncExternalStore(session.subscribe, session.snapshot);
  return { session, boots };
}
