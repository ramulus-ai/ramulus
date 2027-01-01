import { useT } from "../i18n.tsx";
import { BrandEmblem } from "../icons.tsx";
import { OpeningPrompt } from "./Thread.tsx";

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
  opening,
  welcome,
  composer,
  notice,
  wrapRef,
  className,
  children,
}: React.PropsWithChildren<{
  opening?: React.ComponentProps<typeof OpeningPrompt> | undefined;
  welcome: React.ReactNode;
  composer: React.ReactNode;
  notice?: React.ReactNode;
  wrapRef?: React.RefObject<HTMLDivElement | null>;
  className?: string;
}>) {
  return (
    <div className={opening ? "conv" : `scroll new-agent-scroll${className ? ` ${className}` : ""}`}>
      <div ref={wrapRef} data-shell-swipe="reading" className={opening ? "conv" : "newwrap"}>
        {opening ? <OpeningPrompt {...opening} /> : welcome}
        {notice}
        {composer}
        {children}
      </div>
    </div>
  );
}
