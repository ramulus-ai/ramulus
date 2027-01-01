import { useT } from "../i18n.tsx";
import { BrandEmblem } from "../icons.tsx";

export function DraftWelcome({ where, compact }: { where: string; compact?: boolean }) {
  const t = useT();
  return (
    <>
      <div className="newwrap-mascot">
        <span className="ramulus" aria-hidden="true">
          <BrandEmblem size={compact ? 32 : 34} variant="hero" />
        </span>
      </div>
      <h2>
        {t("draft.headPre")}
        <b>{where}</b>
        {t("draft.headPost")}
      </h2>
    </>
  );
}

export function DraftPage({
  opening = false,
  wrapRef,
  className,
  children,
}: React.PropsWithChildren<{
  opening?: boolean;
  wrapRef?: React.RefObject<HTMLDivElement | null>;
  className?: string;
}>) {
  return (
    <div className={opening ? "conv" : `scroll new-agent-scroll${className ? ` ${className}` : ""}`}>
      <div ref={wrapRef} data-shell-swipe="reading" className={opening ? "conv" : "newwrap"}>
        {children}
      </div>
    </div>
  );
}
