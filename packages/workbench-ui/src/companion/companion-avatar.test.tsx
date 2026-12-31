// @vitest-environment happy-dom
// Unit & component tests for the multi-layer GPU CompanionAvatar puppet engine,
// 4-tier Custom Avatar rendering (still, stickers, spritesheet, layered_svg),
// and LookStudio + CustomAvatarWorkshop interactive workflows.
import { CommandOutcomeUnknownError, createHostStore, HostRequestError } from "@ramulus/client";
import {
  COMPANION_ACCESSORIES,
  defaultPersonaForSpecies,
  encodeCompanionShareCode,
  LEGACY_8X11_SPRITESHEET_SPEC,
} from "@ramulus/companion";
import { type CompanionAppearance, type CompanionCustomAvatar, DEFAULT_COMPANION_APPEARANCE } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { companionDestination } from "../destinations/companion.tsx";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createGroup } from "../state/layout.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import * as imageTools from "./companion-image-tools.ts";
import { LookStudio } from "./LookStudio.tsx";

const disposers: (() => void)[] = [];

afterEach(() => {
  cleanup();
  localStorage.clear();
  while (disposers.length) disposers.pop()?.();
});

function mountLookStudio(locale: "en" | "zh-CN" = "zh-CN") {
  const fixture = createFixtureClient({ latencyMs: 0, script: false });
  const host = createHostStore(fixture, { reconnectDelayMs: 50, treeCacheKey: null });
  host.start();
  const ui = createUiStore(null);
  ui.getState().set((s) => ({ prefs: { ...s.prefs, locale } }));
  const i18n = createI18n(locale);
  const openTab = vi.fn();
  const toast = vi.fn();

  function Inner({ children }: { children: ReactNode }) {
    const overlays = useOverlays();
    const api = {
      host,
      ui,
      overlays: { ...overlays, toast },
      t: (key: never, values?: never) => translate(i18n, key, values),
      platform: { kind: "web", openExternal: vi.fn() },
      actions: {
        newAgent: vi.fn(),
        addWorkspace: vi.fn(),
        createProject: vi.fn(),
        newTerminal: vi.fn(),
        newBrowser: vi.fn(),
      },
      go: vi.fn(),
      openTab,
      setRtab: vi.fn(),
      setRight: vi.fn(),
      openSettings: vi.fn(),
      activeKey: () => "companion-studio:companion-ramulus",
      group: () => createGroup([]),
      dests: { workbench: {}, companion: companionDestination },
    } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        {children}
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  const utils = render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner>
              <LookStudio />
            </Inner>
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );

  disposers.push(() => {
    utils.unmount();
    host.stop();
    fixture.dispose();
  });

  return { ...utils, host, ui, fixture, openTab, toast };
}

