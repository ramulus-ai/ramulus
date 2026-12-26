import type { ComputerModifierKey } from "@ramulus/core";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { getModifierGlyphs } from "./FloatingGestureDock.tsx";
import { resolveRemoteOsKind } from "./host-helpers.ts";

const LETTERS = "QWERTYUIOPASDFGHJKLZXCVBNM".split("");
const NUMBERS = "1234567890".split("");

export interface ComputerKeyboardSheetProps {
  open: boolean;
  remoteOs: string | null;
  stickyModifiers: readonly ComputerModifierKey[];
  onClose(): void;
  onSendKey(key: string, modifiers?: ComputerModifierKey[]): void;
  onToggleModifier(key: ComputerModifierKey): void;
}

export function ComputerKeyboardSheet(p: ComputerKeyboardSheetProps) {
  const t = useT();
  if (!p.open) return null;

  const send = (key: string, modifiers?: ComputerModifierKey[]) => p.onSendKey(key, modifiers);
  const active = new Set(p.stickyModifiers);

  return (
    <div
      className="comp-keyboard-layer"
      data-computer-swipe-lock="true"
      onPointerDown={(e) => e.target === e.currentTarget && p.onClose()}
    >
      <section
        className="comp-keyboard-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={t("computer.gesture.keyboard")}
      >
        <header className="comp-keyboard-head">
          <strong>{t("computer.gesture.keyboard")}</strong>
          <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={p.onClose}>
            <Icon name="x" cls="xs" />
          </button>
        </header>
        <div className="comp-keyboard-body">
          <fieldset className="comp-keyboard-mods" aria-label={t("computer.keys.title")}>
            {getModifierGlyphs(resolveRemoteOsKind(p.remoteOs)).map((modifier) => (
              <button
                key={modifier.key}
                type="button"
                className={active.has(modifier.key) ? "is-selected" : ""}
                aria-label={t("computer.gesture.stickyMod", { key: modifier.label })}
                aria-pressed={active.has(modifier.key)}
                onClick={() => p.onToggleModifier(modifier.key)}
              >
                {modifier.glyph}
              </button>
            ))}
          </fieldset>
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
            <button type="button" className="is-wide" onClick={() => send("Backspace")}>
              ⌫
            </button>
          </div>
          <div className="comp-keyboard-row">
            {LETTERS.slice(19).map((key) => (
              <button key={key} type="button" onClick={() => send(key.toLowerCase())}>
                {key}
              </button>
            ))}
            <button type="button" className="is-wide" onClick={() => send("Enter")}>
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
              Space
            </button>
            <button type="button" onClick={() => send("ArrowLeft")}>
              ←
            </button>
            <button type="button" onClick={() => send("ArrowUp")}>
              ↑
            </button>
            <button type="button" onClick={() => send("ArrowDown")}>
              ↓
            </button>
            <button type="button" onClick={() => send("ArrowRight")}>
              →
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
