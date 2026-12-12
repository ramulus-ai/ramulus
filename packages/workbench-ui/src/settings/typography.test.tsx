import { createHostStore } from "@ramulus/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import {
  applyTypographyPresetToPrefs,
  defaultPrefs,
  defaultTypographyPrefs,
  detectTypographyPreset,
  requiredBundledFonts,
  resolveCodeFontStack,
  resolveProseFontStack,
  resolveTerminalFontStack,
  resolveUiFontStack,
  sanitizeFontFamilyInput,
  sanitizeTypographyPrefs,
  TYPOGRAPHY_PRESETS,
} from "../state/ui-store.ts";
import { preloadSettings, Workbench } from "../Workbench.tsx";
import "./Settings.tsx";
import "./TypographyPage.tsx";

beforeAll(() => preloadSettings(), 30_000);

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-density");
  document.documentElement.removeAttribute("data-reading-width");
  document.documentElement.removeAttribute("data-text-scale");
  document.documentElement.removeAttribute("data-code-ligatures");
  document.documentElement.removeAttribute("data-font-smoothing");
  localStorage.clear();
});

describe("Typography model & resolvers", () => {
  it("sanitizes custom font names safely against CSS injection", () => {
    expect(sanitizeFontFamilyInput("Maple Mono NF CN")).toBe("Maple Mono NF CN");
    expect(sanitizeFontFamilyInput('  "Inter"; background: url(javascript:alert(1)); }  ')).toBe(
      "Inter background: javascript:alert 1",
    );
    expect(sanitizeFontFamilyInput("LXGW WenKai, Songti SC, serif")).toBe("LXGW WenKai, Songti SC, serif");
    expect(sanitizeFontFamilyInput("   ")).toBe("");
  });

  it("resolves 4-role font stacks with CJK & optional Nerd Font fallback cleanly", () => {
    const def = defaultTypographyPrefs();
    expect(requiredBundledFonts(def)).toEqual([]);
    expect(resolveUiFontStack(def)).toContain("PingFang SC");
    expect(resolveProseFontStack(def)).toBe(resolveUiFontStack(def));
    expect(resolveCodeFontStack(def)).toContain("Sarasa Term SC");
    expect(resolveTerminalFontStack(def)).toContain("Symbols Nerd Font Mono");
    expect(resolveTerminalFontStack({ ...def, terminalNerdFallback: false })).not.toContain("Symbols Nerd Font Mono");

    const editorial = sanitizeTypographyPrefs({
      uiFont: "inter",
      proseFont: "editorial-serif",
      codeFont: "jetbrains-mono",
      terminalFont: "fira-code",
    });
    expect(requiredBundledFonts(editorial)).toEqual(["inter", "newsreader", "jetbrains-mono", "fira-code"]);
    expect(resolveUiFontStack(editorial)).toContain('"Inter Variable"');
    expect(resolveProseFontStack(editorial)).toContain('"Newsreader Variable"');
    expect(resolveCodeFontStack(editorial)).toContain('"JetBrains Mono Variable"');
    expect(resolveTerminalFontStack(editorial)).toContain('"Fira Code Variable"');
  });

  it("round-trips every curated typography preset accurately", () => {
    for (const preset of TYPOGRAPHY_PRESETS) {
      const next = applyTypographyPresetToPrefs(defaultPrefs(), preset.id);
      expect(
        detectTypographyPreset(next.typography, next.textScale, next.editor.fontSize, next.terminal.fontSize),
        preset.id,
      ).toBe(preset.id);
    }
  });
});

describe("Settings › Typography Studio UI", () => {
  it("opens Typography Studio, switches presets & font picker sheet, toggles ligatures/scale, and syncs :root tokens", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const rendered = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);

    try {
      fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /设置/ }));
      const dlg = await screen.findByRole("dialog", { name: "设置" });

      fireEvent.click(within(dlg).getAllByRole("button", { name: "字体与排版" })[0]!);
      await within(dlg).findByRole("heading", { name: "字体与排版" });

      // Live studio tabs switch cleanly
      const studio = within(dlg).getByRole("region", { name: "字体与排版实时预览工作台" });
      fireEvent.click(within(studio).getByRole("button", { name: "编辑器与差异" }));
      expect(studio.querySelector(".typo-studio-diff")).not.toBeNull();
      fireEvent.click(within(studio).getByRole("button", { name: "终端与界面" }));
      expect(studio.querySelector(".typo-studio-term")).not.toBeNull();
      fireEvent.click(within(studio).getByRole("button", { name: "对话与文档" }));

      // Apply Editorial Reading preset -> Newsreader serif prose, 16px, comfortable density
      fireEvent.click(within(dlg).getByRole("radio", { name: /舒展长文/ }));
      await waitFor(() => {
        expect(document.documentElement.style.getPropertyValue("--font-prose")).toContain("Newsreader Variable");
        expect(document.documentElement.style.getPropertyValue("--prose-size")).toBe("16px");
        expect(document.documentElement.dataset.density).toBe("comfortable");
      });

      // Open Code font picker sheet and apply a custom font family via unified search/custom input
      fireEvent.click(within(dlg).getByRole("button", { name: /代码与编辑器字体/ }));
      const sheet = await within(dlg).findByRole("dialog", { name: "选择代码与编辑器字体" });
      const customInput = within(sheet).getByRole("textbox");
      fireEvent.change(customInput, { target: { value: "Maple Mono NF CN" } });
      fireEvent.click(within(sheet).getByRole("button", { name: "应用" }));
      await waitFor(() =>
        expect(document.documentElement.style.getPropertyValue("--font-mono")).toContain('"Maple Mono NF CN"'),
      );
      fireEvent.click(within(sheet).getByRole("button", { name: "关闭" }));

      // Toggle code ligatures OFF & select Extra large text scale
      fireEvent.click(within(dlg).getByRole("switch", { name: "代码编程连字" }));
      await waitFor(() => expect(document.documentElement.dataset.codeLigatures).toBe("off"));

      const scaleGroup = within(dlg).getByRole("group", { name: "全局文字大小" });
      fireEvent.click(within(scaleGroup).getByRole("button", { name: "特大" }));
      await waitFor(() => expect(document.documentElement.dataset.textScale).toBe("xlarge"));
      expect(document.documentElement.style.getPropertyValue("--text-scale")).toBe("1.25");

      // Switch reading width to Focused (680px)
      fireEvent.click(within(dlg).getByRole("button", { name: "精读 (680px)" }));
      await waitFor(() => expect(document.documentElement.dataset.readingWidth).toBe("narrow"));
      expect(document.documentElement.style.getPropertyValue("--reading-width")).toBe("680px");
    } finally {
      rendered.unmount();
      store.stop();
      client.dispose();
    }
  });
});