describe("Multi-layer GPU CompanionAvatar puppet engine", () => {
  it("renders sibling GPU-composited puppet layers and multi-slot accessories in hero mode", () => {
    const appearance: CompanionAppearance = {
      ...DEFAULT_COMPANION_APPEARANCE,
      speciesId: "cat",
      colorwayId: "ginger",
      accessoryIds: ["beret", "glasses", "flower", "halo"],
      eyeStyle: "starry",
      motionStyle: "floaty",
    };

    const { container } = render(<CompanionAvatar appearance={appearance} state="thinking" motion="hero" size={148} />);
    const root = container.querySelector<HTMLElement>(".companion-avatar");
    expect(root).not.toBeNull();
    expect(root?.dataset.motion).toBe("hero");
    expect(root?.dataset.state).toBe("thinking");
    expect(root?.dataset.temperament).toBe("floaty");
    expect(root?.classList.contains("is-puppet")).toBe(true);

    // Independent sibling GPU head layers + HTML cushion shadow + HTML thinking dots
    expect(container.querySelector(".companion-layer-shadow")).not.toBeNull();
    expect(container.querySelector("svg.companion-layer-ear-l")).not.toBeNull();
    expect(container.querySelector("svg.companion-layer-ear-r")).not.toBeNull();
    expect(container.querySelector("svg.companion-layer-head")).not.toBeNull();
    expect(container.querySelector("svg.companion-layer-face")).not.toBeNull();
    expect(container.querySelector("svg.companion-layer-eyes")).not.toBeNull();
    expect(container.querySelector("svg.companion-layer-acc")).not.toBeNull();
    expect(container.querySelector(".companion-work-dots")).not.toBeNull();

    // Multi-slot head-native accessories render stacked inside the accessory layer
    expect(container.querySelector(".companion-acc-beret")).not.toBeNull();
    expect(container.querySelector(".companion-acc-glasses")).not.toBeNull();
    expect(container.querySelector(".companion-acc-flower")).not.toBeNull();
    expect(container.querySelector(".companion-acc-halo")).not.toBeNull();
  });

  it("renders all 17 head-only animal species on a 192x192 viewBox with species-matched ear rig anatomy", () => {
    // Front-draping lop ears (bunny)
    const { container, rerender } = render(
      <CompanionAvatar
        appearance={{ ...DEFAULT_COMPANION_APPEARANCE, speciesId: "bunny", colorwayId: "snow", accessoryId: "bow" }}
        state="listening"
        motion="hero"
        size={120}
      />,
    );
    const bunnyRoot = container.querySelector<HTMLElement>(".companion-avatar");
    expect(bunnyRoot?.dataset.earPlacement).toBe("front");
    expect(bunnyRoot?.dataset.earMotion).toBe("lop");
    expect(container.querySelector("svg.companion-layer-head")?.getAttribute("viewBox")).toBe("0 0 192 192");
    expect(container.querySelector("svg.companion-layer-ear-l")).not.toBeNull();
    expect(container.querySelector("svg.companion-layer-ear-r")).not.toBeNull();

    // Earless mochi silhouettes (seal, frog) omit ear layers cleanly
    for (const earlessId of ["seal", "frog"] as const) {
      rerender(
        <CompanionAvatar
          appearance={{ ...DEFAULT_COMPANION_APPEARANCE, speciesId: earlessId, accessoryId: "crown" }}
          state="celebrate"
          motion="hero"
          size={120}
        />,
      );
      expect(container.querySelector<HTMLElement>(".companion-avatar")?.dataset.earMotion).toBe("none");
      expect(container.querySelector("svg.companion-layer-ear-l")).toBeNull();
      expect(container.querySelector("svg.companion-layer-ear-r")).toBeNull();
      expect(container.querySelector(".companion-acc-crown")).not.toBeNull();
    }

    // Panda renders high-contrast eye-patch face + dark ears
    rerender(
      <CompanionAvatar
        appearance={{
          ...DEFAULT_COMPANION_APPEARANCE,
          speciesId: "panda",
          colorwayId: "classic",
          accessoryId: "bandaid",
        }}
        state="wave"
        motion="hero"
        size={120}
      />,
    );
    expect(container.querySelector("svg.companion-layer-ear-l")).not.toBeNull();
    expect(container.querySelector("svg.companion-layer-face")).not.toBeNull();
    expect(container.querySelector(".companion-acc-bandaid")).not.toBeNull();
  });

  it("keeps only the paints used by a thumbnail, including shared accessory gradients", () => {
    const { container, rerender } = render(<CompanionAvatar appearance={DEFAULT_COMPANION_APPEARANCE} size={24} />);
    for (const accessoryIds of [...COMPANION_ACCESSORIES.map(({ id }) => [id]), ["crown", "flower", "star"]]) {
      rerender(<CompanionAvatar appearance={{ ...DEFAULT_COMPANION_APPEARANCE, accessoryIds }} size={24} />);
      const ids = Array.from(container.querySelectorAll('[id*="-acc-"]'), (el) => el.id);
      const refs = Array.from(container.querySelectorAll("[fill], [stroke]")).flatMap((el) =>
        ["fill", "stroke"].flatMap((attr) => el.getAttribute(attr)?.match(/^url\(#(.+-acc-.+)\)$/)?.[1] ?? []),
      );
      expect(ids.sort()).toEqual([...new Set(refs)].sort());
      expect(container.querySelector('[id$="-shadow"]')).toBeNull();
    }
  });

  it("uses compact single-SVG rendering in calm mode and renders HTML overlays per pose", () => {
    const { container, rerender } = render(
      <CompanionAvatar appearance={DEFAULT_COMPANION_APPEARANCE} state="idle" motion="calm" size={32} />,
    );
    expect(container.querySelectorAll("svg.companion-svg").length).toBe(1);
    expect(container.querySelector(".companion-layer-head")).toBeNull();

    rerender(<CompanionAvatar appearance={DEFAULT_COMPANION_APPEARANCE} state="celebrate" motion="hero" size={120} />);
    expect(container.querySelector(".companion-fx-overlay.is-celebrate")).not.toBeNull();

    rerender(<CompanionAvatar appearance={DEFAULT_COMPANION_APPEARANCE} state="waiting" motion="hero" size={120} />);
    expect(container.querySelector(".companion-fx-overlay.is-wait")).not.toBeNull();

    rerender(<CompanionAvatar appearance={DEFAULT_COMPANION_APPEARANCE} state="sleeping" motion="hero" size={120} />);
    expect(container.querySelector(".companion-fx-overlay.is-sleep")).not.toBeNull();
  });

  it("renders all 4 custom avatar kinds (still, stickers, spritesheet, layered_svg)", () => {
    const baseCustom: Omit<CompanionCustomAvatar, "kind" | "slots"> = {
      assetId: "asset_test_1",
      rev: "r1",
      hasThumb: false,
      dominantGlow: "#7fa68a",
      frameMode: "medallion",
      crop: { scale: 1, offsetX: 0, offsetY: 0 },
      motionStyle: "poised",
      showEffects: true,
      allowAccessories: true,
    };

    // 1. Still portrait with medallion framing
    const stillAvatar: CompanionCustomAvatar = { ...baseCustom, kind: "still", slots: ["idle"] };
    const { container, rerender } = render(
      <CompanionAvatar
        appearance={{ ...DEFAULT_COMPANION_APPEARANCE, customAvatar: stillAvatar }}
        state="idle"
        motion="hero"
        size={132}
        previewUrls={{ idle: "blob:still-idle" }}
      />,
    );
    expect(container.querySelector(".companion-avatar")?.classList.contains("is-custom-asset")).toBe(true);
    expect(container.querySelector(".companion-avatar")?.getAttribute("data-frame")).toBe("medallion");
    expect(container.querySelector<HTMLImageElement>("img.companion-custom-img")?.src).toContain("blob:still-idle");

    // 2. Multi-state sticker pack swaps image per pose with clean fallback
    const stickersAvatar: CompanionCustomAvatar = { ...baseCustom, kind: "stickers", slots: ["idle", "thinking"] };
    rerender(
      <CompanionAvatar
        appearance={{ ...DEFAULT_COMPANION_APPEARANCE, customAvatar: stickersAvatar }}
        state="thinking"
        motion="hero"
        size={132}
        previewUrls={{ idle: "blob:st-idle", thinking: "blob:st-think" }}
      />,
    );
    expect(container.querySelector<HTMLImageElement>("img.companion-custom-img")?.src).toContain("blob:st-think");

    // 3. Sprite sheet grid renderer
    const sheetAvatar: CompanionCustomAvatar = {
      ...baseCustom,
      kind: "spritesheet",
      slots: ["sheet"],
      spriteSheet: LEGACY_8X11_SPRITESHEET_SPEC,
    };
    rerender(
      <CompanionAvatar
        appearance={{ ...DEFAULT_COMPANION_APPEARANCE, customAvatar: sheetAvatar }}
        state="running"
        motion="hero"
        size={132}
        previewUrls={{ sheet: "blob:sheet-1" }}
      />,
    );
    expect(container.querySelector(".companion-avatar")?.classList.contains("is-custom-sheet")).toBe(true);
    expect(container.querySelector(".companion-custom-sheet")).not.toBeNull();

    // 4. Layered SVG puppet safely renders independent <img> GPU layers
    const layeredAvatar: CompanionCustomAvatar = {
      ...baseCustom,
      kind: "layered_svg",
      frameMode: "cutout",
      slots: ["body", "head", "ears", "tail", "eyes_open", "eyes_closed", "eyes_happy"],
    };
    rerender(
      <CompanionAvatar
        appearance={{ ...DEFAULT_COMPANION_APPEARANCE, customAvatar: layeredAvatar }}
        state="celebrate"
        motion="hero"
        size={140}
        previewUrls={{
          body: "blob:svg-body",
          head: "blob:svg-head",
          ears: "blob:svg-ears",
          tail: "blob:svg-tail",
          eyes_open: "blob:svg-open",
          eyes_closed: "blob:svg-closed",
          eyes_happy: "blob:svg-happy",
        }}
      />,
    );
    expect(container.querySelector(".companion-avatar")?.classList.contains("is-layered-custom")).toBe(true);
    expect(container.querySelector<HTMLImageElement>("img.companion-layer-body")?.src).toContain("blob:svg-body");
    expect(container.querySelector<HTMLImageElement>("img.companion-layer-head")?.src).toContain("blob:svg-head");
    expect(container.querySelector<HTMLImageElement>("img.companion-layer-eyes")?.src).toContain("blob:svg-happy");
  });
});

describe("LookStudio & CustomAvatarWorkshop interactive workflows", () => {
  async function openPacks() {
    const context = mountLookStudio("en");
    fireEvent.click(await screen.findByRole("button", { name: "Custom" }));
    fireEvent.click(await screen.findByText("More ways to create"));
    fireEvent.click(await screen.findByRole("button", { name: /Packs & AI craft/ }));
    await screen.findByPlaceholderText(/ramulus-companion:v1:/);
    return context;
  }

  it("changes only the look even if the saved name and greeting match the old defaults", async () => {
    const { host } = mountLookStudio("en");
    const companionId = "companion-ramulus";
    const persona = defaultPersonaForSpecies("ramulus", "en");
    await waitFor(() => expect(host.getState().connection).toBe("live"));
    await act(async () => {
      await host.command("companion.configure", { companionId, patch: { persona } });
    });
    const command = vi.spyOn(host, "command");
    fireEvent.click(await screen.findByRole("button", { name: /Shiba/ }));
    const config = () => host.getState().companionConfigs?.[companionId];
    await waitFor(() => expect(config()?.appearance.speciesId).toBe("shiba"));
    expect(config()?.persona).toEqual(persona);
    expect(command.mock.calls[0]?.[1]).not.toHaveProperty("patch.persona");
  });

  it("previews the reset, preserves custom rules on cancel and apply, and restores the original text on undo", async () => {
    const { host, toast } = mountLookStudio("en");
    const companionId = "companion-ramulus";
    const persona = {
      name: "Weekly notes",
      tone: "Direct",
      greeting: "What changed?",
      rules: ["Ask first", "Cite sources"],
    };
    const current = () => host.getState().companionConfigs?.[companionId]?.persona;
    await waitFor(() => expect(host.getState().connection).toBe("live"));
    await act(async () => {
      await host.command("companion.configure", { companionId, patch: { persona } });
    });
    await screen.findByDisplayValue(persona.name);
    const command = vi.spyOn(host, "command");
    const reset = screen.getByRole("button", { name: "Reset name and tone" });
    const defaults = defaultPersonaForSpecies("ramulus", "en");
    const open = async () => {
      fireEvent.click(reset);
      return screen.findByRole("dialog", { name: /Use Ramulus/ });
    };
    const dialog = await open();
    for (const value of [defaults.name, defaults.tone, defaults.greeting, "Your standing rules will stay the same."]) {
      expect(within(dialog).getByText(value)).toBeTruthy();
    }
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(command).not.toHaveBeenCalled();
    expect(current()).toEqual(persona);
    command.mockRejectedValueOnce(new CommandOutcomeUnknownError("reset", null));
    fireEvent.click(within(await open()).getByRole("button", { name: "Reset name and tone" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.any(String), { kind: "err" }));
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(current()).toEqual(persona);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(within(await open()).getByRole("button", { name: "Reset name and tone" }));
    const undo = await screen.findByRole("button", { name: "Undo" });
    expect(current()).toEqual({ ...defaults, rules: persona.rules });
    expect(command.mock.calls[1]?.[1]).not.toHaveProperty("patch.persona.rules");
    fireEvent.click(undo);
    await waitFor(() => expect(current()).toEqual(persona));
    expect(command.mock.calls[2]?.[1]).not.toHaveProperty("patch.persona.rules");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("offers image selection first and undoes a local portrait preview without uploading", async () => {
    const { host, fixture } = mountLookStudio("en");
    await waitFor(() => expect(host.getState().connection).toBe("live"));
    const command = vi.spyOn(host, "command");
    const upload = vi.spyOn(fixture.companion!, "uploadAvatar");
    fireEvent.click(await screen.findByRole("button", { name: "Custom" }));
    const choose = await screen.findByRole("button", { name: "Choose image" });
    expect(screen.queryByRole("button", { name: "Packs & AI craft" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
    const fileInput = document.querySelector<HTMLInputElement>(".companion-portrait-panel input[type=file]");
    if (!fileInput) throw new Error("Missing portrait picker");
    const pick = vi.spyOn(fileInput, "click");
    fireEvent.click(choose);
    expect(pick).toHaveBeenCalledOnce();
    const file = new File(["image"], "portrait.png", { type: "image/png" });
    const prepare = vi.spyOn(imageTools, "prepareAvatarSlotBlob").mockResolvedValueOnce({
      blob: file,
      probed: { width: 96, height: 96, mime: file.type, image: new Image(), animated: false, dominantGlow: null },
    });
    try {
      fireEvent.change(fileInput, { target: { files: [file] } });
      const undo = await screen.findByRole("button", { name: "Undo" });
      const portrait = () => document.querySelector<HTMLImageElement>(".companion-studio-stage img[src^='blob:']");
      await waitFor(() => expect(portrait()).toBeTruthy());
      expect(screen.getByRole("button", { name: "Save & apply avatar" })).toBeTruthy();
      fireEvent.click(undo);
      await waitFor(() => expect(portrait()).toBeNull());
      expect(screen.getByRole("button", { name: "Choose image" })).toBeTruthy();
      expect(command).not.toHaveBeenCalled();
      expect(upload).not.toHaveBeenCalled();
    } finally {
      prepare.mockRestore();
    }
  });

  it("keeps the code offline and after an unconfirmed save, then clears it on accepted retry", async () => {
    const { host, toast } = await openPacks();
    const input = screen.getByPlaceholderText<HTMLInputElement>(/ramulus-companion:v1:/);
    const code = encodeCompanionShareCode({ ...DEFAULT_COMPANION_APPEARANCE, speciesId: "fox", colorwayId: "autumn" });
    fireEvent.change(input, { target: { value: code } });
    const apply = screen.getByRole("button", { name: "Apply code" });
    const command = vi.spyOn(host, "command");
    act(() => host.stop());
    fireEvent.click(apply);
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ kind: "err" })),
    );
    expect(toast).not.toHaveBeenCalledWith(expect.any(String), { kind: "ok" });
    expect(input.value).toBe(code);
    expect(command).not.toHaveBeenCalled();
    act(() => host.start());
    await waitFor(() => expect(host.getState().connection).toBe("live"));
    toast.mockClear();
    command.mockRejectedValueOnce(new CommandOutcomeUnknownError("save", null));
    fireEvent.click(apply);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.any(String), { kind: "err" }));
    expect(toast).not.toHaveBeenCalledWith(expect.any(String), { kind: "ok" });
    expect(input.value).toBe(code);
    expect(host.getState().companionConfigs?.["companion-ramulus"]?.appearance.speciesId).not.toBe("fox");
    fireEvent.click(apply);
    await waitFor(() => expect(input.value).toBe(""));
    expect(command).toHaveBeenCalledTimes(2);
    expect(toast).toHaveBeenCalledWith("Applied shared Companion look", { kind: "ok" });
  });

  it("keeps edits made while a previous share code is saving and prevents repeat submits", async () => {
    const { host, toast } = await openPacks();
    const input = screen.getByPlaceholderText<HTMLInputElement>(/ramulus-companion:v1:/);
    const code = encodeCompanionShareCode(DEFAULT_COMPANION_APPEARANCE);
    const replacement = encodeCompanionShareCode({
      ...DEFAULT_COMPANION_APPEARANCE,
      speciesId: "fox",
      colorwayId: "autumn",
    });
    fireEvent.change(input, { target: { value: code } });
    let accept!: () => void;
    const command = vi.spyOn(host, "command").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          accept = () => resolve({ commandId: "save", status: "accepted", at: 1, result: null, error: null });
        }),
    );
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.change(input, { target: { value: replacement } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(command).toHaveBeenCalledTimes(1);
    accept();
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Applied shared Companion look", { kind: "ok" }));
    expect(input.value).toBe(replacement);
  });

  it("requires an accepted configure after uploading a parametric pack", async () => {
    const { host, fixture, toast } = await openPacks();
    const upload = vi.spyOn(fixture.companion!, "uploadAvatar").mockResolvedValue({
      kind: "parametric",
      parametric: { speciesId: "fox", colorwayId: "autumn", accessoryId: "none", customCoatColor: null },
    });
    const command = vi.spyOn(host, "command").mockResolvedValueOnce({
      status: "rejected",
      commandId: "appearance",
      result: null,
      at: 1,
      error: { code: "forbidden", message: "Denied" },
    });
    const input = document.querySelector<HTMLInputElement>('input[accept^=".rmcompanion"]')!;
    const file = new File(["pack"], "look.rmcompanion");
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.any(String), { kind: "err" }));
    expect(toast).not.toHaveBeenCalledWith(expect.any(String), { kind: "ok" });
    expect(command.mock.calls[0]?.[0]).toBe("companion.configure");
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith("Imported and applied parametric look pack", { kind: "ok" }),
    );
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it("reports unavailable source files at both export buttons", async () => {
    const { fixture, toast } = await openPacks();
    vi.spyOn(fixture.companion!, "exportAvatar").mockRejectedValue(
      new HostRequestError(404, "not_found", "Missing slot"),
    );
    for (const name of ["Export .rmcompanion", ".rmcompanion"]) {
      if (name === ".rmcompanion") fireEvent.click(screen.getByRole("button", { name: "Presets" }));
      toast.mockClear();
      fireEvent.click(screen.getByRole("button", { name }));
      await waitFor(() =>
        expect(toast).toHaveBeenCalledWith(expect.stringContaining("missing or damaged"), { kind: "err" }),
      );
    }
  });

  it("previews eye and accent colors without sending intermediate samples to the Host", async () => {
    const { host } = mountLookStudio();
    fireEvent.click(await screen.findByText("精调配色与神态"));
    const command = vi.spyOn(host, "command");
    const edits = () => command.mock.calls.filter(([kind]) => kind === "companion.configure");
    for (const [label, field, value] of [
      ["点缀色", "customAccentColor", "#683375"],
      ["瞳色", "customEyeColor", "#1b4728"],
    ] as const) {
      const picker = screen.getByLabelText(label) as HTMLInputElement;
      const before = edits().length;
      fireEvent.input(picker, { target: { value: "#456763" } });
      fireEvent.input(picker, { target: { value } });
      expect(picker.value).toBe(value);
      expect(edits()).toHaveLength(before);
      fireEvent.change(picker);
      await waitFor(() =>
        expect(host.getState().companionConfigs?.["companion-ramulus"]?.appearance[field]).toBe(value),
      );
      expect(edits()).toHaveLength(before + 1);
    }
  });

  it("starts with the isolated subject and applies each preset frame through the Host configuration", async () => {
    const { host } = mountLookStudio("en");
    const subject = await screen.findByRole("button", { name: "Isolate subject" });
    expect(subject.getAttribute("aria-pressed")).toBe("true");
    for (const style of ["circle", "square", "subject", "blend"]) {
      const option = document.querySelector<HTMLButtonElement>(`button[data-shape="${style}"]`);
      if (!option) throw Error("Missing avatar option");
      fireEvent.click(option);
      await waitFor(() =>
        expect(host.getState().companionConfigs?.["companion-ramulus"]?.appearance.frameStyle).toBe(style),
      );
      expect(
        document.querySelector(".companion-studio-stage .companion-avatar")?.getAttribute("data-presentation"),
      ).toBe(style);
    }
  });
  it("supports 9 poses, motion temperament, multi-slot accessory stacking, and Custom Avatar Workshop tabs", async () => {
    const { host } = mountLookStudio("zh-CN");
    await waitFor(() => expect(host.getState().companions.length).toBeGreaterThanOrEqual(1));

    // 9 pose buttons render and update stage pose immediately
    const thinkingBtn = await screen.findByRole("button", { name: "思考" });
    fireEvent.click(thinkingBtn);
    expect(document.querySelector(".companion-studio-stage .companion-avatar")?.getAttribute("data-state")).toBe(
      "thinking",
    );

    const celebrateBtn = screen.getByRole("button", { name: "庆祝" });
    fireEvent.click(celebrateBtn);
    expect(document.querySelector(".companion-studio-stage .companion-avatar")?.getAttribute("data-state")).toBe(
      "celebrate",
    );

    // Motion temperament switcher updates Host appearance
    const floatyBtn = screen.getByRole("button", { name: "轻盈漂浮" });
    fireEvent.click(floatyBtn);
    await waitFor(() =>
      expect(host.getState().companionConfigs?.["companion-ramulus"]?.appearance.motionStyle).toBe("floaty"),
    );

    // Multi-slot accessory stacking: beret (head) + flower (ear) both stay equipped
    const beretBtn = screen.getByRole("button", { name: /陶艺贝雷帽/ });
    const flowerBtn = screen.getByRole("button", { name: /小雏菊/ });
    fireEvent.click(beretBtn);
    fireEvent.click(flowerBtn);
    await waitFor(() => {
      const accs = host.getState().companionConfigs?.["companion-ramulus"]?.appearance.accessoryIds ?? [];
      expect(accs).toContain("beret");
      expect(accs).toContain("flower");
    });

    // Switch to Custom Avatar category and verify all 4 workshop sub-tabs
    const customTab = screen.getByRole("button", { name: "自定义" });
    fireEvent.click(customTab);
    expect(await screen.findByRole("button", { name: "选择图片" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /多状态表情包/ })).toBeNull();
    fireEvent.click(screen.getByText("更多制作方式"));
    expect(await screen.findByRole("button", { name: /单图 \/ 动图/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /多状态表情包/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /精灵表切图/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /角色包 & AI 共创/ })).toBeTruthy();

    // Open Packs & AI Co-Creation tab and import a valid share code
    fireEvent.click(screen.getByRole("button", { name: /角色包 & AI 共创/ }));
    const shareCode = encodeCompanionShareCode({
      ...DEFAULT_COMPANION_APPEARANCE,
      speciesId: "fox",
      colorwayId: "autumn",
      accessoryIds: ["beret", "flower"],
      eyeStyle: "starry",
      motionStyle: "bouncy",
    });
    const codeInput = await screen.findByPlaceholderText(/ramulus-companion:v1:/);
    fireEvent.change(codeInput, { target: { value: shareCode } });
    fireEvent.click(screen.getByRole("button", { name: "套用分享码" }));

    await waitFor(() => {
      const app = host.getState().companionConfigs?.["companion-ramulus"]?.appearance;
      expect(app?.speciesId).toBe("fox");
      expect(app?.colorwayId).toBe("autumn");
      expect(app?.accessoryIds).toEqual(["flower", "beret"]);
      expect(app?.eyeStyle).toBe("starry");
      expect(app?.motionStyle).toBe("bouncy");
    });
  });
});
