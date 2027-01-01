import { expect, it } from "vitest";
import { hasPluginPreview } from "./channel.ts";

it.each([
  ["nightly", "", false, true],
  ["nightly", "0.2.0-nightly.9", false, true],
  ["nightly", "0.2.0", true, false],
  ["nightly", "0.2.0-beta.4", false, false],
  ["stable", "0.2.0", true, false],
  ["beta", "", true, false],
  ["", "0.2.0-nightly.9", false, false],
  ["", "0.2.0", true, false],
  ["", "", false, false],
  ["", "", true, true],
  ["", "0.0.1", true, true],
] as const)(
  "limits the plugin preview to the intended builds (%s, %s, private=%s)",
  (distribution, version, local, expected) => {
    expect(hasPluginPreview(distribution, version, local, false)).toBe(expected);
  },
);

it("supports local development", () => {
  expect(hasPluginPreview("", "", false, true)).toBe(true);
});
