// Deferred Pet destination UI surfaces: loaded on demand when entering the Pet destination so
// Workbench cold boot never parses PetAvatar (17-species SVGs + 45 KB CSS), use-pet.ts (85 KB),
// or @ramulus/pet (315 KB 10-language species/colorway/pat-line catalog).
import { binaryFilePreview, type PetRef } from "@ramulus/core";
import { useMemo } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { resolvePetDisplayStatus } from "../pet/display-status.ts";
import { isBorrowedWorkbenchTabKey, openPetViewTab, PET_EMPTY_KEY, petIdOfTabKey, petTurnTarget } from "../pet/keys.ts";
import { PetAvatar } from "../pet/PetAvatar.tsx";
import {
  resolvePetFromList,
  toPetRef,
  usePetActions,
  usePetSlice,
  usePetSummary,
  usePetsDirectory,
  usePetTurns,
} from "../pet/use-pet.ts";
import { keyType, type ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { deferredSurface } from "../ui/lazy-chunk.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { writeClipboardText } from "../workbench/actions.tsx";
import { WorkbenchTabRender } from "../workbench/index.tsx";
import { wsAndRest } from "../workbench/keys.ts";
import { FileView } from "../workbench/lazy-surfaces.ts";
import { usePetTabInfo } from "./pet.tsx";

const PetList = deferredSurface(() => import("../pet/PetList.tsx").then((m) => ({ default: m.PetList })));
export const PetPanel = deferredSurface(() => import("../pet/PetPanel.tsx").then((m) => ({ default: m.PetPanel })));
const PetEmptySanctuary = deferredSurface(() =>
  import("../pet/PetCreateWizard.tsx").then((m) => ({ default: m.PetEmptySanctuary })),
);
const PetSidebarEmpty = deferredSurface(() =>
  import("../pet/PetCreateWizard.tsx").then((m) => ({ default: m.PetSidebarEmpty })),
);
const PetMarketView = deferredSurface(() =>
  import("../pet/PetMarketView.tsx").then((m) => ({ default: m.PetMarketView })),
);
const PetMattersView = deferredSurface(() =>
  import("../pet/PetMattersView.tsx").then((m) => ({ default: m.PetMattersView })),
);
const PetSettingsView = deferredSurface(() =>
  import("../pet/PetSettingsView.tsx").then((m) => ({ default: m.PetSettingsView })),
);
const PetTalkView = deferredSurface(() => import("../pet/PetTalkView.tsx").then((m) => ({ default: m.PetTalkView })));
const PetTriggersView = deferredSurface(() =>
  import("../pet/PetTriggersView.tsx").then((m) => ({ default: m.PetTriggersView })),
);
const PetTurnDetailView = deferredSurface(() =>
  import("../pet/PetTurnDetailView.tsx").then((m) => ({ default: m.PetTurnDetailView })),
);
const PetWorkspaceMemoryView = deferredSurface(() =>
  import("../pet/PetWorkspaceMemoryView.tsx").then((m) => ({ default: m.PetWorkspaceMemoryView })),
);
const LookStudio = deferredSurface(() => import("../pet/LookStudio.tsx").then((m) => ({ default: m.LookStudio })));

export function preloadPetSurfaces(): void {
  void PetTalkView.preload();
  void PetList.preload();
  void PetPanel.preload();
  void PetEmptySanctuary.preload();
}

function openPetCreateWizardLazy(api: ShellApi, opts?: { onCreated?: () => void }) {
  void import("../pet/PetCreateWizard.tsx").then((m) => m.openPetCreateWizard(api, opts));
}

function useActivePet(explicitPetId?: string | null) {
  const selectedPetRef = useUi((s) => s.selectedPetRef);
  const { allPets, primaryPet } = usePetsDirectory();
  const explicitPet = useMemo(
    () => (explicitPetId ? (allPets.find((p) => p.petId === explicitPetId) ?? null) : null),
    [allPets, explicitPetId],
  );
  const targetRef = explicitPet ? toPetRef(explicitPet) : selectedPetRef;
  const summaryState = usePetSummary(targetRef);
  const resolved = useMemo(
    () => explicitPet ?? summaryState.pet ?? resolvePetFromList(allPets, selectedPetRef, primaryPet?.petId) ?? null,
    [allPets, explicitPet, primaryPet?.petId, selectedPetRef, summaryState.pet],
  );
  const petRef: PetRef | null = useMemo(() => {
    if (resolved) return toPetRef(resolved);
    return selectedPetRef ?? null;
  }, [resolved, selectedPetRef]);

  return {
    pet: resolved,
    petRef,
    hostId: resolved?.hostId ?? null,
    pets: allPets,
    summary: summaryState,
  };
}

function PetTurnTabView({ petId, turnId, onClose }: { petId: string; turnId: string; onClose: () => void }) {
  const t = useT();
  const { turns, refresh } = usePetTurns(petId);
  const turn = useMemo(() => turns.find((item) => item.turnId === turnId) ?? null, [turnId, turns]);

  if (!turn) {
    return (
      <div className="pet-doc-scroll">
        <div className="pet-doc">
          <EmptyState
            surface="stage"
            scene="pet-companion"
            title={t("pet.turn.detail")}
            body={turnId}
            actions={
              <button type="button" className="btn sm" onClick={() => void refresh()}>
                <Icon name="reload" cls="xs" />
                <span>{t("pet.action.refresh")}</span>
              </button>
            }
          />
        </div>
      </div>
    );
  }

  return (
    <div className="pet-doc-scroll is-wide">
      <div className="pet-doc pet-doc-wide">
        <PetTurnDetailView petId={petId} turn={turn} onClose={onClose} />
      </div>
    </div>
  );
}

export function PetTabRender({ tabKey, paneId, hidden }: { tabKey: string; paneId: string; hidden?: boolean }) {
  const api = useShell();
  const requestedMarketCategory = useUi((s) => s.filter["pet:marketCategory"]);
  const type = keyType(tabKey);
  const tabPetId = petIdOfTabKey(tabKey);
  const { pet, petRef, hostId, pets } = useActivePet(tabPetId);

  if (isBorrowedWorkbenchTabKey(tabKey)) {
    return <WorkbenchTabRender tabKey={tabKey} paneId={paneId} {...(hidden !== undefined ? { hidden } : {})} />;
  }

  if (type === "file") {
    const { ws, rest } = wsAndRest(tabKey);
    const isImg = binaryFilePreview(rest)?.kind === "image";
    return <FileView key={isImg ? `file-img:${ws}` : tabKey} ws={ws} path={rest} paneId={paneId} />;
  }

  if (type === "pet-empty" || pets.length === 0 || !pet) {
    return <PetEmptySanctuary />;
  }

  switch (type) {
    case "pet-talk":
      return <PetTalkView petRef={petRef} />;
    case "pet-matters":
      return <PetMattersView petRef={petRef} />;
    case "pet-triggers":
      return <PetTriggersView petRef={petRef} />;
    case "pet-memory":
      return <PetWorkspaceMemoryView petRef={petRef} />;
    case "pet-market": {
      const initialCat =
        requestedMarketCategory === "connector" ||
        requestedMarketCategory === "mcp" ||
        requestedMarketCategory === "skill" ||
        requestedMarketCategory === "triggerPreset" ||
        requestedMarketCategory === "notificationPreset" ||
        requestedMarketCategory === "petTemplate" ||
        requestedMarketCategory === "petSkin" ||
        requestedMarketCategory === "preview"
          ? requestedMarketCategory
          : "all";
      return (
        <div className="pet-doc-scroll is-wide">
          <PetMarketView
            hostId={hostId}
            petId={pet.petId}
            petName={pet.name}
            initialCategory={initialCat}
            onAdopted={(pack) => {
              if (pack.category === "triggerPreset") {
                openPetViewTab(api, "triggers", { petId: pet.petId });
              }
            }}
            onOpenTalk={() => openPetViewTab(api, "talk", { petId: pet.petId })}
          />
        </div>
      );
    }
    case "pet-settings":
      return <PetSettingsView petRef={petRef} />;
    case "pet-studio":
      return (
        <div className="pet-doc-scroll">
          <div className="pet-doc">
            <LookStudio />
          </div>
        </div>
      );
    case "pet-turn": {
      const { petId: targetPetId, turnId } = petTurnTarget(tabKey);
      return (
        <PetTurnTabView petId={targetPetId || pet.petId} turnId={turnId} onClose={() => api.closeTab(tabKey, paneId)} />
      );
    }
    default:
      return <PetTalkView petRef={petRef} />;
  }
}

export function PetSidebar() {
  const { pets } = useActivePet();

  if (pets.length === 0) {
    return <PetSidebarEmpty />;
  }
  return <PetList />;
}

export function NewPetAction() {
  const api = useShell();
  const t = useT();
  return (
    <button
      type="button"
      className="ibtn"
      aria-label={t("pet.create.title")}
      data-tip={t("pet.create.title")}
      onClick={() => openPetCreateWizardLazy(api, { onCreated: () => openPetViewTab(api, "talk") })}
    >
      <Icon name="plus" cls="sm" />
    </button>
  );
}

export function PetCrumb({ tabKey }: { tabKey: string | null }) {
  const api = useShell();
  const t = useT();
  const type = tabKey ? keyType(tabKey) : "";
  const tabPetId = tabKey ? petIdOfTabKey(tabKey) : null;
  const info = usePetTabInfo(tabKey ?? PET_EMPTY_KEY);
  const { pet } = useActivePet(tabPetId);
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
  if (!pet) {
    return <span className="cur">{t("pet.space")}</span>;
  }

  const status = resolvePetDisplayStatus(pet, { phase: effectivePhase, quiet, pendingPermissions });
  const isTalkTab = !tabKey || type === "pet-talk" || type === "pet-empty";

  return (
    <>
      <button
        type="button"
        className="crumb-with-av pet-crumb-pet"
        onClick={() => openPetViewTab(api, "talk", { petId: pet.petId })}
        data-tip={t("pet.view.talk")}
      >
        <PetAvatar appearance={pet.appearance} state={status.pose} size={20} />
        <span>{pet.name}</span>
      </button>
      {status.announce ? (
        <span className={`pet-crumb-status is-${status.tone}`} role="status">
          <span className={`pet-crumb-dot is-${status.tone}`} aria-hidden="true" />
          <span>{t(status.labelKey)}</span>
        </span>
      ) : null}
      {!isTalkTab ? (
        <>
          <span className="sep">/</span>
          <span className="cur">{info.title}</span>
          {info.badge ? <span className="tag pet-crumb-host">{info.badge}</span> : null}
        </>
      ) : null}
    </>
  );
}

export function PetTopActions({ tabKey }: { tabKey: string | null }) {
  const api = useShell();
  const t = useT();
  const tabPetId = tabKey ? petIdOfTabKey(tabKey) : null;
  const { pet } = useActivePet(tabPetId);
  const { pausePet, resumePet } = usePetActions();
  if (!pet) return null;

  const type = tabKey ? keyType(tabKey) : "";
  const isStudio = type === "pet-studio";
  const isSettings = type === "pet-settings";
  const isBorrowed = Boolean(tabKey && isBorrowedWorkbenchTabKey(tabKey));

  const moreItems = (): MenuItem[] => [
    {
      label: t("pet.view.matters"),
      icon: "goal",
      run: () => openPetViewTab(api, "matters", { petId: pet.petId }),
    },
    {
      label: t("pet.view.triggers"),
      icon: "bolt",
      run: () => openPetViewTab(api, "triggers", { petId: pet.petId }),
    },
    {
      label: t("pet.view.workspace"),
      icon: "read",
      run: () => openPetViewTab(api, "workspace", { petId: pet.petId }),
    },
    {
      label: t("pet.view.market"),
      icon: "spark",
      run: () => openPetViewTab(api, "market", { petId: pet.petId }),
    },
    { sep: true },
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
    {
      label: t("pet.panel.computer"),
      icon: "monitor",
      run: () => {
        api.setRtab("computer");
        api.setRight(true);
      },
    },
    ...(pet.workspacePath
      ? [
          {
            label: t("file.copyPath"),
            icon: "copy" as const,
            run: () =>
              void writeClipboardText(pet.workspacePath ?? "").then((ok) => {
                api.overlays.toast(ok ? t("ws.pathCopied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
              }),
          },
        ]
      : []),
    ...(pet.status === "paused"
      ? [
          {
            label: t("pet.enableNow"),
            icon: "play" as const,
            run: () => void resumePet(pet.petId),
          },
        ]
      : pet.status !== "archived"
        ? [
            {
              label: t("pet.status.paused"),
              icon: "pause" as const,
              run: () => void pausePet(pet.petId),
            },
          ]
        : []),
    { sep: true },
    {
      label: t("pet.create.title"),
      icon: "plus",
      run: () => openPetCreateWizardLazy(api, { onCreated: () => openPetViewTab(api, "talk") }),
    },
  ];

  return (
    <div className="pet-top-acts">
      {isBorrowed && tabKey ? (
        <button
          type="button"
          className="btn xs ghost pet-top-pill"
          aria-label={t("pet.ws.openInWorkbench")}
          data-tip={t("pet.ws.openInWorkbench")}
          onClick={() => api.openTab(tabKey, { dest: "workbench", beside: true })}
        >
          <Icon name="panels" cls="xs" />
          <span className="pet-top-pill-lbl">{t("pet.ws.openInWorkbench")}</span>
        </button>
      ) : null}
      <button
        type="button"
        className={`btn xs ghost pet-top-pill${isStudio ? " is-on" : ""}`}
        aria-pressed={isStudio}
        aria-label={t("pet.studio.title")}
        data-tip={t("pet.studio.title")}
        onPointerEnter={() => void LookStudio.preload()}
        onFocus={() => void LookStudio.preload()}
        onClick={() => openPetViewTab(api, isStudio ? "talk" : "studio", { petId: pet.petId })}
      >
        <Icon name="palette" cls="xs" />
        <span className="pet-top-pill-lbl">{t("pet.studio.title")}</span>
      </button>
      <button
        type="button"
        className={`btn xs ghost pet-top-pill${isSettings ? " is-on" : ""}`}
        aria-pressed={isSettings}
        aria-label={t("pet.view.settings")}
        data-tip={t("pet.view.settings")}
        onPointerEnter={() => void PetSettingsView.preload()}
        onFocus={() => void PetSettingsView.preload()}
        onClick={() => openPetViewTab(api, isSettings ? "talk" : "settings", { petId: pet.petId })}
      >
        <Icon name="sliders" cls="xs" />
        <span className="pet-top-pill-lbl">{t("pet.settings")}</span>
      </button>
      <button
        type="button"
        className="ibtn sm"
        aria-label={t("common.more")}
        data-tip={t("common.more")}
        aria-haspopup="menu"
        onClick={(e) => api.overlays.menu(e.currentTarget, moreItems(), { align: "end" })}
      >
        <Icon name="more" cls="sm" />
      </button>
    </div>
  );
}
