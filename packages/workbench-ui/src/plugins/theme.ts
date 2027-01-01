import type { PluginInstallation, PluginTheme } from "@ramulus/core";
import type { CustomThemePreset } from "../state/custom-themes.ts";
import type { Prefs } from "../state/ui-store.ts";
import type { PluginTarget } from "./connection.ts";

// Only the selection is local. Palette seeds are always read back from the current
// Host catalog and never copied into the user's portable Theme Studio presets.
export function pluginThemePreset(
  target: Pick<PluginTarget, "sourceHost" | "workspaceId" | "operator">,
  item: PluginInstallation,
): CustomThemePreset | null {
  const { sourceHost } = target;
  const { theme, installedGeneration } = item;
  if (
    !sourceHost ||
    !target.operator ||
    target.workspaceId !== item.workspaceId ||
    !theme ||
    !installedGeneration ||
    installedGeneration > item.generation ||
    item.status !== "active" ||
    item.unavailable ||
    item.origin !== "private"
  )
    return null;
  const variant = ({ base, accent, contrast }: PluginTheme["light"]) => ({ base, accent, contrast: contrast ?? 50 });
  return {
    id: JSON.stringify([sourceHost.hostId, sourceHost.dataEpoch, item.installationId, installedGeneration]),
    name: item.title,
    light: variant(theme.light),
    dark: variant(theme.dark),
    updatedAt: item.generation,
  };
}

/** Derive presentation without ever writing the projection to preferences. */
export function withPluginThemes<
  P extends Pick<Prefs, "customThemes" | "customThemeId" | "darkCustomThemeId" | "pluginThemeId" | "darkPluginThemeId">,
>(prefs: P, themes: readonly CustomThemePreset[]): P {
  const light = themes.find((p) => p.id === prefs.pluginThemeId);
  const dark = themes.find((p) => p.id === prefs.darkPluginThemeId);
  if (!light && !dark) return prefs;
  return {
    ...prefs,
    customThemes: [...prefs.customThemes, ...themes],
    customThemeId: light?.id ?? prefs.customThemeId,
    darkCustomThemeId: dark?.id ?? prefs.darkCustomThemeId,
  };
}
