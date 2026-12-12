import { describe, expect, it } from "vitest";
import { applyDevBootParams, hasAnyDevBootOverride, parseDevBootParams } from "./dev-boot-params.ts";

function makeMemoryStorage(initial: Record<string, string> = {}): Pick<Storage, "getItem" | "setItem"> & {
  dump: Record<string, string>;
} {
  const dump: Record<string, string> = { ...initial };
  return {
    dump,
    getItem: (k) => dump[k] ?? null,
    setItem: (k, v) => {
      dump[k] = v;
    },
  };
}

describe("dev-boot-params", () => {
  it("parses skipOnboarding, appearance, locale, and palette aliases cleanly", () => {
    expect(parseDevBootParams("?skipOnboarding=1&appearance=dark&locale=zh-cn&palette=iris")).toEqual({
      skipOnboarding: true,
      appearance: "dark",
      locale: "zh-CN",
      palette: "iris",
    });
    expect(parseDevBootParams("?onboarded&appearance=system&locale=en-US&palette=invalid")).toEqual({
      skipOnboarding: true,
      appearance: "system",
      locale: "en",
      palette: null,
    });
    expect(parseDevBootParams("?skipOnboarding=0")).toEqual({
      skipOnboarding: false,
      appearance: null,
      locale: null,
      palette: null,
    });
  });

  it("stays completely inert when disabled (production Web/H5)", () => {
    const storage = makeMemoryStorage();
    const res = applyDevBootParams("?skipOnboarding=1&appearance=dark&locale=en&palette=rose", "ramulus.workbench.v1", {
      enabled: false,
      storage,
    });
    expect(hasAnyDevBootOverride(res)).toBe(false);
    expect(storage.dump).toEqual({});
  });

  it("merges requested overrides into persisted UI state without clobbering unrelated keys", () => {
    const storage = makeMemoryStorage({
      "ramulus.workbench.v1": JSON.stringify({
        state: {
          onboarded: false,
          seenHints: { welcome: true },
          prefs: { appearance: "light", locale: "zh-CN", density: "comfortable" },
        },
      }),
    });
    const res = applyDevBootParams(
      "?skipOnboarding=1&appearance=dark&locale=en&palette=slate",
      "ramulus.workbench.v1",
      {
        enabled: true,
        storage,
      },
    );
    expect(res).toEqual({
      skipOnboarding: true,
      appearance: "dark",
      locale: "en",
      palette: "slate",
    });
    const persisted = JSON.parse(storage.dump["ramulus.workbench.v1"] ?? "{}") as {
      state: { onboarded: boolean; seenHints: Record<string, boolean>; prefs: Record<string, unknown> };
    };
    expect(persisted.state.onboarded).toBe(true);
    expect(persisted.state.seenHints).toEqual({ welcome: true });
    expect(persisted.state.prefs).toEqual({
      appearance: "dark",
      locale: "en",
      palette: "slate",
      density: "comfortable",
    });
  });
});
