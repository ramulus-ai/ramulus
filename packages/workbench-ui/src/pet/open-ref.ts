// Dispatches structured `PetMessageRef` deep-links inside the Workbench via the unified `ramulus://` router.
import type { HostStore } from "@ramulus/client";
import type { PetMessageRef } from "@ramulus/core";
import { findDeepLinkAgent, openPetRefUnified } from "../model/ramulus-navigation.ts";
import type { ShellApi } from "../shell/api.ts";

export { findDeepLinkAgent };

/** Dispatches a structured v2.0 `PetMessageRef` deep-link inside the Workbench. */
export function openPetMessageRef(api: ShellApi, ref: PetMessageRef, store: HostStore = api.host): void {
  openPetRefUnified(api, ref, store);
}
