import type { StudioCapture } from "@ramulus/core";
import type { ComputerActor, StudioRecordingMonitor } from "../computer/coordinator.ts";
import type { HostInstance } from "../host.ts";
import { StudioAssetIndex } from "./asset-index.ts";

type Job = { controller: AbortController; done: Promise<void>; ownerAgentId: string | null };
type Recording = {
  actor: ComputerActor;
  session: string;
  dir: string;
  start: number;
  capture: StudioCapture;
  monitor?: StudioRecordingMonitor;
  recovering?: boolean;
  interruptDispatched?: boolean;
  controls?: { timer: ReturnType<typeof setTimeout>; expired: boolean; close: () => Promise<void> } | undefined;
  take: string;
};

// Keep active sessions, in-flight jobs and their locks across HTTP handler reloads.
// The kernel must not import the command or workspace handlers used by Studio.
class StudioRuntime {
  readonly assets = new StudioAssetIndex();
  // A durable recording checkpoint can precede the native acknowledgement.
  readonly starting = new Set<string>();
  readonly recordings = new Map<string, Recording>();
  readonly jobs = new Map<string, Job>();
  readonly cameraWrites = new Map<string, { done: Promise<void>; queued: number }>();
  readonly busy = new Set<string>();
  disposed = false;

  // A renderer can disappear between starting the recorder and handing the
  // session to Desktop. A delayed reply, read or retry never extends the grace
  // period. Keep the timer with the live take across HTTP handler reloads.
  guardControls(key: string, id: string, close: () => Promise<void>) {
    const live = this.recordings.get(key);
    if (!live) return;
    const expire = async () => {
      const guard = live.controls;
      if (!guard || this.disposed || this.recordings.get(key) !== live) return;
      guard.expired = true;
      if (!this.busy.has(id)) {
        this.busy.add(id);
        try {
          await close();
          this.forget(key);
          return;
        } catch {
          // A lost close reply must never grant control or target another take.
        } finally {
          this.busy.delete(id);
        }
      }
      if (!this.disposed && live.controls === guard) {
        guard.timer = setTimeout(expire, 1000);
        guard.timer.unref?.();
      }
    };
    const timer = setTimeout(expire, 15000);
    timer.unref?.();
    live.controls = { timer, expired: false, close };
  }

  confirmControls(live: Recording) {
    if (live.controls?.expired) return false;
    clearTimeout(live.controls?.timer);
    live.controls = undefined;
    return true;
  }

  forget(key: string) {
    clearTimeout(this.recordings.get(key)?.controls?.timer);
    this.recordings.delete(key);
  }

  async shutdown() {
    this.disposed = true;
    const closing = [];
    for (const live of this.recordings.values()) {
      if (!live.controls) continue;
      clearTimeout(live.controls.timer);
      if (!live.controls.expired) closing.push(live.controls.close());
    }
    const jobs = Array.from(this.jobs.values());
    for (const job of jobs) job.controller.abort();
    await Promise.allSettled([
      ...closing,
      ...jobs.map((j) => j.done),
      ...Array.from(this.cameraWrites.values(), (w) => w.done),
    ]);
  }
}

const runtimes = new WeakMap<HostInstance, StudioRuntime>();
export function studioRuntime(host: HostInstance) {
  let runtime = runtimes.get(host);
  if (!runtime) {
    runtime = new StudioRuntime();
    runtimes.set(host, runtime);
  }
  return runtime;
}
