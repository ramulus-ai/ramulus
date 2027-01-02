export { remotePluginBuild, restrictedPluginBuild as storeBuild } from "@ramulus/core";

// Navigation is fixed by the client build. Only the Host can authorize execution.
export function hasPluginPreview(distribution: string, version: string, privateBuild: boolean, dev: boolean) {
  if (distribution === "nightly") return !version || /^\d+\.\d+\.\d+-nightly\.\d+$/.test(version);
  return !distribution && (!version || version === "0.0.1") && (dev || privateBuild);
}

export const pluginPreview = hasPluginPreview(
  import.meta.env?.VITE_RAMULUS_DISTRIBUTION ?? "",
  import.meta.env?.VITE_RAMULUS_RELEASE_VERSION ?? "",
  import.meta.env?.VITE_RAMULUS_PRIVATE_PLUGINS === "1",
  import.meta.env?.DEV === true,
);
