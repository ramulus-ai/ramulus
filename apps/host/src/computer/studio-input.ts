import type { StudioCursorTarget, StudioResult } from "@ramulus/core";
import type { DaemonHelloInfo } from "./ipc-client.ts";

type Inputs = Pick<
  StudioResult["capabilities"],
  "cursorEvents" | "separateCursorTargets" | "cursorUnavailable" | "shortcutHints"
>;

// Keep the old flag meaningful to old clients. Never infer display or crop
// support from window sampling, or keyboard access from pointer permissions.
export function studioInputs(caps: DaemonHelloInfo["capabilities"] | undefined, protectedArea: boolean) {
  const targets: StudioCursorTarget[] = [];
  const supported = caps?.targetedRecording === true && caps.studioRecording === true;
  if (supported && !protectedArea) {
    if (caps.separateCursorTargets === undefined) {
      if (caps.studioCursorEvents === true) targets.push("window");
    } else if (Array.isArray(caps.separateCursorTargets)) {
      for (const kind of ["window", "display", "region"] as const) {
        if ((kind === "window" || caps.studioDisplayGeometry) && caps.separateCursorTargets.includes(kind))
          targets.push(kind);
      }
    }
  }
  return {
    cursorEvents: targets.includes("window"),
    separateCursorTargets: targets,
    ...(!targets.length
      ? {
          cursorUnavailable: protectedArea
            ? "protected"
            : supported && caps.separateCursorTargets !== undefined
              ? "permission"
              : "unsupported",
        }
      : {}),
    shortcutHints: supported && !protectedArea && caps.studioShortcutHints === true,
  } satisfies Inputs;
}
