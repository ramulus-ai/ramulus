import type { DestDef } from "../shell/types.ts";
import { lazyModule, SurfacePending } from "../ui/lazy-chunk.tsx";
import { destinationCrumb } from "./common.tsx";

const views = lazyModule(() => import("./PluginViews.tsx"));

export const pluginsDestination: DestDef = {
  id: "plugins",
  label: "library.section.plugins",
  icon: "puzzle",
  tip: "plugins.workspace",
  Single: views.pick("PluginsHome", <SurfacePending variant="list" labelKey="common.loading" />),
  Crumb: destinationCrumb("library.section.plugins"),
  preload: () => {
    void views.preload();
  },
};
