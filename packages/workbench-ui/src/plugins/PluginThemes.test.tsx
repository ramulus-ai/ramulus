import type { PluginInstallation } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { createCustomThemeFromPalette, createUiStore, extractSyncedPrefs, UiContext } from "../state/ui-store.ts";
import { resolveThemeSelection, transitionThemePrefs } from "../theme-transition.ts";
import type { PluginTarget } from "./connection.ts";
import { PluginThemeButton, PluginThemeCards } from "./PluginThemes.tsx";
import { pluginThemePreset, withPluginThemes } from "./theme.ts";

const target = {
  operator: true,
  workspaceId: "w1",
  sourceHost: { hostId: "host", dataEpoch: "epoch" },
  session: new AbortController().signal,
} as PluginTarget;
const item: PluginInstallation = {
  installationId: "p1",
  installedGeneration: 1,
  generation: 2,
  workspaceId: "w1",
  origin: "private",
  title: "Sage",
  status: "active",
  actions: ["open"],
  digest: "a".repeat(64),
  theme: {
    light: { base: "#ecfbe0", accent: "#348455" },
    dark: { base: "#123821", accent: "#bcf984", contrast: 70 },
  },
};

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.customTheme;
  delete document.documentElement.dataset.customThemeRev;
});

it("applies and restores a plugin theme without changing the personal palette or its sync document", () => {
  const ui = createUiStore(null);
  const personal = createCustomThemeFromPalette("rose", "Mine");
  const theme = pluginThemePreset(target, item);
  if (!theme) throw new Error("Missing theme");
  const { prefs } = ui.getState();
  ui.setState({ pluginThemes: [theme], prefs: { ...prefs, customThemeId: personal.id, customThemes: [personal] } });
  const synced = extractSyncedPrefs(ui.getState().prefs, 1);
  const active = () =>
    resolveThemeSelection(withPluginThemes(ui.getState().prefs, ui.getState().pluginThemes), "light").custom;
  const view = render(
    <UiContext.Provider value={ui}>
      <I18nProvider i18n={createI18n("en")}>
        <PluginThemeButton target={target} item={item} disabled={false} />
        <PluginThemeCards darkSlot={false} mode="light" />
      </I18nProvider>
    </UiContext.Provider>,
  );
  expect(active()).toEqual(personal);
  fireEvent.click(view.getByRole("button", { name: "Apply theme · Sage" }));
  expect(active()).toEqual(theme);
  expect(document.documentElement.dataset.customTheme).toBe("true");
  const card = view.getByRole("radio", { name: "Sage" }) as HTMLInputElement;
  expect(card.checked).toBe(true);
  expect(extractSyncedPrefs(ui.getState().prefs, 1)).toEqual(synced);
  fireEvent.click(view.getByRole("button", { name: "Restore previous theme" }));
  expect(active()).toEqual(personal);
  expect(card.checked).toBe(false);
  fireEvent.click(card);
  expect(active()).toEqual(theme);
  fireEvent.click(view.getByRole("button", { name: "Restore previous theme · Sage" }));
  expect(active()).toEqual(personal);
});

it("tracks updates across workspaces of the same Host and falls back for revoked, replaced and reinstalled sources", () => {
  const theme = pluginThemePreset(target, item);
  if (!theme || !item.theme) throw new Error("Missing theme");
  expect(theme.light.contrast).toBe(50);
  expect(theme.dark.contrast).toBe(70);
  const ui = createUiStore(null);
  const prefs = { ...ui.getState().prefs, darkTheme: "iris" as const, darkPluginThemeId: theme.id };
  const next = pluginThemePreset(
    { ...target, workspaceId: "w2" },
    {
      ...item,
      workspaceId: "w2",
      generation: 3,
      theme: { ...item.theme, dark: { ...item.theme.dark, accent: "#89ffee" } },
    },
  );
  if (!next) throw new Error("Missing update");
  expect(resolveThemeSelection(withPluginThemes(prefs, [next]), "dark").custom?.dark.accent).toBe("#89ffee");
  expect(resolveThemeSelection(withPluginThemes(prefs, [next]), "light").custom).toBeNull();
  const otherHost = pluginThemePreset({ ...target, sourceHost: { hostId: "host", dataEpoch: "reset" } }, item);
  const reinstalled = pluginThemePreset(target, { ...item, installedGeneration: 3, generation: 3 });
  if (!otherHost || !reinstalled) throw new Error("Missing new themes");
  expect(withPluginThemes(prefs, [otherHost, reinstalled])).toBe(prefs);
  expect(withPluginThemes(prefs, [])).toBe(prefs);
  expect(pluginThemePreset(target, { ...item, status: "disabled" })).toBeNull();
  expect(pluginThemePreset(target, { ...item, unavailable: "incompatible_contract" })).toBeNull();
  expect(pluginThemePreset({ ...target, operator: false }, item)).toBeNull();
  ui.setState({ prefs, pluginThemes: [next] });
  transitionThemePrefs(ui, { darkTheme: "neutral", darkCustomThemeId: null });
  expect(ui.getState().prefs.darkPluginThemeId).toBeNull();
});
