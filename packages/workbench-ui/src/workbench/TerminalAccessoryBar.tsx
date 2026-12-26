// Touch-friendly virtual extra-key accessory bar for TerminalView (`mode="terminal"`) and AuthPtyView (`mode="auth"`).
// - Sticky 3-state `Ctrl` and `Alt` modifiers (`off` -> `armed` one-shot -> `locked` -> `off`), applying to both
//   virtual keys and typed keyboard/IME characters via `keydown` / `beforeinput` interception.
// - Calls `preventDefault()` on `onPointerDown` / `onMouseDown` so tapping keys NEVER steals focus from xterm's textarea.
import {
  type RefObject,
  type MouseEvent as RMouseEvent,
  type PointerEvent as RPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useOptionalT } from "../i18n.tsx";

type TerminalAccessoryMode = "terminal" | "auth";
export type TerminalModifierState = "off" | "armed" | "locked";
type TerminalAccessoryHapticCue = "selection" | "light";

export interface TerminalAccessoryBarProps {
  mode?: TerminalAccessoryMode;
  inputRoot?: RefObject<HTMLElement | null> | undefined;
  onSend: (data: string) => void;
  onPaste?: () => void;
  onDismissKeyboard?: () => void;
  selectionMode?: boolean;
  onToggleSelectionMode?: () => void;
  onHaptic?: (cue: TerminalAccessoryHapticCue) => void;
  className?: string;
}

const ARROW_CODE: Record<"up" | "down" | "left" | "right", string> = {
  up: "A",
  down: "B",
  right: "C",
  left: "D",
};

/** Applies active virtual Ctrl / Alt modifiers to a single character or escape sequence. */
export function applyTerminalModifiers(input: string, mods: { ctrl: boolean; alt: boolean }): string {
  if (!mods.ctrl && !mods.alt) return input;
  if (input.length === 0) return input;

  // Arrow CSI sequences: encode modifier parameter (Alt=3, Ctrl=5, Ctrl+Alt=7)
  if (input.startsWith("\x1b[") && input.length === 3) {
    const finalChar = input[2] ?? "";
    if (finalChar === "A" || finalChar === "B" || finalChar === "C" || finalChar === "D") {
      const modParam = 1 + (mods.alt ? 2 : 0) + (mods.ctrl ? 4 : 0);
      return `\x1b[1;${modParam}${finalChar}`;
    }
  }

  let result = input;
  if (mods.ctrl && input.length === 1) {
    const ch = input;
    const code = ch.charCodeAt(0);
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
      result = String.fromCharCode(code & 0x1f);
    } else if (ch === "@" || ch === " ") {
      result = "\x00";
    } else if (ch === "[") {
      result = "\x1b";
    } else if (ch === "\\") {
      result = "\x1c";
    } else if (ch === "]") {
      result = "\x1d";
    } else if (ch === "^") {
      result = "\x1e";
    } else if (ch === "_" || ch === "-") {
      result = "\x1f";
    } else if (ch === "?") {
      result = "\x7f";
    }
  }

  if (mods.alt) {
    result = `\x1b${result}`;
  }
  return result;
}

function cycleModifier(cur: TerminalModifierState): TerminalModifierState {
  if (cur === "off") return "armed";
  if (cur === "armed") return "locked";
  return "off";
}

function preventFocusSteal(e: RPointerEvent<HTMLElement> | RMouseEvent<HTMLElement>): void {
  e.preventDefault();
}

