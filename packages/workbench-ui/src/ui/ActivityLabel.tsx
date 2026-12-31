import { trackMotionVisibility } from "./motion-visibility.ts";

/** The highlight and the selectable label share a single run of text. */
export function ActivityLabel({ active, children }: { active: boolean; children: string }) {
  if (!active) return children;
  return (
    <span className="shine" ref={trackMotionVisibility}>
      {children}
    </span>
  );
}
