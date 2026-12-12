import type { SpecChange } from "@ramulus/core";
import { useMemo } from "react";
import { useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import type { DestDef, PaletteItem } from "../shell/types.ts";
import { lazyModule, SurfacePending } from "../ui/lazy-chunk.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { staticDestinationTab } from "./common.tsx";
import { useKnowledgeUi } from "./knowledge/store.ts";

const EMPTY_CHANGES: readonly SpecChange[] = [];

function SpecCrumb() {
  const t = useT();
  const changes = useHostTree((s) => s.specChanges ?? EMPTY_CHANGES);
  const specChangeId = useKnowledgeUi((s) => s.specChangeId);
  const active = changes.find((c) => c.id === specChangeId);
  return (
    <>
      <Icon name="spec" cls="xs" />
      <span>{t("rail.spec")}</span>
      {active ? (
        <>
          <span className="sep">/</span>
          <span className="cur ell">{active.title}</span>
        </>
      ) : null}
    </>
  );
}

function useSpecCommands(): PaletteItem[] {
  const api = useShell();
  const hostStore = useHostStore();
  const overlays = useOverlays();
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);
  return useMemo(
    () => [
      {
        group: "rail.spec",
        label: t("spec.mount"),
        icon: "spec",
        run: () => {
          api.go("spec");
          void import("./spec/SpecWizards.tsx").then((m) =>
            m.openSpecSourceWizard({ workspaces, hostStore, overlays, t }),
          );
        },
      },
    ],
    [api, hostStore, overlays, t, workspaces],
  );
}

const specViews = lazyModule(() => import("./SpecViews.tsx"));
const SpecTop = specViews.pick("SpecTop", null);
const SpecBody = specViews.pick("SpecBody", null);
const SpecStage = specViews.pick("SpecStage", <SurfacePending />);
const SpecRight = specViews.pick("SpecRight", null);

export const specDestination: DestDef = {
  id: "spec",
  label: "rail.spec",
  icon: "spec",
  SidebarTop: SpecTop,
  SidebarBody: () => <SpecBody />,
  tabs: { ...staticDestinationTab("spec:home", "rail.spec", "spec", SpecStage), bodyFlex: () => true },
  right: {
    tabs: [
      { id: "files", icon: "file", title: "spec.tab.files" },
      { id: "comments", icon: "comment", title: "spec.tab.comments" },
      { id: "runs", icon: "agent", title: "spec.tab.runs" },
    ],
    Render: ({ tab, visible }) => <SpecRight tab={tab} visible={visible} />,
  },
  Crumb: SpecCrumb,
  preload: () => {
    void specViews.preload();
  },
  useCommands: useSpecCommands,
};
