import type { MeasurementTarget, PluginMeasurements } from "../application/plugins/operations.ts";
import type { BrowserCoordinator } from "../browser/coordinator.ts";
import type { ComputerCoordinator } from "../computer/coordinator.ts";

export function createPluginMeasurements(
  browser: BrowserCoordinator,
  computer: ComputerCoordinator,
): PluginMeasurements {
  return {
    available: (kind) => kind === "browser" || (kind === "window" && computer.canMeasureWindow()),
    async targets(workspace, kind, signal) {
      signal.throwIfAborted();
      if (kind === "browser") return browser.viewportTargets(workspace);
      if (kind !== "window") return [];
      const observation = await computer.focusedWindow(workspace, signal).catch(() => undefined);
      signal.throwIfAborted();
      return observation ? [observation.target] : [];
    },
    async measure(workspace, target: MeasurementTarget, dimension, signal, check) {
      signal.throwIfAborted();
      check();
      if ((target.kind !== "browser" && target.kind !== "window") || (dimension !== "width" && dimension !== "height"))
        throw Error("permission_denied");
      // Target changes and expired leases are normal interruptions. A failed
      // observation must never count as a crash of the installed package.
      const pending =
        target.kind === "browser"
          ? browser.readViewport(workspace, target, dimension, signal)
          : computer.focusedWindow(workspace, signal, target, check).then((observation) => {
              if (!observation) throw Error("scope_changed");
              return observation[dimension];
            });
      const value = await pending.catch(() => {
        throw Error("scope_changed");
      });
      if (signal.aborted) throw Error("scope_changed");
      check();
      if (!Number.isSafeInteger(value) || value < 1 || value > 65535) throw Error("endpoint_unavailable");
      return value;
    },
  };
}
