// Lightweight one-time contextual coach mark wired to `ui.seenHints[hintId]`.
// Renders only until dismissed, then persists `seenHints[hintId] = true` in the UI store.
import { Icon, type IconName } from "../icons.tsx";
import { useUi, useUiStore } from "../state/ui-store.ts";

export interface CoachHintProps {
  hintId: string;
  text: string;
  icon?: IconName;
  className?: string;
  dismissLabel?: string;
  onDismiss?: () => void;
}

export function CoachHint({ hintId, text, icon, className, dismissLabel = "Dismiss", onDismiss }: CoachHintProps) {
  const seen = useUi((s) => Boolean(s.seenHints[hintId]));
  const store = useUiStore();

  if (seen) return null;

  const dismiss = () => {
    store.getState().set((s) => ({
      seenHints: { ...s.seenHints, [hintId]: true },
    }));
    onDismiss?.();
  };

  return (
    <div className={`coach-hint${className ? ` ${className}` : ""}`} role="status" data-hint-id={hintId}>
      {icon ? (
        <span className="coach-hint-ic" aria-hidden="true">
          <Icon name={icon} cls="xs" />
        </span>
      ) : null}
      <span className="coach-hint-text">{text}</span>
      <button type="button" className="coach-hint-close" aria-label={dismissLabel} onClick={dismiss}>
        <Icon name="x" cls="xs" />
      </button>
    </div>
  );
}
