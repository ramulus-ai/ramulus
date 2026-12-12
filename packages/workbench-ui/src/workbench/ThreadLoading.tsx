// The short reveal delay keeps warm loads from flashing. Only the status dots animate after reveal.
import { useT } from "../i18n.tsx";

export function ThreadLoading({ label, compact = false }: { label?: string; compact?: boolean }) {
  const t = useT();
  const text = label ?? t("conv.loading");
  return (
    <div
      className={`conv-loading thread-loading${compact ? " is-compact" : ""}`}
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <div className="thread-skel" aria-hidden="true">
        <div className="thread-skel-user">
          <span className="thread-skel-bubble" />
        </div>
        <div className="thread-skel-prose">
          <span className="thread-skel-line is-w1" />
          <span className="thread-skel-line is-w2" />
          <span className="thread-skel-line is-w3" />
        </div>
        {!compact ? (
          <div className="thread-skel-prose is-second">
            <span className="thread-skel-line is-w4" />
            <span className="thread-skel-line is-w5" />
          </div>
        ) : null}
      </div>
      <div className="thread-loading-foot">
        <span className="thread-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span>{text}</span>
      </div>
    </div>
  );
}
