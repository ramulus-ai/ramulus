import type {
  PluginGithubOrigin,
  PluginRegistryEntry,
  PluginRegistryMode,
  PluginRegistryPage,
  PluginRegistrySelection,
  PluginSourceBundle,
} from "@ramulus/core";
export interface SourceRegistry {
  readonly contributions?: boolean;
  list(mode: PluginRegistryMode, signal?: AbortSignal): Promise<PluginRegistryPage>;
  load(
    target: PluginRegistrySelection,
    scope: string,
    signal: AbortSignal,
  ): Promise<{
    bundle: PluginSourceBundle;
    origin?: PluginGithubOrigin;
    entry: Pick<PluginRegistryEntry, "id" | "path" | "attribution" | "license" | "sourceDigest" | "bundleDigest">;
  }>;
  /** Check the most recent verified index synchronously at the import commit. */
  listed(selection: PluginRegistrySelection): boolean;
  clear(): void;
}
