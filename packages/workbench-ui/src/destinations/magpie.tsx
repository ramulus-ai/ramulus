import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { DestDef } from "../shell/types.ts";
import { useUi } from "../state/ui-store.ts";
import { lazyModule, SurfacePending } from "../ui/lazy-chunk.tsx";

const magpieViews = lazyModule(() => import("./magpie/MagpieViews.tsx"));
const MagpiePage = magpieViews.pick("MagpiePage", <SurfacePending />);
const MagpieTopActions = magpieViews.pick("MagpieTopActions", null);

function MagpieCrumb() {
  const t = useT();
  const railVisible = useUi((s) => s.prefs.rail.visible);
  if (!railVisible) return null;
  return (
    <>
      <Icon name="magpie" cls="xs" />
      <span>{t("rail.magpie")}</span>
    </>
  );
}

export const magpieDestination: DestDef = {
  id: "magpie",
  label: "rail.magpie",
  railLabel: "rail.magpie.short",
  icon: "magpie",
  tip: "rail.magpieTip",
  Single: MagpiePage,
  immersive: true,
  Crumb: MagpieCrumb,
  TopActions: MagpieTopActions,
  preload: () => {
    void magpieViews.preload();
  },
};
