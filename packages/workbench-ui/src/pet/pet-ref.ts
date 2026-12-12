// Lightweight Pet identity helpers and Shell chrome summary hook with ZERO dependency on
// `@ramulus/pet` (315 KB 10-language species/colorway/pat-line catalog) or the full 85 KB `use-pet.ts`.
import type { HostState } from "@ramulus/client";
import {
  DEFAULT_PET_APPEARANCE,
  type PetAppearance,
  type PetPoseState,
  type PetRef,
  type PetStreamPhase,
  type PetSummary,
  type PetTurn,
} from "@ramulus/core";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useHostStore, useHostTree } from "../host.tsx";
import { useUi } from "../state/ui-store.ts";
import { resolvePetDisplayStatus } from "./display-status.ts";

const EMPTY_PETS: readonly PetSummary[] = [];
const EMPTY_TURNS: readonly PetTurn[] = [];

/** Strips any `source~` HostDirectory scope prefix from a Pet ID. */
export function rawPetId(petId: string): string {
  const split = petId.indexOf("~");
  return split >= 0 ? decodeURIComponent(petId.slice(split + 1)) : petId;
}

/** Builds a canonical `PetRef` from a `PetSummary` or `PetInstanceConfig`. */
export function toPetRef(pet: Pick<PetSummary, "hostId" | "dataEpoch" | "petId">): PetRef {
  return {
    hostId: pet.hostId,
    dataEpoch: pet.dataEpoch,
    petId: pet.petId,
  };
}

/** Compares two `PetRef` values across scoped and unscoped `petId` forms. */
export function samePetRef(a: PetRef | null | undefined, b: PetRef | null | undefined): boolean {
  if (!a || !b) return false;
  if (a.hostId !== b.hostId) return false;
  if (a.dataEpoch && b.dataEpoch && a.dataEpoch !== b.dataEpoch) return false;
  return a.petId === b.petId || rawPetId(a.petId) === rawPetId(b.petId);
}

/** Resolves a `PetSummary` from a multi-Host list given an optional `PetRef` and `primaryPetId`. */
export function resolvePetFromList(
  pets: readonly PetSummary[],
  ref: PetRef | null | undefined,
  primaryPetId?: string | null,
): PetSummary | null {
  if (pets.length === 0) return null;
  if (ref) {
    const exact = pets.find((p) => p.petId === ref.petId);
    if (exact) return exact;
    const byParts = pets.find(
      (p) =>
        p.hostId === ref.hostId &&
        (!ref.dataEpoch || !p.dataEpoch || p.dataEpoch === ref.dataEpoch) &&
        rawPetId(p.petId) === rawPetId(ref.petId),
    );
    if (byParts) return byParts;
  }
  if (primaryPetId) {
    const byPrimaryId = pets.find((p) => p.petId === primaryPetId || rawPetId(p.petId) === rawPetId(primaryPetId));
    if (byPrimaryId) return byPrimaryId;
  }
  return pets.find((p) => p.isPrimary) ?? pets[0] ?? null;
}

/** Avatar expression for a Pet: the pose of its unified display status (see `display-status.ts`). */
export function computePetPose(pet: PetSummary | null, phase?: PetStreamPhase | null, quiet?: boolean): PetPoseState {
  return resolvePetDisplayStatus(pet, { phase: phase ?? null, quiet: Boolean(quiet) }).pose;
}

export function usePetSlice<T>(petId: string | null | undefined, selector: (state: HostState) => T): T {
  const hostStore = useHostStore();
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!petId) return () => {};
      if (hostStore.subscribePet) return hostStore.subscribePet(petId, listener, false);
      return hostStore.subscribe(listener);
    },
    [hostStore, petId],
  );
  return useSyncExternalStore(
    subscribe,
    () => selector(hostStore.getState()),
    () => selector(hostStore.getState()),
  );
}

export interface PetChromeSummary {
  pet: PetSummary | null;
  primaryPet: PetSummary | null;
  allPets: readonly PetSummary[];
  configured: boolean;
  enabled: boolean;
  quiet: boolean;
  name: string;
  appearance: PetAppearance;
  pose: PetPoseState;
  activeWorkerCount: number;
  activeDelegationCount: number;
  unreadCount: number;
  blockingCount: number;
}

/** Lightweight chrome-only Pet summary hook used by Shell (never bundles `@ramulus/pet`). */
export function usePetChromeSummary(targetRef?: PetRef | null): PetChromeSummary {
  const allPets = useHostTree((s) => s.allPets ?? s.pets ?? EMPTY_PETS);
  const primaryPetId = useHostTree((s) => s.primaryPetId);
  const selectedRef = useUi((s) => s.selectedPetRef);

  const primaryPet = useMemo(() => resolvePetFromList(allPets, null, primaryPetId), [allPets, primaryPetId]);
  const effectivePet = useMemo(() => {
    const activePet = targetRef !== undefined ? resolvePetFromList(allPets, targetRef, primaryPetId) : primaryPet;
    return activePet ?? resolvePetFromList(allPets, selectedRef, primaryPetId) ?? primaryPet;
  }, [allPets, primaryPet, primaryPetId, selectedRef, targetRef]);

  const effectivePetId = effectivePet?.petId ?? null;
  const config = usePetSlice(effectivePetId, (s) => (effectivePetId ? (s.petConfigs?.[effectivePetId] ?? null) : null));
  const phase = usePetSlice(effectivePetId, (s) => (effectivePetId ? (s.petPhases?.[effectivePetId] ?? null) : null));
  const turns = usePetSlice(effectivePetId, (s) =>
    effectivePetId ? (s.petTurns?.[effectivePetId] ?? EMPTY_TURNS) : EMPTY_TURNS,
  );
  const activeTurn = useMemo(
    () => turns.find((item) => item.status === "running" || item.status === "queued") ?? null,
    [turns],
  );
  const livePhase: PetStreamPhase | null = useMemo(() => {
    if (phase) return phase;
    if (!effectivePetId || !activeTurn) return null;
    return {
      type: "pet.phase",
      petId: effectivePetId,
      turnId: activeTurn.turnId,
      phase: activeTurn.status === "queued" ? "queued" : "thinking",
      startedAt: activeTurn.startedAt ?? activeTurn.queuedAt,
    };
  }, [activeTurn, effectivePetId, phase]);

  return useMemo(() => {
    const appearance = effectivePet?.appearance ?? DEFAULT_PET_APPEARANCE;
    const enabled = effectivePet ? effectivePet.status !== "paused" && effectivePet.status !== "archived" : false;
    const quiet = Boolean(config?.quiet);
    const configured = Boolean(
      effectivePet && (effectivePet.configured !== false || effectivePet.name !== "Ramulus" || config?.configured),
    );
    const pose = computePetPose(effectivePet, livePhase, quiet);
    return {
      pet: effectivePet,
      primaryPet,
      allPets,
      configured,
      enabled,
      quiet,
      name: effectivePet?.name || "Ramulus",
      appearance,
      pose,
      activeWorkerCount: effectivePet?.activeWorkerCount ?? 0,
      activeDelegationCount: effectivePet?.activeDelegationCount ?? 0,
      unreadCount: effectivePet?.unreadCount ?? 0,
      blockingCount: effectivePet?.blockingCount ?? 0,
    };
  }, [allPets, config, effectivePet, livePhase, primaryPet]);
}
