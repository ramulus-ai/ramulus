import type { PluginInstallation } from "@ramulus/core";
import { type CSSProperties, useId, useLayoutEffect, useMemo } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useResolvedTheme } from "../model/use-resolved-theme.ts";
import { type CustomThemePreset, deriveCustomThemeTokens, useUi, useUiStore } from "../state/ui-store.ts";
import { transitionThemePrefs } from "../theme-transition.ts";
import { usePluginHost } from "../workbench/model/plugin-workspace.ts";
import type { PluginTarget } from "./connection.ts";
import { pluginThemePreset } from "./theme.ts";
import { usePluginList } from "./WorkspacePlugins.tsx";

export function PluginThemeSync() {
  const ui = useUiStore();
  const { address, source, sourceCount } = usePluginHost();
  const blocked = source?.capabilities || (!source && sourceCount !== undefined);
  const { target, data, offline } = usePluginList(blocked ? null : address);
  useLayoutEffect(() => {
    if (!target || !data || offline || data.safeMode?.enabled || target.session.aborted) return;
    const pluginThemes = data.items.flatMap((item) => pluginThemePreset(target, item) ?? []);
    ui.setState({ pluginThemes });
    return () => ui.setState({ pluginThemes: [] });
  }, [ui, target, data, offline]);
  return null;
}

export function PluginThemeButton({
  target,
  item,
  disabled,
}: {
  target: PluginTarget;
  item: PluginInstallation;
  disabled: boolean;
}) {
  const t = useT();
  const ui = useUiStore();
  const { appearance } = useResolvedTheme();
  const dark = useUi((s) => s.prefs.darkTheme !== null) && appearance === "dark";
  const selected = useUi((s) => (dark ? s.prefs.darkPluginThemeId : s.prefs.pluginThemeId));
  const theme = pluginThemePreset(target, item);
  if (!theme) return null;
  const active = selected === theme.id;
  const variant = theme[appearance];
  const label = t(active ? "set.appearance.restoreTheme" : "set.appearance.usePluginTheme");
  return (
    <button
      type="button"
      className="btn sm"
      disabled={disabled}
      aria-label={[label, item.title].join(" · ")}
      onClick={(e) => {
        if (target.session.aborted) return;
        const id = active ? null : theme.id;
        transitionThemePrefs(ui, dark ? { darkPluginThemeId: id } : { pluginThemeId: id }, e);
      }}
    >
      <span
        className="plugin-theme-swatch"
        aria-hidden="true"
        style={{ background: `linear-gradient(135deg, ${variant.base} 0 50%, ${variant.accent} 50%)` }}
      />
      {label}
    </button>
  );
}

function Preview({ theme, mode }: { theme: CustomThemePreset; mode: "light" | "dark" }) {
  const derived = useMemo(() => deriveCustomThemeTokens(theme[mode], mode), [theme, mode]);
  const style = {
    "--tp-sb": derived.sidebar,
    "--tp-bg": derived.surface,
    "--tp-card": derived.raised,
    "--tp-ac": derived.button,
    "--tp-fg": derived.text,
  } as CSSProperties;
  return (
    <span className="theme-prev" style={style} aria-hidden="true">
      <span className="tp-sb" />
      <span className="tp-main">
        <em />
        <u />
        <u />
      </span>
    </span>
  );
}

export function PluginThemeCards({ darkSlot, mode }: { darkSlot: boolean; mode: "light" | "dark" }) {
  const themes = useUi((s) => s.pluginThemes);
  const ui = useUiStore();
  const t = useT();
  const name = useId();
  const selected = useUi((s) => (darkSlot ? s.prefs.darkPluginThemeId : s.prefs.pluginThemeId));
  if (!themes.length) return null;
  const label = t("set.appearance.pluginThemes");
  const choose = (id: string | null, origin: HTMLElement | null) => {
    transitionThemePrefs(ui, darkSlot ? { darkPluginThemeId: id } : { pluginThemeId: id }, origin);
  };
  return (
    <div className="cts-wrap">
      <div className="cts-head">
        <div className="cts-head-copy">
          <b>{label}</b>
        </div>
        {themes.some((theme) => theme.id === selected) && (
          <button className="btn xs ghost" type="button" onClick={(e) => choose(null, e.currentTarget)}>
            {t("set.appearance.restoreTheme")}
          </button>
        )}
      </div>
      <div className="theme-cards" role="radiogroup" aria-label={label}>
        {themes.map((theme) => (
          <label key={theme.id} className="theme-card">
            <input
              type="radio"
              name={name}
              checked={theme.id === selected}
              onChange={(e) => choose(theme.id, e.currentTarget.closest(".theme-card"))}
            />
            <Preview theme={theme} mode={mode} />
            <span className="theme-card-foot">
              <b dir="auto" title={theme.name}>
                {theme.name}
              </b>
              <span className="theme-check" aria-hidden="true">
                <Icon name="check" cls="xs" />
              </span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}
