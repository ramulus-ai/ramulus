import { lstat, readdir, stat } from "node:fs/promises";
import {
  createEntry,
  deleteEntry,
  readText,
  readWorkspaceTree,
  renameEntry,
  resolveMutationTarget,
  resolveWorkspaceDirectory,
  writeText,
} from "../workspace/files.ts";
import type { PluginFileOperations } from "../application/plugins/ports.ts";

/** Stateless infrastructure adapter bound by the hot HTTP server layer. */
export const pluginFileOperations: PluginFileOperations = {
  resolveWorkspaceDirectory,
  resolveMutationTarget,
  readWorkspaceTree,
  readText,
  lstat,
  stat,
  readDirectory: async (path) => readdir(path),
  createEntry,
  writeText,
  renameEntry,
  deleteEntry,
};
