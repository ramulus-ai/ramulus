/** Shared by the Workbench and Desktop. Host opt-in and restored sessions
 * must not enable Live while its UI is withdrawn. Keep emergency stop available. */
export function computerLiveUiEnabled(): boolean {
  return false;
}

export function visibleGuidanceScenario<T extends string>(scenario: T): T | "computer" {
  return scenario === "computer_live" && !computerLiveUiEnabled() ? "computer" : scenario;
}
