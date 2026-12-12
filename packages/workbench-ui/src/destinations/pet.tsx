// Pet destination lazy shell: keeps PetAvatar (17-species SVGs + 45 KB CSS), use-pet.ts (85 KB),
// and @ramulus/pet (315 KB 10-language catalog) completely out of initial Workbench cold boot.
import type { HostState } from "@ramulus/client";
import { parsePetFsWorkspaceId } from "@ramulus/core";
import { formatList, resolveLocalePreference } from "@ramulus/i18n/runtime";
import { useMemo } from "react";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { FileIcon, type IconName } from "../icons.tsx";
import { agentStatusFilter } from "../model/tree.ts";
import { resolvePetDisplayStatus } from "../pet/display-status.ts";
import {
  isBorrowedWorkbenchTabKey,
  openPetViewTab,
  PET_EMPTY_KEY,
  PET_FLEX_TYPES,
  petIdOfTabKey,
  petTalkKey,
  petTurnTarget,
} from "../pet/keys.ts";
import { PET_COMING_SOON, PetComingSoonCrumb, PetComingSoonView } from "../pet/PetComingSoon.tsx";
import { attachRefToPetComposer } from "../pet/pet-composer-refs.ts";
import { computePetPose, usePetChromeSummary, usePetSlice } from "../pet/pet-ref.ts";
import { resolvePetWorkspaceAccess } from "../pet/pet-workspaces-model.ts";
import { keyType, type ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import type { DestDef, RightDef, TabInfo } from "../shell/types.ts";
import type { PetViewId } from "../state/ui-store.ts";
import { deferredSurface, lazyModule, SurfacePending } from "../ui/lazy-chunk.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { writeClipboardText } from "../workbench/actions.tsx";
import { useWorkbenchTabInfo, workbenchTabSlotFamily } from "../workbench/index.tsx";
import { wsAndRest } from "../workbench/keys.ts";
import { prefetchWorkbenchTab } from "../workbench/model/file-preload.ts";
import {
  clearFileSession,
  describeDirtyFileKey,
  dirtyFileKeysOf,
  useFileDirty,
} from "../workbench/model/file-sessions.ts";

const petViews = lazyModule(() => import("./pet-views.tsx"));
const PetSidebar = petViews.pick("PetSidebar", null);
const NewPetAction = petViews.pick("NewPetAction", null);
const PetTabRender = petViews.pick("PetTabRender", <SurfacePending />);
const PetCrumb = petViews.pick("PetCrumb", null);
const PetTopActions = petViews.pick("PetTopActions", null);
const PetPanel = petViews.pick("PetPanel", null);
const LazyPetAvatar = deferredSurface(
  () => import("../pet/PetAvatar.tsx").then((m) => ({ default: m.PetAvatar })),
  null,
);

export function preloadPetDestination(): Promise<void> {
  return petViews.preload();
}

const PET_PANEL_TABS: RightDef["tabs"] = [
  { id: "activity", icon: "inbox", title: "pet.panel.activity" },
  { id: "workspaces", icon: "branch", title: "pet.panel.workspaces" },
  { id: "files", icon: "folder", title: "pet.panel.files" },
  { id: "computer", icon: "monitor", title: "pet.panel.computer" },
];

function usePetPanelCount(tab: string): number {
  const { pet, primaryPet } = usePetChromeSummary();
  const activePet = pet ?? primaryPet;
  const petId = activePet?.petId ?? null;
  const petHostId = activePet?.hostId ?? null;
  const pendingPermissions = usePetSlice(petId, (s) => (petId ? (s.petPermissions?.[petId]?.length ?? 0) : 0));
  const petGrants = usePetSlice(petId, (s) => (petId ? (s.petConfigs?.[petId]?.workspaceGrants ?? null) : null));
  const defaultPolicy = useHostTree((s) => s.petDefaults?.defaultWorkspacePolicy ?? "readonly_all");
  const workspaceAlertCount = useHostTree((s) => {
    if (tab !== "workspaces" || !petHostId) return 0;
    const accessibleWsIds = new Set<string>();
    for (const w of s.workspaces) {
      if (w.archived || w.role === "pet") continue;
      if (w.hostId && w.hostId !== petHostId) continue;
      if (resolvePetWorkspaceAccess(w, petGrants, defaultPolicy).effective !== "none") {
        accessibleWsIds.add(w.id);
      }
    }
    if (accessibleWsIds.size === 0) return 0;
    let count = 0;
    for (const a of s.agents) {
      if (!a.archived && accessibleWsIds.has(a.workspaceId) && agentStatusFilter(a) === "needs") {
        count += 1;
      }
    }
    return count;
  });
  const computerAlertCount = useHostTree(
    (s) =>
      (s.computerSessions ?? []).filter((sess) => sess.state === "handoff_waiting" || sess.state === "agent_acting")
        .length,
  );
  if (tab === "activity") return (activePet?.blockingCount ?? 0) + pendingPermissions;
  if (tab === "workspaces") return workspaceAlertCount;
  if (tab === "computer") return computerAlertCount;
  return 0;
}

function openPetCreateWizardLazy(api: ShellApi, opts?: { onCreated?: () => void }) {
  void import("../pet/PetCreateWizard.tsx").then((m) => m.openPetCreateWizard(api, opts));
}

const PET_VIEW_NAV = [
  { id: "talk", icon: "comment", labelKey: "pet.view.talk" },
  { id: "matters", icon: "goal", labelKey: "pet.view.matters" },
  { id: "triggers", icon: "bolt", labelKey: "pet.view.triggers" },
  { id: "workspace", icon: "read", labelKey: "pet.view.workspace" },
  { id: "market", icon: "spark", labelKey: "pet.view.market" },
  { id: "settings", icon: "sliders", labelKey: "pet.view.settings" },
] as const satisfies ReadonlyArray<{
  id: PetViewId;
  icon: IconName;
  labelKey:
    | "pet.view.talk"
    | "pet.view.matters"
    | "pet.view.triggers"
    | "pet.view.workspace"
    | "pet.view.market"
    | "pet.view.settings";
}>;

function resolvePetIdForGroup(host: HostState, targetPetId: string | null): string | null {
  const list = host.allPets ?? host.pets ?? [];
  if (targetPetId && list.some((p) => p.petId === targetPetId)) return targetPetId;
  const primary =
    list.find((p) => p.petId === host.primaryPetId && p.status !== "archived") ??
    list.find((p) => p.status !== "archived") ??
    list[0];
  return primary?.petId ?? targetPetId ?? null;
}

function seedPetGroup(host: HostState, targetPetId: string | null): string[] {
  const petId = resolvePetIdForGroup(host, targetPetId);
  return [petId ? petTalkKey(petId) : PET_EMPTY_KEY];
}

function fillPetGroup(host: HostState, targetPetId: string | null): string {
  const petId = resolvePetIdForGroup(host, targetPetId);
  return petId ? petTalkKey(petId) : PET_EMPTY_KEY;
}

function appendFileMentionToPetTalk(api: ShellApi, petId: string, relPath: string): void {
  const name = relPath.split("/").pop() || relPath;
  attachRefToPetComposer(api, petId, {
    ref: { kind: "file", workspaceId: null, path: relPath },
    label: name,
    sub: relPath !== name ? relPath : undefined,
    icon: "file",
  });
}

export function usePetTabInfo(key: string): TabInfo {
  const t = useT();
  const type = keyType(key);
  const isBorrowed = isBorrowedWorkbenchTabKey(key);
  const wbInfo = useWorkbenchTabInfo(isBorrowed ? key : "");
  const tabPetId = petIdOfTabKey(key);
  const pet = useHostTree((s) => {
    const list = s.allPets ?? s.pets ?? [];
    if (tabPetId) return list.find((p) => p.petId === tabPetId);
    return list.find((p) => p.petId === s.primaryPetId) ?? list[0];
  });
  const petId = pet?.petId ?? null;
  const phase = usePetSlice(petId, (s) => (petId ? (s.petPhases?.[petId] ?? null) : null));
  const activeTurn = usePetSlice(petId, (s) =>
    petId
      ? ((s.petTurns?.[petId] ?? []).find((item) => item.status === "running" || item.status === "queued") ?? null)
      : null,
  );
  const quiet = usePetSlice(petId, (s) => (petId ? Boolean(s.petConfigs?.[petId]?.quiet) : false));
  const pendingPermissions = usePetSlice(petId, (s) => (petId ? (s.petPermissions?.[petId]?.length ?? 0) : 0));
  const effectivePhase =
    phase ??
    (petId && activeTurn
      ? {
          type: "pet.phase" as const,
          petId,
          turnId: activeTurn.turnId,
          phase: (activeTurn.status === "queued" ? "queued" : "thinking") as "queued" | "thinking",
          startedAt: activeTurn.startedAt ?? activeTurn.queuedAt,
        }
      : null);
  const fileDirty = useFileDirty(type === "file" && !isBorrowed ? key : "");

  if (isBorrowed) {
    const baseMenu = wbInfo.menu;
    return {
      ...wbInfo,
      menu: (api, paneId) => [
        {
          label: t("pet.ws.openInWorkbench"),
          icon: "panels",
          run: () => api.openTab(key, { dest: "workbench", beside: true }),
        },
        ...(baseMenu ? [{ sep: true as const }, ...baseMenu(api, paneId)] : []),
      ],
    };
  }

  switch (type) {
    case "pet-talk": {
      const pose = computePetPose(pet ?? null, effectivePhase, quiet);
      const status = resolvePetDisplayStatus(pet ?? null, { phase: effectivePhase, quiet, pendingPermissions });
      return {
        title: pet?.name || t("pet.view.talk"),
        tip: pet ? `${pet.name} · ${t(status.labelKey)}` : t("pet.view.talk"),
        unread: Boolean(pet && (pet.unreadCount > 0 || pet.blockingCount > 0 || pendingPermissions > 0)),
        ...(pet
          ? {
              mark: (
                <span className="pet-tab-av" aria-hidden="true">
                  <LazyPetAvatar appearance={pet.appearance} state={pose} size={18} />
                </span>
              ),
            }
          : { icon: "comment" as const }),
      };
    }
    case "pet-matters":
      return { title: t("pet.view.matters"), icon: "goal" };
    case "pet-triggers":
      return { title: t("pet.view.triggers"), icon: "bolt" };
    case "pet-memory":
      return { title: t("pet.view.workspace"), icon: "read" };
    case "pet-market":
      return { title: t("pet.view.market"), icon: "spark" };
    case "pet-settings":
      return { title: t("pet.view.settings"), icon: "sliders" };
    case "pet-studio":
      return { title: t("pet.studio.title"), icon: "palette" };
    case "pet-turn": {
      const { turnId } = petTurnTarget(key);
      return {
        title: t("pet.turn.detail"),
        ...(turnId ? { badge: turnId.slice(-6) } : {}),
        tip: turnId ? `${t("pet.turn.detail")} · ${turnId}` : t("pet.turn.detail"),
        icon: "inspect",
      };
    }
    case "file": {
      const { ws, rest } = wsAndRest(key);
      const name = rest.split("/").pop() ?? key;
      const ownerPetId = parsePetFsWorkspaceId(ws);
      const prefix = pet ? `${pet.name} · ` : "";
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
          const allPets = api.host.getState().allPets ?? api.host.getState().pets ?? [];
          const owner = ownerPetId ? allPets.find((p) => p.petId === ownerPetId) : undefined;
          const isLocal = api.host.isLocalWorkspace?.(ws) !== false;
          const reveal = isLocal ? api.platform.revealPath : undefined;
          const fullPath = owner?.workspacePath ? `${owner.workspacePath.replace(/\/+$/, "")}/${rest}` : rest;
          return [
            ...(owner
              ? [
                  {
                    label: t("pet.view.talk"),
                    icon: "comment" as const,
                    disabled: owner.status === "archived",
                    run: () => appendFileMentionToPetTalk(api, owner.petId, rest),
                  },
                ]
              : []),
            {
              label: t("file.copyPath"),
              icon: "copy" as const,
              run: () =>
                void writeClipboardText(rest).then((ok) => {
                  api.overlays.toast(ok ? t("ws.pathCopied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
                }),
            },
            ...(reveal && owner?.workspacePath
              ? [
                  {
                    label: t("ws.reveal"),
                    icon: "folder" as const,
                    run: () => reveal(fullPath),
                  },
                ]
              : []),
          ];
        },
      };
    }
    case "pet-empty":
      return { title: t("pet.space"), icon: "pet" };
    default:
      return { title: t("pet.space"), icon: "pet" };
  }
}

export const livePetDestination: DestDef = {
  id: "pet",
  label: "pet.space",
  icon: "pet",
  tree: "folder",
  SidebarBody: PetSidebar,
  HeaderAction: NewPetAction,
  tabs: {
    seed: seedPetGroup,
    fill: fillPetGroup,
    useInfo: usePetTabInfo,
    Render: PetTabRender,
    bodyFlex: (key) => PET_FLEX_TYPES.has(keyType(key)),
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
      if (key.startsWith("file:") || key.startsWith("diff:") || key.startsWith("wtdiff:")) {
        prefetchWorkbenchTab(host, key, priority);
      }
    },
    slotFamily: (key) => workbenchTabSlotFamily(key),
    newTabItems: (api: ShellApi, paneId: string): MenuItem[] => {
      const t = api.t;
      const pets = api.host.getState().allPets ?? api.host.getState().pets ?? [];
      if (pets.length === 0) {
        return [
          {
            label: t("pet.create.title"),
            icon: "plus",
            run: () => openPetCreateWizardLazy(api, { onCreated: () => openPetViewTab(api, "talk") }),
          },
        ];
      }
      return [
        { label: t("pet.view.talk"), icon: "comment", run: () => openPetViewTab(api, "talk", { paneId }) },
        { label: t("pet.view.matters"), icon: "goal", run: () => openPetViewTab(api, "matters", { paneId }) },
        { label: t("pet.view.triggers"), icon: "bolt", run: () => openPetViewTab(api, "triggers", { paneId }) },
        { label: t("pet.view.workspace"), icon: "read", run: () => openPetViewTab(api, "workspace", { paneId }) },
        { label: t("pet.view.market"), icon: "spark", run: () => openPetViewTab(api, "market", { paneId }) },
        { sep: true },
        { label: t("pet.studio.title"), icon: "palette", run: () => openPetViewTab(api, "studio", { paneId }) },
        { label: t("pet.view.settings"), icon: "sliders", run: () => openPetViewTab(api, "settings", { paneId }) },
        {
          label: t("pet.panel.workspaces"),
          icon: "branch",
          run: () => {
            api.setRtab("workspaces");
            api.setRight(true);
          },
        },
        {
          label: t("pet.panel.files"),
          icon: "folder",
          run: () => {
            api.setRtab("files");
            api.setRight(true);
          },
        },
        { sep: true },
        {
          label: t("pet.create.title"),
          icon: "plus",
          run: () => openPetCreateWizardLazy(api, { onCreated: () => openPetViewTab(api, "talk") }),
        },
      ];
    },
  },
  Crumb: PetCrumb,
  TopActions: PetTopActions,
  preload: () => {
    void import("./pet-views.tsx").then((m) => m.preloadPetSurfaces());
    void petViews.preload();
  },
  right: {
    tabs: PET_PANEL_TABS,
    Render: PetPanel,
    useCount: usePetPanelCount,
  },
  useCommands() {
    const api = useShell();
    const t = useT();

    return useMemo(
      () => [
        ...PET_VIEW_NAV.map((item) => ({
          id: `pet.view.${item.id}`,
          group: "pet.space" as const,
          label: `${t("pet.space")}: ${t(item.labelKey)}`,
          icon: item.icon,
          run: () => openPetViewTab(api, item.id),
        })),
        {
          id: "pet.view.studio",
          group: "pet.space" as const,
          label: `${t("pet.space")}: ${t("pet.studio.title")}`,
          icon: "palette" as IconName,
          run: () => openPetViewTab(api, "studio"),
        },
        {
          id: "pet.create",
          group: "pet.space" as const,
          label: t("pet.create.title"),
          icon: "plus" as IconName,
          run: () => openPetCreateWizardLazy(api, { onCreated: () => openPetViewTab(api, "talk") }),
        },
      ],
      [api, t],
    );
  },
};

const comingSoonPetDestination: DestDef = {
  id: "pet",
  label: "rail.pet",
  icon: "pet",
  Single: PetComingSoonView,
  Crumb: PetComingSoonCrumb,
  useCommands: () => [],
};

export const petDestination: DestDef = PET_COMING_SOON ? comingSoonPetDestination : livePetDestination;
