import type { NativeDeviceAction } from "@ramulus/core";

type Motion = Extract<NativeDeviceAction, { kind: "contact" }>;
type Send = (phase: Motion["phase"], x: number, y: number) => Promise<void>;
type Held = {
  contact: string;
  timer?: ReturnType<typeof setTimeout>;
};

// Only one pointer can own a transport. A vanished client must not leave a
// finger down, or let a late move reach the next drag on that device.
export class DeviceContacts {
  private held = new Map<string, Held>();
  active(id: string) {
    return this.held.has(id);
  }
  async send(input: Motion, send: Send) {
    const { id, contact, phase, x, y } = input;
    const last = this.held.get(id);
    if (phase === "down" ? !!last : !last || last.contact !== contact || !last.timer) throw new Error("unavailable");
    clearTimeout(last?.timer);
    const current: Held = { contact };
    this.held.set(id, current);
    const cancel = async () => {
      if (this.held.get(id) !== current) return;
      delete current.timer;
      try {
        await send("cancel", x, y);
      } catch {
        /* The exact transport may already have disappeared. */
      } finally {
        this.held.delete(id);
      }
    };
    try {
      await send(phase, x, y);
    } catch (error) {
      // A rejected preflight never put a finger down. An interrupted write
      // may have reached the device and still needs a best-effort release.
      if (phase === "cancel" || (phase === "down" && error instanceof Error && error.message === "unavailable"))
        this.held.delete(id);
      else await cancel();
      throw error;
    }
    if (phase === "up" || phase === "cancel") {
      this.held.delete(id);
      return;
    }
    current.timer = setTimeout(() => void cancel(), 3000);
    current.timer.unref();
  }
}
