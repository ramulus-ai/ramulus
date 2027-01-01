import { describe, expect, it } from "vitest";
import type { ExecutorInfo } from "./agent-protocol.ts";
import { matchModelOption, preferredModelSelection, resolveCatalogEffort } from "./model-selection.ts";

const models = ["vendor/a", "b"].map((id) => ({
  id,
  label: id,
  efforts: ["low", "medium", "high"],
  defaultEffort: null,
  isDefault: false,
}));
const exec = { id: "codex", capabilities: { fastTier: true }, readiness: { models } } as ExecutorInfo;
describe("shared model selection", () => {
  it("prefers exact IDs, accepts unique aliases and refuses ambiguous matches", () => {
    expect(matchModelOption("A", models)?.id).toBe("vendor/a");
    expect(matchModelOption("a", [...models, { id: "other/a" }])).toBeNull();
    expect(matchModelOption("id", [{ id: "ID" }, { id: "Id" }])).toBeNull();
    expect(matchModelOption("ID", [{ id: "ID" }, { id: "Id" }])?.id).toBe("ID");
  });
  it("keeps automatic gateway groups separate from direct models in both directions", () => {
    expect(matchModelOption("auto/b", models)).toBeNull();
    expect(matchModelOption("magpie/auto/b", models)).toBeNull();
    expect(matchModelOption("b", [{ id: "auto/b" }])).toBeNull();
    expect(matchModelOption("b", [{ id: "auto/b" }, { id: "vendor/b" }])?.id).toBe("vendor/b");
    expect(matchModelOption("auto/b", [...models, { id: "auto/b" }])?.id).toBe("auto/b");
  });
  it("previews the middle stop when no default is advertised and clamps unsupported levels", () => {
    expect(resolveCatalogEffort(models[0], null)).toBe("medium");
    expect(resolveCatalogEffort(models[0], "ultra")).toBe("high");
    expect(resolveCatalogEffort(models[0], "high-fast")).toBe("high");
  });
  it("keeps a pinned effort through an incomplete catalog and respects an explicit opt-out", () => {
    const prefs = { executorDefaults: { codex: { model: "b", effort: "max" } } };
    const tier = (effortsKnown?: boolean) =>
      preferredModelSelection(prefs, {
        ...exec,
        readiness: { ...exec.readiness, models: [{ ...models[1]!, efforts: [], effortsKnown }] },
      })?.effort;
    expect(tier()).toBe("max");
    expect(tier(true)).toBeNull();
  });
  it("keeps pins above learned choices and never borrows another model's Fast setting", () => {
    const prefs = {
      executorDefaults: { codex: { model: "a", effort: "high", fast: true } },
      byWorkspace: { ws: { byExecutor: { codex: { model: "b", effort: "low", fast: false } } } },
    };
    expect(preferredModelSelection(prefs, exec, "ws")).toMatchObject({ model: "vendor/a", effort: "high", fast: true });
    expect(preferredModelSelection(prefs, exec, "ws", "b")).toMatchObject({ model: "b", effort: "low", fast: false });
    expect(preferredModelSelection(prefs, exec, "new", "b")).toBeNull();
    expect(preferredModelSelection(prefs, exec, "ws", "unknown")).toBeNull();
  });
});
