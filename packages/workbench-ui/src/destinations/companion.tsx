// Companion destination lazy shell: keeps CompanionAvatar (17-species SVGs + 45 KB CSS), use-companion.ts (85 KB),
// and @ramulus/companion (315 KB 10-language catalog) completely out of initial Workbench cold boot.

import type { HostState } from "@ramulus/client";
import { parseCompanionFsWorkspaceId } from "@ramulus/core";
import { formatList, resolveLocalePreference } from "@ramulus/i18n/runtime";
import { useMemo } from "react";
import { attachRefToCompanionComposer } from "../companion/companion-composer-refs.ts";
import {
  computeCompanionPose,
  useCompanionChromeSummary,
  useCompanionPhase,
  useCompanionSlice,
} from "../companion/companion-ref.ts";
import { resolveCompanionDisplayStatus, turnActionKey } from "../companion/display-status.ts";
import {
  COMPANION_EMPTY_KEY,
  COMPANION_FLEX_TYPES,
  companionIdOfTabKey,
  companionTalkKey,
  companionTurnTarget,
  companionWorkspaceTarget,
  isBorrowedWorkbenchTabKey,
  openCompanionViewTab,
  resolveCompanionDrop,
} from "../companion/keys.ts";
import { openTalkTabMenu, useTalkInTab } from "../companion/talk-tab.ts";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { FileIcon, type IconName } from "../icons.tsx";
import { companionCopyItems, fileCopyItems } from "../model/entity-copy.ts";
import { fileRevealItems } from "../model/file-reveal.ts";
import { keyType, type ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import type { DestDef, RightDef, TabInfo } from "../shell/types.ts";
import { type CompanionViewId, useUi } from "../state/ui-store.ts";
import { deferredSurface, lazyModule, SurfacePending } from "../ui/lazy-chunk.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { useWorkbenchTabInfo, workbenchTabSlotFamily } from "../workbench/index.tsx";
import { wsAndRest } from "../workbench/keys.ts";
import {
  clearFileSession,
  describeDirtyFileKey,
  dirtyFileKeysOf,
  useFileDirty,
} from "../workbench/model/file-sessions.ts";
import { prefetchCompanionTab, scheduleAdjacentCompanionTabs } from "./companion-preload.ts";

const companionViews = lazyModule(() => import("./companion-views.tsx"));
const CompanionSidebar = companionViews.pick("CompanionSidebar", null);
const NewCompanionAction = companionViews.pick("NewCompanionAction", null);
const CompanionTabRender = companionViews.pick("CompanionTabRender", <SurfacePending />);
const CompanionCrumb = companionViews.pick("CompanionCrumb", null);
const CompanionActivityLabel = companionViews.pick("CompanionActivityLabel", null);
const CompanionTopActions = companionViews.pick("CompanionTopActions", null);
const CompanionPanel = companionViews.pick("CompanionPanel", null);
// The phone inbox can start Talk alongside the destination module. Share
// the resolved lazy component so opening it also skips a Suspense frame.
export const CompanionTalkView = deferredSurface(() =>
  import("../companion/CompanionTalkView.tsx").then((m) => ({ default: m.CompanionTalkView })),
);
const LazyCompanionAvatar = deferredSurface(
  () => import("../companion/CompanionAvatar.tsx").then((m) => ({ default: m.CompanionAvatar })),
  null,
);

export function preloadCompanionDestination(): Promise<void> {
  return companionViews.preload();
}

function preloadCompanionTabSurface(key: string): Promise<void> {
  return companionViews.load().then((module) => module.preloadCompanionTabSurface(key));
}

const COMPANION_PANEL_TABS: RightDef["tabs"] = [
  { id: "overview", icon: "inbox", title: "companion.panel.overview" },
  { id: "workspaces", icon: "branch", title: "wb.projects" },
  { id: "work", icon: "goal", title: "companion.panel.work" },
  { id: "files", icon: "folder", title: "companion.panel.files" },
  { id: "capabilities", icon: "link", title: "companion.panel.capabilities" },
];

function useCompanionPanelCount(tab: string): number {
  const selected = useUi((s) => s.selectedCompanionRef);
  const { companion, primaryCompanion } = useCompanionChromeSummary(selected);
  const activeCompanion = companion ?? primaryCompanion;
  const companionId = activeCompanion?.companionId ?? null;
  const pendingPermissions = useCompanionSlice(companionId, (s) =>
    companionId ? (s.companionPermissions?.[companionId]?.length ?? 0) : 0,
  );
  const activeWorkCount = (activeCompanion?.activeWorkerCount ?? 0) + (activeCompanion?.activeDelegationCount ?? 0);
  const computerAlertCount = useHostTree(
    (s) =>
      (s.computerSessions ?? []).filter((sess) => sess.state === "handoff_waiting" || sess.state === "agent_acting")
        .length,
  );
  if (tab === "overview" || tab === "activity") return (activeCompanion?.blockingCount ?? 0) + pendingPermissions;
  if (tab === "work") return activeWorkCount;
  if (tab === "capabilities") return computerAlertCount;
  if (tab === "files") return 0;
  return 0;
}

function openCompanionCreateWizardLazy(api: ShellApi, opts?: { onCreated?: () => void }) {
  void import("../companion/CompanionCreateWizard.tsx").then((m) => m.openCompanionCreateWizard(api, opts));
}

const COMPANION_VIEW_NAV = [
  { id: "talk", icon: "comment", labelKey: "companion.view.talk" },
  { id: "matters", icon: "goal", labelKey: "companion.view.matters" },
  { id: "triggers", icon: "bolt", labelKey: "companion.view.triggers" },
  { id: "workspace", icon: "sparkles", labelKey: "companion.view.workspace" },
  { id: "capabilities", icon: "link", labelKey: "companion.view.capabilities" },
  { id: "settings", icon: "sliders", labelKey: "companion.view.settings" },
] as const satisfies ReadonlyArray<{
  id: CompanionViewId;
  icon: IconName;
  labelKey:
    | "companion.view.talk"
    | "companion.view.matters"
    | "companion.view.triggers"
    | "companion.view.workspace"
    | "companion.view.capabilities"
    | "companion.view.settings";
}>;

function resolveCompanionIdForGroup(host: HostState, targetCompanionId: string | null): string | null {
  // A create receipt can precede its catalog event. A scoped group must never
  // persist the primary Companion's chat while its own summary is loading.
  if (targetCompanionId) return targetCompanionId;
  const list = host.allCompanions ?? host.companions ?? [];
  const primary =
    list.find((p) => p.companionId === host.primaryCompanionId && p.status !== "archived") ??
    list.find((p) => p.status !== "archived") ??
    list[0];
  return primary?.companionId ?? null;
}

function seedCompanionGroup(host: HostState, targetCompanionId: string | null): string[] {
  const companionId = resolveCompanionIdForGroup(host, targetCompanionId);
  return [companionId ? companionTalkKey(companionId) : COMPANION_EMPTY_KEY];
}

function fillCompanionGroup(host: HostState, targetCompanionId: string | null): string {
  const companionId = resolveCompanionIdForGroup(host, targetCompanionId);
  return companionId ? companionTalkKey(companionId) : COMPANION_EMPTY_KEY;
}

function appendFileMentionToCompanionTalk(api: ShellApi, companionId: string, relPath: string): void {
  const name = relPath.split("/").pop() || relPath;
  attachRefToCompanionComposer(api, companionId, {
    ref: { kind: "file", workspaceId: null, path: relPath },
    label: name,
    sub: relPath !== name ? relPath : undefined,
    icon: "file",
  });
}

export function useCompanionTabInfo(key: string): TabInfo {
  const t = useT();
  const type = keyType(key);
  const talkInTab = useTalkInTab(type === "companion-talk");
  const isBorrowed = isBorrowedWorkbenchTabKey(key);
  const wbInfo = useWorkbenchTabInfo(isBorrowed ? key : "");
  const tabCompanionId = companionIdOfTabKey(key);
  const companion = useHostTree((s) => {
    const list = s.allCompanions ?? s.companions ?? [];
    if (tabCompanionId) return list.find((p) => p.companionId === tabCompanionId);
    return list.find((p) => p.companionId === s.primaryCompanionId) ?? list[0];
  });
  const companionId = companion?.companionId ?? null;
  const effectivePhase = useCompanionPhase(companionId);
  const workspaceId = type === "companion-workspace" ? companionWorkspaceTarget(key).workspaceId : null;
  const workspaceName = useHostTree((s) =>
    workspaceId ? s.workspaces.find((w) => w.id === workspaceId && !w.archived)?.name : undefined,
  );
  const inspectedTurnId = type === "companion-turn" ? companionTurnTarget(key).turnId : null;
  const inspectedStatus = useCompanionSlice(inspectedTurnId ? companionId : null, (s) =>
    inspectedTurnId && companionId
      ? s.companionTurns?.[companionId]?.find((turn) => turn.turnId === inspectedTurnId)?.status
      : undefined,
  );
  const quiet = useCompanionSlice(companionId, (s) =>
    companionId ? Boolean(s.companionConfigs?.[companionId]?.quiet) : false,
  );
  const pendingPermissions = useCompanionSlice(companionId, (s) =>
    companionId ? (s.companionPermissions?.[companionId]?.length ?? 0) : 0,
  );
  const fileDirty = useFileDirty(type === "file" && !isBorrowed ? key : "");

  if (isBorrowed) {
    const baseMenu = wbInfo.menu;
    return {
      ...wbInfo,
      menu: (api, paneId) => [
        {
          label: t("companion.ws.openInWorkbench"),
          icon: "panels",
          run: () => api.openTab(key, { dest: "workbench", beside: true }),
        },
        ...(baseMenu ? [{ sep: true as const }, ...baseMenu(api, paneId)] : []),
      ],
    };
  }

  switch (type) {
    case "companion-talk": {
      const pose = computeCompanionPose(companion ?? null, effectivePhase, quiet);
      const status = resolveCompanionDisplayStatus(companion ?? null, {
        phase: effectivePhase,
        quiet,
        pendingPermissions,
      });
      return {
        title: companion?.name || t("companion.view.talk"),
        tip: companion ? `${companion.name} · ${t(status.labelKey)}` : t("companion.view.talk"),
        unread: Boolean(
          companion && (companion.unreadCount > 0 || companion.blockingCount > 0 || pendingPermissions > 0),
        ),
        ...(companion
          ? {
              menu: (api) => companionCopyItems(api, companion),
              ...(talkInTab && {
                activeMenu: {
                  open: openTalkTabMenu,
                  label: effectivePhase ? (
                    <CompanionActivityLabel name={companion.name} status={status} phase={effectivePhase} />
                  ) : null,
                },
              }),
              mark: (
                <span className="companion-tab-av" aria-hidden="true">
                  <LazyCompanionAvatar appearance={companion.appearance} state={pose} size={talkInTab ? 24 : 18} />
                </span>
              ),
            }
          : { icon: "comment" as const }),
      };
    }
    case "companion-workspace":
      return { title: workspaceName ?? t("companion.panel.workspaces"), icon: "branch" };
    case "companion-matters":
      return { title: t("companion.view.matters"), icon: "goal" };
    case "companion-triggers":
      return { title: t("companion.view.triggers"), icon: "bolt" };
    case "companion-memory":
      return { title: t("companion.view.workspace"), icon: "sparkles" };
    case "companion-market":
    case "companion-capabilities":
      return { title: t("companion.view.capabilities"), icon: "link" };
    case "companion-settings":
      return { title: t("companion.view.settings"), icon: "sliders" };
    case "companion-studio":
      return { title: t("companion.studio.title"), icon: "palette" };
    case "companion-turn": {
      const turnId = inspectedTurnId;
      const title = t(turnActionKey(inspectedStatus));
      return {
        title,
        ...(turnId ? { badge: turnId.slice(-6) } : {}),
        tip: turnId ? `${title} · ${turnId}` : title,
        icon: "inspect",
      };
    }
    case "file": {
      const { ws, rest } = wsAndRest(key);
      const name = rest.split("/").pop() ?? key;
      const ownerCompanionId = parseCompanionFsWorkspaceId(ws);
      const prefix = companion ? `${companion.name} · ` : "";
      const tip = fileDirty ? `${prefix}${rest} · ${t("file.unsaved")}` : `${prefix}${rest}`;
      return {
        title: name,
        tip,
        dirty: fileDirty,
        mark: (
          <span className="fmark" aria-hidden="true">
            <FileIcon name={name} />
          </span>
        ),
        menu: (api) => {
          const allCompanions = api.host.getState().allCompanions ?? api.host.getState().companions ?? [];
          const owner = ownerCompanionId ? allCompanions.find((p) => p.companionId === ownerCompanionId) : undefined;
          return [
            ...(owner
              ? [
                  {
                    label: t("companion.view.talk"),
                    icon: "comment" as const,
                    disabled: owner.status === "archived",
                    run: () => appendFileMentionToCompanionTalk(api, owner.companionId, rest),
                  },
                ]
              : []),
            ...fileCopyItems(api, { kind: "file", workspaceId: ws, path: rest }, owner?.workspacePath),
            ...fileRevealItems(api, ws, rest),
          ];
        },
      };
    }
    case "companion-empty":
      return { title: t("companion.space"), icon: "companion" };
    default:
      return { title: t("companion.space"), icon: "companion" };
  }
}

export const companionDestination: DestDef = {
  id: "companion",
  label: "rail.companion",
  railLabel: "rail.companion.short",
  icon: "companion",
  tree: "folder",
  SidebarBody: CompanionSidebar,
  HeaderAction: NewCompanionAction,
  tabs: {
    seed: seedCompanionGroup,
    resolveDropKey: resolveCompanionDrop,
    fill: fillCompanionGroup,
    useInfo: useCompanionTabInfo,
    Render: CompanionTabRender,
    bodyFlex: (key) => COMPANION_FLEX_TYPES.has(keyType(key)),
    beforeClose: (api, keys) => {
      const dirtyKeys = dirtyFileKeysOf(keys);
      if (!dirtyKeys.length) return true;
      const names = dirtyKeys.map((k) => describeDirtyFileKey(k));
      return api.overlays
        .confirm({
          title: api.t("file.unsavedCloseTitle"),
          body:
            names.length === 1
              ? api.t("file.unsavedCloseOne", { path: names[0] ?? "" })
              : api.t("file.unsavedCloseMany", {
                  n: names.length,
                  list: formatList(names.slice(0, 4), resolveLocalePreference(api.ui.getState().prefs.locale)),
                }),
          ok: api.t("file.discardAndClose"),
          danger: true,
        })
        .then((ok) => {
          if (ok) {
            for (const k of dirtyKeys) clearFileSession(k);
          }
          return ok;
        });
    },
    prefetch: (host, key, priority) => {
      void prefetchCompanionTab(host, key, priority ?? "commit", preloadCompanionTabSurface);
    },
    warmAdjacent: (host, keys) => scheduleAdjacentCompanionTabs(host, keys, preloadCompanionTabSurface),
    slotFamily: (key) => workbenchTabSlotFamily(key),
    newTabItems: (api: ShellApi, paneId: string): MenuItem[] => {
      const t = api.t;
      const companions = api.host.getState().allCompanions ?? api.host.getState().companions ?? [];
      if (companions.length === 0) {
        return [
          {
            label: t("companion.create.title"),
            icon: "plus",
            run: () => openCompanionCreateWizardLazy(api, { onCreated: () => openCompanionViewTab(api, "talk") }),
          },
        ];
      }
      return [
        { label: t("companion.view.talk"), icon: "comment", run: () => openCompanionViewTab(api, "talk", { paneId }) },
        {
          label: t("wb.newBrowser"),
          icon: "globe",
          run: () => api.actions.newBrowser(undefined, { paneId, dest: "companion" }),
        },
        {
          label: t("companion.view.matters"),
          icon: "goal",
          run: () => openCompanionViewTab(api, "matters", { paneId }),
        },
        {
          label: t("companion.view.triggers"),
          icon: "bolt",
          run: () => openCompanionViewTab(api, "triggers", { paneId }),
        },
        {
          label: t("companion.view.workspace"),
          icon: "sparkles",
          run: () => openCompanionViewTab(api, "workspace", { paneId }),
        },
        {
          label: t("companion.view.capabilities"),
          icon: "link",
          run: () => openCompanionViewTab(api, "capabilities", { paneId }),
        },
        { sep: true },
        {
          label: t("companion.studio.title"),
          icon: "palette",
          run: () => openCompanionViewTab(api, "studio", { paneId }),
        },
        {
          label: t("companion.view.settings"),
          icon: "sliders",
          run: () => openCompanionViewTab(api, "settings", { paneId }),
        },
        {
          label: t("companion.panel.workspaces"),
          icon: "branch",
          run: () => {
            api.setRtab("workspaces");
            api.setRight(true);
          },
        },
        {
          label: t("companion.panel.files"),
          icon: "folder",
          run: () => {
            api.setRtab("files");
            api.setRight(true);
          },
        },
        { sep: true },
        {
          label: t("companion.create.title"),
          icon: "plus",
          run: () => openCompanionCreateWizardLazy(api, { onCreated: () => openCompanionViewTab(api, "talk") }),
        },
      ];
    },
  },
  Crumb: CompanionCrumb,
  TopActions: CompanionTopActions,
  preload: () => {
    void import("./companion-views.tsx").then((m) => m.preloadCompanionSurfaces());
    void companionViews.preload();
  },
  right: {
    tabs: COMPANION_PANEL_TABS,
    Render: CompanionPanel,
    useCount: useCompanionPanelCount,
  },
  useCommands() {
    const api = useShell();
    const t = useT();

    return useMemo(
      () => [
        ...COMPANION_VIEW_NAV.map((item) => ({
          id: `companion.view.${item.id}`,
          group: "companion.space" as const,
          label: `${t("companion.space")}: ${t(item.labelKey)}`,
          icon: item.icon,
          run: () => openCompanionViewTab(api, item.id),
        })),
        {
          id: "companion.view.studio",
          group: "companion.space" as const,
          label: `${t("companion.space")}: ${t("companion.studio.title")}`,
          icon: "palette" as IconName,
          run: () => openCompanionViewTab(api, "studio"),
        },
        {
          id: "companion.create",
          group: "companion.space" as const,
          label: t("companion.create.title"),
          icon: "plus" as IconName,
          run: () => openCompanionCreateWizardLazy(api, { onCreated: () => openCompanionViewTab(api, "talk") }),
        },
      ],
      [api, t],
    );
  },
};
