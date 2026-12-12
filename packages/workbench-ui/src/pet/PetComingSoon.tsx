// Frontend product deferral gate for Pet: keeps backend and Pet views intact while presenting a calm Coming Soon stage.
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { EmptyState } from "../ui/EmptyState.tsx";

/** Flip to `false` to re-enable the full Pet destination on the frontend. */
export const PET_COMING_SOON = true;

export function PetComingSoonCrumb() {
  const t = useT();
  return (
    <>
      <span className="cur">{t("rail.pet")}</span>
      <span className="tag pet-soon-tag">{t("pet.comingSoon.badge")}</span>
    </>
  );
}

export function PetComingSoonView() {
  const api = useShell();
  const t = useT();
  return (
    <section className="pet-coming-soon" data-pet-coming-soon="true" aria-label={t("pet.comingSoon.title")}>
      <EmptyState
        surface="stage"
        scene="pet-companion"
        badge={
          <span className="pet-soon-pill" role="status">
            <Icon name="spark" cls="xs" />
            <span>{t("pet.comingSoon.badge")}</span>
          </span>
        }
        title={t("pet.comingSoon.title")}
        body={t("pet.comingSoon.body")}
        actions={
          <button
            type="button"
            className="btn primary"
            data-act="pet-coming-soon-back"
            onClick={() => api.go("workbench")}
          >
            <Icon name="panels" cls="xs" />
            <span>{t("pet.comingSoon.backToWorkbench")}</span>
          </button>
        }
      />
    </section>
  );
}
