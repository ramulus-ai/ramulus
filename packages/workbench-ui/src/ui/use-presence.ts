// Exit-preserving presence hook for overlays, sheets, and floating surfaces.
// Keeps closing content mounted for `exitMs` with `state="closing"` so GPU exit animations
// complete cleanly instead of snapping to blank, and unmounts immediately under reduced motion.
import { useEffect, useRef, useState } from "react";
import { prefersReducedMotion } from "../workbench/use-smooth-stream.ts";

export interface PresenceState {
  mounted: boolean;
  state: "open" | "closing";
}

export function usePresence(open: boolean, exitMs = 160): PresenceState {
  const [mounted, setMounted] = useState(open);
  const openRef = useRef(open);
  openRef.current = open;

  // Mount synchronously during render when opening so layout/focus effects see the node immediately.
  if (open && !mounted) {
    setMounted(true);
  }

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (!mounted) return;
    if (exitMs <= 0 || prefersReducedMotion()) {
      setMounted(false);
      return;
    }
    const timer = setTimeout(() => {
      if (!openRef.current) setMounted(false);
    }, exitMs);
    return () => clearTimeout(timer);
  }, [exitMs, mounted, open]);

  return {
    mounted: open || mounted,
    state: open ? "open" : "closing",
  };
}
