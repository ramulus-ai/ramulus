import type { PluginPackage } from "./catalog.ts";
import { reject } from "./context.ts";
import type { PluginStore } from "./ports.ts";

export function preferenceKey(pkg: PluginPackage, subject: string, key: string) {
  const { installationId, workspaceId } = pkg.installation;
  return {
    workspace: workspaceId,
    installation: installationId,
    subject,
    key: `script.1.open.${key}`,
  };
}

export function readPreferences(store: PluginStore, pkg: PluginPackage, subject: string) {
  const values: Record<string, boolean> = {};
  const revisions = new Map<string, number>();
  for (const key of pkg.script?.flagKeys ?? []) {
    const saved = store.state(preferenceKey(pkg, subject, key));
    if (!saved) continue;
    revisions.set(key, saved.revision);
    if (saved.value === "true" || saved.value === "false") values[key] = saved.value === "true";
  }
  return { values, revisions };
}

export function updatePreference(
  store: PluginStore,
  pkg: PluginPackage,
  subject: string,
  key: string,
  revision: number,
  value: boolean,
) {
  const handle = preferenceKey(pkg, subject, key);
  if ((store.state(handle)?.revision ?? 0) !== revision) reject("state_conflict");
  try {
    return store.setState(handle, revision, String(value));
  } catch (error) {
    if (error instanceof Error && error.message === "quota_exceeded") reject("quota_exceeded");
    throw error;
  }
}
