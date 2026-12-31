import type { ComputerModifierKey } from "@ramulus/core";
import type { RemoteOsKind } from "./host-helpers.ts";

interface ModifierGlyphItem {
  key: ComputerModifierKey;
  glyph: string;
  label: string;
}

interface QuickKeyItem {
  id: string;
  description?: "common.copy" | "common.undo" | "term.paste" | "editor.redo";
  label: string;
  key: string;
  mods?: ComputerModifierKey[];
  hotkey?: string[];
}

export function getModifierGlyphs(os: RemoteOsKind): readonly ModifierGlyphItem[] {
  if (os === "windows") {
    return [
      { key: "ctrl", glyph: "Ctrl", label: "Control" },
      { key: "alt", glyph: "Alt", label: "Alt" },
      { key: "meta", glyph: "Win", label: "Windows" },
      { key: "shift", glyph: "⇧", label: "Shift" },
    ];
  }
  if (os === "linux") {
    return [
      { key: "ctrl", glyph: "Ctrl", label: "Control" },
      { key: "alt", glyph: "Alt", label: "Alt" },
      { key: "meta", glyph: "Super", label: "Super" },
      { key: "shift", glyph: "⇧", label: "Shift" },
    ];
  }
  return [
    { key: "meta", glyph: "⌘", label: "Command" },
    { key: "ctrl", glyph: "⌃", label: "Control" },
    { key: "alt", glyph: "⌥", label: "Option" },
    { key: "shift", glyph: "⇧", label: "Shift" },
  ];
}

export function getQuickKeys(os: RemoteOsKind): readonly QuickKeyItem[] {
  const baseStart: QuickKeyItem[] = [
    { id: "esc", label: "Esc", key: "Escape" },
    { id: "tab", label: "Tab", key: "Tab" },
    { id: "enter", label: "↩", key: "Enter" },
    { id: "bs", label: "⌫", key: "Backspace" },
  ];
  const mac = os === "macos";
  const prefix = mac ? "⌘" : "Ctrl+";
  const modifier = mac ? "Meta" : "Control";
  const mod: ComputerModifierKey = mac ? "meta" : "ctrl";
  const editShortcuts: QuickKeyItem[] = [
    { id: "copy", description: "common.copy", label: `${prefix}C`, key: "c", mods: [mod], hotkey: [modifier, "c"] },
    { id: "paste", description: "term.paste", label: `${prefix}V`, key: "v", mods: [mod], hotkey: [modifier, "v"] },
    { id: "undo", description: "common.undo", label: `${prefix}Z`, key: "z", mods: [mod], hotkey: [modifier, "z"] },
    os === "windows"
      ? { id: "redo", description: "editor.redo", label: "Ctrl+Y", key: "y", mods: [mod], hotkey: [modifier, "y"] }
      : {
          id: "redo",
          description: "editor.redo",
          label: `${prefix}⇧Z`,
          key: "z",
          mods: [mod, "shift"],
          hotkey: [modifier, "Shift", "z"],
        },
  ];
  const navKeys: QuickKeyItem[] = [
    { id: "left", label: "←", key: "ArrowLeft" },
    { id: "up", label: "↑", key: "ArrowUp" },
    { id: "down", label: "↓", key: "ArrowDown" },
    { id: "right", label: "→", key: "ArrowRight" },
  ];
  return [...baseStart, ...editShortcuts, ...navKeys];
}
