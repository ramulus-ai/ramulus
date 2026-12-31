import { androidInputText, NATIVE_TEXT_MAX_BYTES, type NativeDevice, type NativeDeviceAction } from "@ramulus/core";
import { type RefObject, useEffect, useEffectEvent, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { useShell } from "../shell/context.ts";

const keys = {
  Enter: "enter",
  Backspace: "backspace",
  Delete: "delete",
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
} as const;
type Input = Extract<NativeDeviceAction, { kind: "button" | "text" }>;
const bytes = (value: string) => new TextEncoder().encode(value).length;

// Keep keyboard events local to a real, focused input so composition, paste
// and Workbench shortcuts keep their usual ownership. Never read the clipboard.
export function DeviceKeyboard({
  input,
  device,
  extended,
  video,
  ready,
  perform,
}: {
  input: RefObject<HTMLInputElement | null>;
  device: NativeDevice;
  extended: boolean;
  video: boolean;
  ready: boolean;
  perform: (action: NativeDeviceAction, onSuccess?: () => void) => Promise<void>;
}) {
  const t = useT();
  const api = useShell();
  const android = device.kind === "android";
  const queue = useRef<Input[]>([]);
  const composing = useRef(false);
  const sending = useRef(false);
  const [revision, wake] = useState(0);
  const flush = useEffectEvent(async () => {
    if (!ready || sending.current || !input.current || document.activeElement !== input.current) return;
    // A burst already queued for the same focused Android field can follow
    // the previous receipt directly. A submission, blur or failure ends it.
    const focused = input.current;
    sending.current = true;
    try {
      for (let count = 0; count < 16 && input.current === focused && document.activeElement === focused; count++) {
        const next = queue.current.shift();
        if (!next) break;
        let confirmed = false;
        await perform(next, () => {
          confirmed = true;
        });
        if (!confirmed) {
          queue.current = [];
          break;
        }
        if (!android || (next.kind === "button" && next.button === "enter")) break;
      }
    } finally {
      sending.current = false;
      if (queue.current.length) wake((n) => n + 1);
    }
  });
  useEffect(() => {
    if (!ready || !revision || !queue.current.length) return;
    // On video, dispatch the first key next task. Subsequent keys can
    // still coalesce while waiting for its receipt. Slower screenshot
    // transports batch printable keys before the first round trip.
    const timer = setTimeout(() => void flush(), !video && queue.current[0]?.kind === "text" ? 45 : 0);
    return () => clearTimeout(timer);
  }, [ready, revision, video]);
  function enqueue(action: Input) {
    if (document.activeElement !== input.current) return;
    const last = queue.current.at(-1);
    if (action.kind === "text" && last?.kind === "text" && bytes(last.text + action.text) <= NATIVE_TEXT_MAX_BYTES) {
      last.text += action.text;
      return;
    }
    if (queue.current.length >= 16) {
      api.overlays.toast(t("mobileTools.sending"), { dedupeKey: "device-keyboard" });
      return;
    }
    queue.current.push(action);
    if (queue.current.length === 1) wake((n) => n + 1);
  }
  function text(value: string) {
    if (!value) return;
    if (/\p{Cc}/u.test(value) || bytes(value) > NATIVE_TEXT_MAX_BYTES) {
      api.overlays.toast(t("mobileTools.textLimit"));
      return;
    }
    if (android && device.androidIme !== "adbKeyboard" && !androidInputText(value)) {
      api.overlays.toast(
        t(
          !extended
            ? "mobileTools.androidText"
            : device.avd
              ? "mobileTools.textUnsupported"
              : "mobileTools.devicePaste",
        ),
        {
          dedupeKey: "device-keyboard",
        },
      );
      return;
    }
    enqueue({ kind: "text", id: device.id, text: value });
  }
  function consume(node: HTMLInputElement) {
    const value = node.value;
    node.value = "";
    text(value);
  }
  return (
    <input
      ref={input}
      className="device-keyboard"
      aria-label={t("mobileTools.keyboardInput")}
      inputMode="none"
      autoCapitalize="off"
      autoComplete="off"
      autoCorrect="off"
      spellCheck={false}
      onBlur={(e) => {
        queue.current = [];
        composing.current = false;
        e.currentTarget.value = "";
      }}
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={(e) => {
        if (!composing.current) return;
        composing.current = false;
        const committed = e.data ?? e.currentTarget.value;
        e.currentTarget.value = "";
        text(committed);
      }}
      onInput={(e) => {
        const event = e.nativeEvent as InputEvent;
        if (event.inputType === "insertFromComposition") {
          if (!composing.current) e.currentTarget.value = "";
          return;
        }
        if (!composing.current && !event.isComposing) consume(e.currentTarget);
      }}
      onPaste={(e) => {
        if (composing.current) return;
        e.preventDefault();
        e.stopPropagation();
        text(e.clipboardData.getData("text/plain"));
      }}
      onKeyDown={(e) => {
        if (
          !android ||
          composing.current ||
          e.nativeEvent.isComposing ||
          e.metaKey ||
          e.ctrlKey ||
          e.altKey ||
          e.shiftKey ||
          e.defaultPrevented
        )
          return;
        if (!Object.hasOwn(keys, e.key)) return;
        const button = keys[e.key as keyof typeof keys];
        if (!extended && button !== "enter" && button !== "backspace") return;
        e.preventDefault();
        e.stopPropagation();
        enqueue({ kind: "button", id: device.id, button });
      }}
    />
  );
}
