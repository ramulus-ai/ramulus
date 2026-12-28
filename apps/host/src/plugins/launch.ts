import type { HostOptions } from "../host.ts";

type SourceOptions = Pick<HostOptions, Extract<keyof HostOptions, `plugin${string}`>>;

// The source launcher supplies a fixed set of adapters before importing main.
// Ordinary Host entry points have no imports of the runtime or its installers.
let options: SourceOptions | undefined;
let started = false;
export function provideScriptRuntime(value: SourceOptions & Required<Pick<HostOptions, "pluginScripts">>) {
  if (started || options) throw new Error("Plugin runtime is already fixed for this Host");
  options = value;
}

export function takePluginOptions(): SourceOptions {
  if (started) throw new Error("Host entry already started");
  started = true;
  const supplied = options;
  options = undefined;
  return supplied ?? {};
}
