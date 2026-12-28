import type {
  PluginGithubOrigin,
  PluginRegistryMode,
  PluginRegistryPage,
  PluginRegistrySelection,
  PluginSourceBundle,
} from "@ramulus/core";
export interface SourceRegistry {
  list(mode: PluginRegistryMode): Promise<PluginRegistryPage>;
  load(
    target: PluginRegistrySelection,
    scope: string,
    signal: AbortSignal,
  ): Promise<{ bundle: PluginSourceBundle; origin?: PluginGithubOrigin }>;
  clear(): void;
}
