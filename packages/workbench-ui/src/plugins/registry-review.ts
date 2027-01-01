import { reviewPluginRegistry } from "@ramulus/client";
import type { PluginRegistryEntry, PluginRegistryPage } from "@ramulus/core";
import { hashSource } from "./community-files.ts";
import type { PluginTarget } from "./connection.ts";

export function reviewRegistry(
  target: PluginTarget,
  page: PluginRegistryPage,
  entry: PluginRegistryEntry,
  signal = target.session,
) {
  return reviewPluginRegistry(target, page, entry, hashSource, signal);
}
