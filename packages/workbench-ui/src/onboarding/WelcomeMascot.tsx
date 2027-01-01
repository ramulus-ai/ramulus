import "./welcome.css";
import type { CompanionAppearance } from "@ramulus/core";
import { CompanionAvatar } from "../companion/CompanionAvatar.tsx";
import { usePatReaction } from "../companion/use-companion.ts";
import { useLocale, useT } from "../i18n.tsx";

export function WelcomeMascot({ appearance }: { appearance: CompanionAppearance }) {
  const t = useT();
  const locale = useLocale();
  const { pat, patted, patTier, bubble } = usePatReaction(appearance.speciesId, locale);
  return (
    <div className="welcome-mascot">
      <button type="button" aria-label={t("ob.welcome.patHint")} title={t("ob.welcome.patHint")} onClick={pat}>
        <CompanionAvatar appearance={appearance} size={184} motion="hero" glow patted={patted} patTier={patTier} />
      </button>
      <span role="status">{bubble}</span>
    </div>
  );
}
