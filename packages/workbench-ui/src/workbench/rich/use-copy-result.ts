import { useContext, useEffect, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { copyClientText } from "../../platform-io.ts";
import { ShellContext } from "../../shell/context.ts";

// Some embedded renderers handle their own clipboard feedback and return void.
export function useCopyResult(onCopy?: (text: string) => unknown) {
  const shell = useContext(ShellContext);
  const t = useT();
  const [copied, setCopied] = useState<string | null>(null);
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      request.current++;
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  async function copy(text: string, key = "text") {
    const id = ++request.current;
    if (timer.current !== null) clearTimeout(timer.current);
    setCopied(null);
    let result: unknown;
    try {
      result = await (onCopy ? onCopy(text) : copyClientText(text));
    } catch {
      result = false;
    }
    if (id !== request.current || result === undefined) return;
    if (!result) {
      shell?.overlays.toast(t("common.copyFailed"), { kind: "err" });
      return;
    }
    setCopied(key);
    timer.current = setTimeout(() => setCopied(null), 1500);
  }
  return { copied, copy };
}
