import { useLayoutEffect, useRef } from "react";
import { usePresence } from "../ui/use-presence.ts";

/** Keep the last line through the exit, including when another tap reverses it. */
export function CompanionPatBubble({ line }: { line: string | null }) {
  const { mounted, state } = usePresence(!!line);
  const lastLine = useRef(line);
  useLayoutEffect(() => {
    if (line) lastLine.current = line;
  }, [line]);
  if (!mounted) return null;
  return (
    <span className="companion-pat-bubble" role="status" data-state={state} aria-hidden={!line || undefined}>
      {line ?? lastLine.current}
    </span>
  );
}
