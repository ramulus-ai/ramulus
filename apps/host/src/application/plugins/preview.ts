import { type Command, isPluginCommand } from "@ramulus/core";

// The packager fixes this flag in both Host and CLI bundles. Only unbundled
// development defaults to the preview. A client cannot opt a Host into it.
declare const __RAMULUS_PLUGIN_PREVIEW__: boolean;
export const pluginPreview = typeof __RAMULUS_PLUGIN_PREVIEW__ === "undefined" || __RAMULUS_PLUGIN_PREVIEW__;

export function unavailablePluginCommand(cmd: Command) {
  return !pluginPreview && (isPluginCommand(cmd) || (cmd.type === "agent.create" && !!cmd.pluginDraft));
}
