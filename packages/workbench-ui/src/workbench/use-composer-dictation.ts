import { type RefObject, useCallback, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import type { ComposerEditorHandle } from "./ComposerEditor.tsx";
import { useVoiceDictation, type VoiceDictationOptions } from "./use-voice-dictation.ts";

export function useComposerDictation(
  editor: RefObject<ComposerEditorHandle | null>,
  options: Omit<VoiceDictationOptions, "onCommitText">,
) {
  const t = useT();
  const [undoTarget, setUndoTarget] = useState<string | undefined | null>(null);
  const finishedAt = useRef(-Infinity);
  const justFinished = useCallback(() => performance.now() - finishedAt.current < 350, []);
  const voice = useVoiceDictation({
    ...options,
    onCommitText(text) {
      if (!editor.current) return;
      editor.current.commitDictation(text, () => setUndoTarget(null));
      finishedAt.current = performance.now();
      setUndoTarget(options.targetKey);
    },
  });
  const { phase, interimText } = voice;
  const active = phase !== "idle" && (phase !== "error" || voice.error?.canRetry);
  useLayoutEffect(() => {
    editor.current?.previewDictation(active ? interimText : null);
  }, [active, editor, interimText]);
  return {
    ...voice,
    justFinished,
    placeholder: phase === "listening" ? t("chat.dictateSpeak") : "",
    undo:
      undoTarget === options.targetKey && phase === "idle"
        ? () => {
            editor.current?.undoDictation();
            setUndoTarget(null);
          }
        : undefined,
  };
}
