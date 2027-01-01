import { createHash, randomUUID } from "node:crypto";
import type { NativeApkRequest, NativeOperation, NativeRequest, NativeResult, NativeUpload } from "@ramulus/core";
import { avdHome, deviceFiles, installApk } from "./android-devices.ts";
import { manageAvd } from "./device-avds.ts";
import { uploadFile } from "./device-files.ts";
import type { RuntimeManager } from "./manager.ts";
import { controlDevice, createSimulator, inventory, SimulatorScreens } from "./native-devices.ts";
import { type InstallProgress, installNative } from "./native-installer.ts";

type Key = Pick<NativeRequest, "instance" | "commandId">;
type Entry = { payload: string; result: NativeResult; lock: string; done?: Promise<void> };
type Execute = (
  input: NativeOperation,
  progress: InstallProgress,
  screens: SimulatorScreens,
) => Promise<NativeResult["state"]>;

// These are transient OS operations. Scope receipts to one running Host, so a
// lost response cannot replay an input command after a restart. No frames,
// device logs or subprocess output ever enter SQLite or the event stream.
export class NativeOperations {
  readonly instance = randomUUID();
  readonly screens = new SimulatorScreens();
  private readonly entries = new Map<string, Entry>();
  private readonly uploads = new Map<string, AbortController>();
  private readonly earlyCancellations = new Set<string>();
  private readonly execute: Execute;
  constructor(execute: Execute) {
    this.execute = execute;
  }
  result({ instance, commandId }: Key): NativeResult {
    const known = instance === this.instance && this.entries.get(commandId);
    return known ? known.result : { instance, commandId, state: "unknown" };
  }
  installation(): NativeResult | undefined {
    return [...this.entries.values()].find((e) => e.result.installing && e.result.state === "running")?.result;
  }
  async submit(request: NativeRequest) {
    const receipt = this.perform(request);
    if (
      receipt.state === "running" &&
      ["tap", "key", "swipe", "contact", "button", "text", "rotate"].includes(request.action.kind)
    ) {
      // Let normal input complete in one round trip. Slow operations can still
      // be recovered with the original command id.
      const done = this.entries.get(request.commandId)?.done;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          done,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    return receipt;
  }
  perform({ action, instance, commandId }: NativeRequest): NativeResult {
    // Keep text and package names out of the receipt cache.
    const payload = createHash("sha256").update(JSON.stringify(action)).digest("hex");
    return this.reserve(
      { instance, commandId },
      action.kind === "install" || action.kind === "avdImage"
        ? "install"
        : action.id.startsWith("avd:")
          ? "avd"
          : action.id,
      payload,
      (result) => {
        if (action.kind !== "install" && action.kind !== "contact" && this.screens.contacts.active(action.id))
          return Promise.resolve("busy" as const);
        if (action.kind === "install") {
          result.installing = action.id;
          if (action.id === "batch") result.items = action.packages.map((id) => ({ id, state: "waiting" as const }));
        }
        return this.execute(
          action,
          (component, state = "running") => {
            result.component = component;
            const item = result.items?.find((entry) => entry.id === component);
            if (item) item.state = state;
          },
          this.screens,
        );
      },
    );
  }
  apk({ instance, commandId, id, open }: NativeApkRequest, bytes: Buffer, env: NodeJS.ProcessEnv) {
    const payload = createHash("sha256")
      .update(JSON.stringify(["apk", id, !!open]))
      .update(bytes)
      .digest("hex");
    return this.reserve({ instance, commandId }, id, payload, (result) =>
      this.screens.contacts.active(id)
        ? Promise.resolve("busy" as const)
        : installApk(env, id, bytes, open ? result : undefined),
    );
  }
  cancelUpload(key: Key) {
    if (key.instance !== this.instance) return this.result(key);
    if (this.entries.has(key.commandId)) {
      this.uploads.get(key.commandId)?.abort();
    } else {
      // The cancel request can overtake a multipart body. Keep only IDs and
      // leave the outcome unknown until the Host actually sees that upload.
      this.earlyCancellations.add(key.commandId);
      if (this.earlyCancellations.size > 1024) {
        const oldest = this.earlyCancellations.values().next().value;
        if (oldest) this.earlyCancellations.delete(oldest);
      }
    }
    return this.result(key);
  }
  upload(input: NativeUpload, bytes: Buffer, env: NodeJS.ProcessEnv) {
    const { instance, commandId, id, avd } = input;
    const payload = createHash("sha256")
      .update(JSON.stringify(["upload", id, avd, input.name, input.digest, !!input.replace]))
      .update(bytes)
      .digest("hex");
    return this.reserve({ instance, commandId }, id, payload, async (result) => {
      if (this.earlyCancellations.delete(commandId)) {
        result.transfer = "cancelled";
        return "failed";
      }
      if (this.screens.contacts.active(id) || this.uploads.size >= 2) return "busy";
      const controller = new AbortController();
      this.uploads.set(commandId, controller);
      try {
        const run = await deviceFiles(env, id, avd, controller.signal);
        return await uploadFile(run, input, bytes, result, controller.signal);
      } catch {
        if (controller.signal.aborted) result.transfer = "cancelled";
        return "failed";
      } finally {
        this.uploads.delete(commandId);
      }
    });
  }
  private reserve(
    { instance, commandId }: Key,
    lock: string,
    payload: string,
    run: (result: NativeResult) => Promise<NativeResult["state"]>,
  ): NativeResult {
    const key = { instance, commandId };
    if (instance !== this.instance) return { ...key, state: "unknown" };
    const entry = this.entries.get(commandId);
    if (entry) return entry.payload === payload ? entry.result : { ...key, state: "conflict" };
    if ([...this.entries.values()].some((e) => e.lock === lock && e.result.state === "running"))
      return { ...key, state: "busy" };
    if (this.entries.size >= 1024) {
      const first = [...this.entries].find(([, e]) => e.result.state !== "running");
      if (!first) return { ...key, state: "busy" };
      this.entries.delete(first[0]);
    }
    const result: NativeResult = {
      ...key,
      state: "running",
    };
    const pending: Entry = { payload, lock, result };
    this.entries.set(commandId, pending);
    pending.done = run(result).then(
      (state) => {
        result.state = state;
      },
      (err: unknown) => {
        result.state =
          err instanceof Error && err.message === "unavailable"
            ? "unavailable"
            : err instanceof Error && err.message === "interrupted"
              ? "unknown"
              : "failed";
      },
    );
    return result;
  }
}

type Manager = Pick<RuntimeManager, "resolveEnv" | "nativeBinDir">;
const sessions = new WeakMap<Manager, NativeOperations>();
export function nativeOperations(manager: Manager) {
  let existing = sessions.get(manager);
  if (!existing) {
    existing = new NativeOperations((action, progress, screens) =>
      action.kind === "install"
        ? installNative(
            action.id === "batch" ? action.packages : action.id,
            manager.resolveEnv(),
            manager.nativeBinDir,
            progress,
          )
        : action.kind === "avdCreate" ||
            action.kind === "avdCopy" ||
            action.kind === "avdRename" ||
            action.kind === "avdDelete" ||
            action.kind === "avdImage"
          ? manageAvd(manager.resolveEnv(), avdHome(manager.resolveEnv()), action, () =>
              inventory(manager.resolveEnv(), ""),
            )
          : action.kind === "simCreate"
            ? createSimulator(manager.resolveEnv(), action)
            : controlDevice(manager.resolveEnv(), action, screens),
    );
    sessions.set(manager, existing);
  }
  return existing;
}
