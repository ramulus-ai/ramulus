import type { PluginDirectoryPage, PluginDirectorySelection, PluginSourceBundle } from "@ramulus/core";

export interface PluginDirectory {
  readonly sourceId: string;
  readonly name: string;
  list(after: string | undefined, signal: AbortSignal): Promise<PluginDirectoryPage>;
  read(selection: PluginDirectorySelection, signal: AbortSignal): Promise<PluginSourceBundle>;
}
