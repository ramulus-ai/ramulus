// Pet Stage tab keys — mirrors workbench/keys.ts so Pet reuses the shared Shell windowing & split-pane system.
// Keys:
// - pet-talk:<petId>         (primary companion conversation, seeded & auto-filled)
// - pet-matters:<petId>      (Matters Panorama)
// - pet-triggers:<petId>     (Triggers & Notification Rules)
// - pet-memory:<petId>       (Three-Tier Memory & Compaction Studio)
// - pet-market:<petId>       (Unified Pet Marketplace)
// - pet-settings:<petId>     (Per-Pet & Host Defaults Settings)
// - pet-studio:<petId>       (Interactive Look & Color Studio)
// - pet-turn:<petId>|<turnId>(Full-Stage Turn Trace Inspector)
// - pet-empty:none           (Welcome / Sanctuary empty tab when 0 Pets exist)
// - file:petfs_<petId>:<path>(Reused Workbench FileView tab for <petDir>)
import { isPetFsWorkspaceId, parsePetFsWorkspaceId } from "@ramulus/core";
import type { OpenBesideOption, ShellApi } from "../shell/api.ts";
import { keyArg, keyType } from "../shell/api.ts";
import type { PetViewId } from "../state/ui-store.ts";

export const PET_EMPTY_KEY = "pet-empty:none";

export const petTalkKey = (petId: string) => `pet-talk:${petId}`;
const petMattersKey = (petId: string) => `pet-matters:${petId}`;
const petTriggersKey = (petId: string) => `pet-triggers:${petId}`;
const petMemoryKey = (petId: string) => `pet-memory:${petId}`;
const petMarketKey = (petId: string) => `pet-market:${petId}`;
const petSettingsKey = (petId: string) => `pet-settings:${petId}`;
const petStudioKey = (petId: string) => `pet-studio:${petId}`;
export const petTurnKey = (petId: string, turnId: string) => `pet-turn:${petId}|${turnId}`;

const PET_VIEW_TAB_TYPES = new Set([
  "pet-talk",
  "pet-matters",
  "pet-triggers",
  "pet-memory",
  "pet-market",
  "pet-settings",
  "pet-studio",
]);

const PET_TAB_TYPES = new Set([...PET_VIEW_TAB_TYPES, "pet-turn", "pet-empty"]);

const BORROWED_WORKBENCH_TAB_TYPES = new Set([
  "agent",
  "new",
  "diff",
  "wtdiff",
  "term",
  "browser",
  "computer",
  "context",
  "graph",
  "project",
]);

function fileWorkspaceId(key: string): string {
  const arg = keyArg(key);
  const i = arg.indexOf(":");
  return i < 0 ? arg : arg.slice(0, i);
}

export const PET_FLEX_TYPES = new Set([
  ...PET_TAB_TYPES,
  "agent",
  "new",
  "file",
  "diff",
  "wtdiff",
  "term",
  "context",
  "browser",
  "computer",
  "graph",
]);

/** True when `key` is a Pet top-level view tab that drives `ui.petView`. */
export function isPetViewTabKey(key: string): boolean {
  return PET_VIEW_TAB_TYPES.has(keyType(key));
}

/** True when `key` is a borrowed Workbench tab (file/diff/agent/graph/computer/etc.) hosted inside Pet Stage. */
export function isBorrowedWorkbenchTabKey(key: string): boolean {
  const type = keyType(key);
  if (type === "file") {
    return !isPetFsWorkspaceId(fileWorkspaceId(key));
  }
  return BORROWED_WORKBENCH_TAB_TYPES.has(type);
}

export function petTurnTarget(key: string): { petId: string; turnId: string } {
  const arg = keyArg(key);
  const bar = arg.indexOf("|");
  if (bar < 0) return { petId: arg, turnId: "" };
  return { petId: arg.slice(0, bar), turnId: arg.slice(bar + 1) };
}

/** Extracts the owning `petId` from any Pet tab key (including `file:petfs_<petId>:<path>`). */
export function petIdOfTabKey(key: string): string | null {
  const type = keyType(key);
  if (type === "pet-empty") return null;
  if (type === "pet-turn") return petTurnTarget(key).petId || null;
  if (PET_TAB_TYPES.has(type)) return keyArg(key) || null;
  if (type === "file") return parsePetFsWorkspaceId(fileWorkspaceId(key));
  return null;
}

function petTabKeyForView(petId: string, view: PetViewId): string {
  switch (view) {
    case "talk":
      return petTalkKey(petId);
    case "matters":
      return petMattersKey(petId);
    case "triggers":
      return petTriggersKey(petId);
    case "workspace":
      return petMemoryKey(petId);
    case "market":
      return petMarketKey(petId);
    case "settings":
      return petSettingsKey(petId);
  }
}

export function petViewOfTabKey(key: string | null): PetViewId {
  if (!key) return "talk";
  switch (keyType(key)) {
    case "pet-matters":
      return "matters";
    case "pet-triggers":
      return "triggers";
    case "pet-memory":
      return "workspace";
    case "pet-market":
      return "market";
    case "pet-settings":
    case "pet-studio":
      return "settings";
    default:
      return "talk";
  }
}

/** Opens a Pet view tab (talk, matters, triggers, memory, market, settings, studio) on the shared Pet Stage. */
export function openPetViewTab(
  api: ShellApi,
  view: PetViewId | "studio",
  opts?: { petId?: string | null; beside?: OpenBesideOption; paneId?: string; matterSlug?: string | null },
): void {
  const uiState = api.ui.getState();
  const hostState = api.host.getState();
  const list = hostState.allPets ?? hostState.pets ?? [];
  const petId =
    opts?.petId ??
    uiState.selectedPetRef?.petId ??
    list.find((p) => p.petId === hostState.primaryPetId)?.petId ??
    list[0]?.petId ??
    null;

  if (opts?.matterSlug !== undefined) {
    api.ui.getState().set(() => ({ petActiveMatterSlug: opts.matterSlug ?? null }));
  }
  if (!petId) {
    api.go("pet");
    return;
  }

  const key = view === "studio" ? petStudioKey(petId) : petTabKeyForView(petId, view);
  api.ui.getState().set(() => ({
    petView: view === "studio" ? "settings" : view,
  }));
  api.openTab(key, {
    dest: "pet",
    ...(opts?.paneId ? { paneId: opts.paneId } : view === "talk" ? {} : { beside: opts?.beside ?? true }),
  });
}
