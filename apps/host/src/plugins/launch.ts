import type { HostOptions } from "../host.ts";

type SourceOptions = Pick<HostOptions, "loadPrivatePlugins">;

// Fix the sole loader before importing main. Ordinary entry points have
// neither the loader nor imports of the private runtime and installers.
let options: SourceOptions | undefined;
let started = false;
export function provideScriptRuntime(loadPrivatePlugins: NonNullable<HostOptions["loadPrivatePlugins"]>) {
  if (started || options) throw new Error("Plugin runtime is already fixed for this Host");
  options = { loadPrivatePlugins };
}

export function takePluginOptions(): SourceOptions {
  if (started) throw new Error("Host entry already started");
  started = true;
  const supplied = options;
  options = undefined;
  return supplied ?? {};
}
