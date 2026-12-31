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
