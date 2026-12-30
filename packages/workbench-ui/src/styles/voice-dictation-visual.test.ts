import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const WORKBENCH_CSS = readFileSync(resolve(import.meta.dirname, "workbench.css"), "utf8");

const activeDockRule =
  /\.composer-voice-status\.voice-dock\[data-state\]:not\(\[data-state="error"\]\)\s*\{([^}]*)\}/.exec(
    WORKBENCH_CSS,
  )?.[1];

describe("VoiceDictationBar locked surface", () => {
  for (const surface of ["Desktop", "Tablet", "Phone Light", "Phone Dark"] as const) {
    it(`keeps the active dock transparent on ${surface}`, () => {
      expect(activeDockRule).toContain("background: transparent;");
      expect(activeDockRule).toContain("box-shadow: none;");
    });
  }

  it("leaves the error surface available for recovery feedback", () => {
    const errorRule = /\.composer-voice-status\.voice-dock\[data-state="error"\]\s*\{([^}]*)\}/.exec(
      WORKBENCH_CSS,
    )?.[1];

    expect(errorRule).toContain("background: color-mix");
    expect(errorRule).not.toContain("background: transparent;");
  });
});
