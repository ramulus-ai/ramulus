import type { ComputerModifierKey } from "@ramulus/core";
import { useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Seg } from "../settings/controls.tsx";
import { resolveRemoteOsKind } from "./host-helpers.ts";
import { getModifierGlyphs, getQuickKeys } from "./remote-keys.ts";
import { useComputerPanel } from "./use-computer-panel.ts";

const LETTERS = "QWERTYUIOPASDFGHJKLZXCVBNM".split("");
const NUMBERS = "1234567890".split("");

export interface ComputerKeyboardSheetProps {
  open: boolean;
  remoteOs: string | null;
  stickyModifiers: readonly ComputerModifierKey[];
  onClose(): void;
  onSendKey(key: string, modifiers?: ComputerModifierKey[], hotkey?: string[]): void;
  onToggleModifier(key: ComputerModifierKey): void;
}

export function ComputerKeyboardSheet(p: ComputerKeyboardSheetProps) {
  const t = useT();
  const panel = useComputerPanel(p.open, p.onClose);
  const [layout, setLayout] = useState<"keyboard" | "shortcuts">("keyboard");
  if (!p.open) return null;
  const os = resolveRemoteOsKind(p.remoteOs);

  const send = (key: string, modifiers?: ComputerModifierKey[]) => p.onSendKey(key, modifiers);
  const active = new Set(p.stickyModifiers);

  return (
    <div
      className="comp-keyboard-layer"
      data-computer-swipe-lock="true"
      onPointerDown={(e) => {
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        p.onClose();
      }}
    >
      <section
        {...panel}
        className="comp-keyboard-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={t("computer.gesture.keyboard")}
      >
        <header className="comp-keyboard-head">
          <Seg<"keyboard" | "shortcuts">
            value={layout}
            label={t("computer.keys.title")}
            onChange={setLayout}
            options={[
              ["keyboard", t("computer.gesture.keyboard")],
              ["shortcuts", t("computer.gesture.keys")],
            ]}
          />
          <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={p.onClose}>
            <Icon name="x" cls="xs" />
          </button>
        </header>
        <div className="comp-keyboard-body">
          <fieldset className="comp-keyboard-mods" aria-label={t("computer.keys.title")}>
            {getModifierGlyphs(os).map((modifier) => (
              <button
                key={modifier.key}
                type="button"
                aria-label={modifier.label}
                aria-pressed={active.has(modifier.key)}
                onClick={() => p.onToggleModifier(modifier.key)}
              >
                <span>{modifier.glyph}</span>
                {modifier.glyph.length === 1 && <span className="comp-mod-name">{modifier.label}</span>}
              </button>
            ))}
          </fieldset>
          {layout === "shortcuts" ? (
            <div className="comp-keyboard-shortcuts">
              {getQuickKeys(os).map((item) => (
                <button
                  type="button"
                  key={item.id}
                  className={item.description ? "is-combo" : undefined}
                  aria-label={item.description ? t(item.description) : item.key}
                  onClick={() => p.onSendKey(item.key, item.mods, item.hotkey)}
                >
                  {item.description ? (
                    <>
                      <span>{t(item.description)}</span>
                      <kbd>{item.label}</kbd>
                    </>
                  ) : (
                    item.label
                  )}
                </button>
              ))}
            </div>
          ) : (
            <>
              <div className="comp-keyboard-row comp-keyboard-numbers">
                {NUMBERS.map((key) => (
                  <button key={key} type="button" onClick={() => send(key)}>
                    {key}
                  </button>
                ))}
              </div>
              <div className="comp-keyboard-row">
                {LETTERS.slice(0, 10).map((key) => (
                  <button key={key} type="button" onClick={() => send(key.toLowerCase())}>
                    {key}
                  </button>
                ))}
              </div>
              <div className="comp-keyboard-row">
                {LETTERS.slice(10, 19).map((key) => (
                  <button key={key} type="button" onClick={() => send(key.toLowerCase())}>
                    {key}
                  </button>
                ))}
                <button type="button" className="is-wide" aria-label="Backspace" onClick={() => send("Backspace")}>
                  ⌫
                </button>
              </div>
              <div className="comp-keyboard-row">
                {LETTERS.slice(19).map((key) => (
                  <button key={key} type="button" onClick={() => send(key.toLowerCase())}>
                    {key}
                  </button>
                ))}
                <button type="button" className="is-wide" aria-label="Enter" onClick={() => send("Enter")}>
                  ↩
                </button>
              </div>
              <div className="comp-keyboard-row comp-keyboard-specials">
                <button type="button" onClick={() => send("Escape")}>
                  Esc
                </button>
                <button type="button" onClick={() => send("Tab")}>
                  Tab
                </button>
                <button type="button" className="is-space" onClick={() => send(" ")}>
                  {t("term.bar.space")}
                </button>
                <button type="button" aria-label="ArrowLeft" onClick={() => send("ArrowLeft")}>
                  ←
                </button>
                <button type="button" aria-label="ArrowUp" onClick={() => send("ArrowUp")}>
                  ↑
                </button>
                <button type="button" aria-label="ArrowDown" onClick={() => send("ArrowDown")}>
                  ↓
                </button>
                <button type="button" aria-label="ArrowRight" onClick={() => send("ArrowRight")}>
                  →
                </button>
              </div>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