export function TerminalAccessoryBar({
  mode = "terminal",
  inputRoot,
  onSend,
  onPaste,
  onDismissKeyboard,
  selectionMode = false,
  onToggleSelectionMode,
  onHaptic,
  className,
}: TerminalAccessoryBarProps) {
  const [ctrl, setCtrl] = useState<TerminalModifierState>("off");
  const [alt, setAlt] = useState<TerminalModifierState>("off");

  const ctrlRef = useRef(ctrl);
  ctrlRef.current = ctrl;
  const altRef = useRef(alt);
  altRef.current = alt;
  const onSendRef = useRef(onSend);
  onSendRef.current = onSend;
  const onHapticRef = useRef(onHaptic);
  onHapticRef.current = onHaptic;
  const lastInterceptTsRef = useRef(0);

  const consumeArmedModifiers = useCallback(() => {
    if (ctrlRef.current === "armed") {
      ctrlRef.current = "off";
      setCtrl("off");
    }
    if (altRef.current === "armed") {
      altRef.current = "off";
      setAlt("off");
    }
  }, []);

  const sendWithModifiers = useCallback(
    (raw: string, applyMods = true) => {
      const mods = {
        ctrl: applyMods && ctrlRef.current !== "off",
        alt: applyMods && altRef.current !== "off",
      };
      const payload = mods.ctrl || mods.alt ? applyTerminalModifiers(raw, mods) : raw;
      onSendRef.current(payload);
      onHapticRef.current?.("light");
      if (mods.ctrl || mods.alt) {
        consumeArmedModifiers();
      }
    },
    [consumeArmedModifiers],
  );

  // Intercept hardware/virtual keyboard character typing while sticky Ctrl or Alt is active.
  useEffect(() => {
    if (mode !== "terminal") return;
    if (ctrl === "off" && alt === "off") return;
    const reset = () => {
      ctrlRef.current = altRef.current = "off";
      lastInterceptTsRef.current = 0;
      setCtrl("off");
      setAlt("off");
    };
    // Terminal tabs can stay mounted offscreen. Only this pane's xterm owns these keystrokes.
    const root = inputRoot?.current;
    if (!root) {
      reset();
      return;
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (ctrlRef.current === "off" && altRef.current === "off") return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      if (e.key.length !== 1) return;
      e.preventDefault();
      e.stopPropagation();
      lastInterceptTsRef.current = Date.now();
      sendWithModifiers(e.key, true);
    };

    const onBeforeInput = (e: Event) => {
      if (ctrlRef.current === "off" && altRef.current === "off") return;
      const ie = e as InputEvent;
      if (ie.isComposing || ie.inputType !== "insertText" || !ie.data || ie.data.length !== 1) return;
      if (Date.now() - lastInterceptTsRef.current < 30) return;
      ie.preventDefault();
      ie.stopPropagation();
      sendWithModifiers(ie.data, true);
    };

    root.addEventListener("keydown", onKeyDown, true);
    root.addEventListener("beforeinput", onBeforeInput, true);
    root.addEventListener("focusout", reset);
    window.addEventListener("blur", reset);
    return () => {
      root.removeEventListener("keydown", onKeyDown, true);
      root.removeEventListener("beforeinput", onBeforeInput, true);
      root.removeEventListener("focusout", reset);
      window.removeEventListener("blur", reset);
    };
  }, [mode, inputRoot, ctrl, alt, sendWithModifiers]);

  const toggleCtrl = () => {
    setCtrl((cur) => {
      const next = cycleModifier(cur);
      ctrlRef.current = next;
      return next;
    });
    onHaptic?.("selection");
  };

  const toggleAlt = () => {
    setAlt((cur) => {
      const next = cycleModifier(cur);
      altRef.current = next;
      return next;
    });
    onHaptic?.("selection");
  };

  const dismissKeyboard = () => {
    onHaptic?.("light");
    if (onDismissKeyboard) {
      onDismissKeyboard();
    } else if (typeof document !== "undefined") {
      const el = document.activeElement as HTMLElement | null;
      el?.blur();
    }
  };

  const sendArrow = (dir: "up" | "down" | "left" | "right") => {
    sendWithModifiers(`\x1b[${ARROW_CODE[dir]}`, mode === "terminal");
  };

  const renderKey = (
    keyId: string,
    label: string,
    onClick: () => void,
    opts?: {
      ariaLabel?: string;
      pressed?: boolean;
      modState?: TerminalModifierState;
      cls?: string;
    },
  ) => (
    <button
      key={keyId}
      type="button"
      tabIndex={-1}
      className={`term-kb-key${opts?.cls ? ` ${opts.cls}` : ""}`}
      aria-label={opts?.ariaLabel ?? label}
      aria-pressed={opts?.pressed}
      data-key={keyId}
      data-mod-state={opts?.modState}
      onPointerDown={preventFocusSteal}
      onMouseDown={preventFocusSteal}
      onClick={onClick}
    >
      {label}
    </button>
  );

  const optT = useOptionalT();
  const tx = (key: Parameters<NonNullable<typeof optT>>[0], fallback: string) => (optT ? optT(key) : fallback);

  if (mode === "auth") {
    return (
      <div
        className={`term-kb-bar is-auth${className ? ` ${className}` : ""}`}
        role="toolbar"
        aria-label={tx("term.bar.authAria", "Auth terminal keys")}
        data-mode="auth"
        onPointerDown={preventFocusSteal}
        onMouseDown={preventFocusSteal}
      >
        {renderKey("up", "↑", () => sendArrow("up"), { ariaLabel: tx("term.bar.arrowUp", "Arrow Up") })}
        {renderKey("down", "↓", () => sendArrow("down"), { ariaLabel: tx("term.bar.arrowDown", "Arrow Down") })}
        {renderKey("left", "←", () => sendArrow("left"), { ariaLabel: tx("term.bar.arrowLeft", "Arrow Left") })}
        {renderKey("right", "→", () => sendArrow("right"), { ariaLabel: tx("term.bar.arrowRight", "Arrow Right") })}
        {renderKey("enter", tx("term.bar.enter", "Enter"), () => sendWithModifiers("\r", false), {
          ariaLabel: tx("term.bar.enter", "Enter"),
        })}
        {renderKey("space", tx("term.bar.space", "Space"), () => sendWithModifiers(" ", false), {
          ariaLabel: tx("term.bar.space", "Space"),
        })}
        {renderKey("tab", tx("term.bar.tab", "Tab"), () => sendWithModifiers("\t", false), {
          ariaLabel: tx("term.bar.tab", "Tab"),
        })}
        {renderKey("esc", tx("term.bar.esc", "Esc"), () => sendWithModifiers("\x1b", false), {
          ariaLabel: tx("term.bar.escape", "Escape"),
        })}
        {renderKey("ctrl-c", "^C", () => sendWithModifiers("\x03", false), {
          ariaLabel: tx("term.bar.interrupt", "Interrupt (Ctrl+C)"),
          cls: "is-accent",
        })}
        {onPaste
          ? renderKey(
              "paste",
              tx("term.bar.paste", "Paste"),
              () => {
                onHaptic?.("light");
                onPaste();
              },
              { ariaLabel: tx("term.bar.paste", "Paste") },
            )
          : null}
        {renderKey("dismiss-kb", "⌨↓", dismissKeyboard, {
          ariaLabel: tx("term.bar.dismissKeyboard", "Dismiss keyboard"),
        })}
      </div>
    );
  }

  return (
    <div
      className={`term-kb-bar${className ? ` ${className}` : ""}`}
      role="toolbar"
      aria-label={tx("term.bar.extraAria", "Terminal extra keys")}
      data-mode="terminal"
      onPointerDown={preventFocusSteal}
      onMouseDown={preventFocusSteal}
    >
      {renderKey("esc", tx("term.bar.esc", "Esc"), () => sendWithModifiers("\x1b", false), {
        ariaLabel: tx("term.bar.escape", "Escape"),
      })}
      {renderKey("tab", tx("term.bar.tab", "Tab"), () => sendWithModifiers("\t", false), {
        ariaLabel: tx("term.bar.tab", "Tab"),
      })}
      {renderKey("ctrl", tx("term.bar.ctrl", "Ctrl"), toggleCtrl, {
        ariaLabel:
          ctrl === "locked"
            ? tx("term.bar.ctrlLocked", "Ctrl (locked)")
            : ctrl === "armed"
              ? tx("term.bar.ctrlActive", "Ctrl (active)")
              : tx("term.bar.ctrl", "Ctrl"),
        pressed: ctrl !== "off",
        modState: ctrl,
        ...(ctrl !== "off" ? { cls: "is-mod-on" } : {}),
      })}
      {renderKey("alt", tx("term.bar.alt", "Alt"), toggleAlt, {
        ariaLabel:
          alt === "locked"
            ? tx("term.bar.altLocked", "Alt (locked)")
            : alt === "armed"
              ? tx("term.bar.altActive", "Alt (active)")
              : tx("term.bar.alt", "Alt"),
        pressed: alt !== "off",
        modState: alt,
        ...(alt !== "off" ? { cls: "is-mod-on" } : {}),
      })}
      {renderKey("ctrl-c", "^C", () => sendWithModifiers("\x03", false), {
        ariaLabel: tx("term.bar.interrupt", "Interrupt (Ctrl+C)"),
        cls: "is-accent",
      })}
      {renderKey("up", "↑", () => sendArrow("up"), { ariaLabel: tx("term.bar.arrowUp", "Arrow Up") })}
      {renderKey("down", "↓", () => sendArrow("down"), { ariaLabel: tx("term.bar.arrowDown", "Arrow Down") })}
      {renderKey("left", "←", () => sendArrow("left"), { ariaLabel: tx("term.bar.arrowLeft", "Arrow Left") })}
      {renderKey("right", "→", () => sendArrow("right"), { ariaLabel: tx("term.bar.arrowRight", "Arrow Right") })}
      {renderKey("pipe", "|", () => sendWithModifiers("|", true), { ariaLabel: tx("term.bar.pipe", "Pipe") })}
      {renderKey("slash", "/", () => sendWithModifiers("/", true), { ariaLabel: tx("term.bar.slash", "Slash") })}
      {renderKey("tilde", "~", () => sendWithModifiers("~", true), { ariaLabel: tx("term.bar.tilde", "Tilde") })}
      {renderKey("dash", "-", () => sendWithModifiers("-", true), { ariaLabel: tx("term.bar.dash", "Dash") })}
      {onPaste
        ? renderKey(
            "paste",
            tx("term.bar.paste", "Paste"),
            () => {
              onHaptic?.("light");
              onPaste();
            },
            { ariaLabel: tx("term.bar.paste", "Paste") },
          )
        : null}
      {onToggleSelectionMode
        ? renderKey(
            "select",
            tx("term.bar.select", "Select"),
            () => {
              onHaptic?.("selection");
              onToggleSelectionMode();
            },
            {
              ariaLabel: tx("term.bar.selectionMode", "Selection mode"),
              pressed: selectionMode,
              ...(selectionMode ? { cls: "is-mod-on" } : {}),
            },
          )
        : null}
      {renderKey("dismiss-kb", "⌨↓", dismissKeyboard, {
        ariaLabel: tx("term.bar.dismissKeyboard", "Dismiss keyboard"),
      })}
    </div>
  );
}
