import { describe, expect, it } from "vitest";
import {
  BUILTIN_GENERAL_SKILL_SLUGS,
  BuiltinSkillsPolicy,
  builtinSkillsPoliciesEqual,
  countEnabledBuiltinSkills,
  DEFAULT_BUILTIN_SKILLS_POLICY,
  DEFAULT_LIBRARY_SETTINGS,
  isAllBuiltinSkillsEnabled,
  isBuiltinSkillEnabled,
  normalizeBuiltinSkillsPolicy,
  toggleAllBuiltinSkillsInPolicy,
  toggleBuiltinSkillInPolicy,
} from "./index.ts";

describe("BuiltinSkillsPolicy", () => {
  it("defaults to all enabled in LibrarySettings and helpers", () => {
    expect(DEFAULT_LIBRARY_SETTINGS.builtinSkills).toEqual({ enabled: true, disabled: [] });
    expect(isAllBuiltinSkillsEnabled(null)).toBe(true);
    expect(isAllBuiltinSkillsEnabled(undefined)).toBe(true);
    expect(isAllBuiltinSkillsEnabled(DEFAULT_BUILTIN_SKILLS_POLICY)).toBe(true);
    expect(countEnabledBuiltinSkills(BUILTIN_GENERAL_SKILL_SLUGS, null)).toBe(BUILTIN_GENERAL_SKILL_SLUGS.length);
  });

  it("normalizes duplicates, sort order, and master-off canonical shape", () => {
    expect(
      normalizeBuiltinSkillsPolicy({ enabled: true, disabled: ["ramulus-spec", "ramulus-genui", "ramulus-spec"] }),
    ).toEqual({
      enabled: true,
      disabled: ["ramulus-genui", "ramulus-spec"],
    });
    expect(normalizeBuiltinSkillsPolicy({ enabled: false, disabled: ["ramulus-genui"] })).toEqual({
      enabled: false,
      disabled: [],
    });
    expect(BuiltinSkillsPolicy.parse({})).toEqual({ enabled: true, disabled: [] });
  });

  it("handles individual toggling, collapsing last-off to master-off, and single-on from master-off", () => {
    const all = ["ramulus-genui", "ramulus-browser", "ramulus-computer"];

    // Disable one by one until all are off -> collapses to master-off
    let policy = DEFAULT_BUILTIN_SKILLS_POLICY;
    policy = toggleBuiltinSkillInPolicy(policy, "ramulus-genui", false, all);
    expect(policy).toEqual({ enabled: true, disabled: ["ramulus-genui"] });
    expect(isBuiltinSkillEnabled("ramulus-genui", policy)).toBe(false);
    expect(isBuiltinSkillEnabled("ramulus-browser", policy)).toBe(true);
    expect(countEnabledBuiltinSkills(all, policy)).toBe(2);

    policy = toggleBuiltinSkillInPolicy(policy, "ramulus-browser", false, all);
    expect(policy).toEqual({ enabled: true, disabled: ["ramulus-browser", "ramulus-genui"] });
    expect(countEnabledBuiltinSkills(all, policy)).toBe(1);

    policy = toggleBuiltinSkillInPolicy(policy, "ramulus-computer", false, all);
    expect(policy).toEqual({ enabled: false, disabled: [] });
    expect(countEnabledBuiltinSkills(all, policy)).toBe(0);

    // Turning on a single skill while master is off enables ONLY that skill
    const singleOn = toggleBuiltinSkillInPolicy(policy, "ramulus-browser", true, all);
    expect(singleOn).toEqual({ enabled: true, disabled: ["ramulus-computer", "ramulus-genui"] });
    expect(isBuiltinSkillEnabled("ramulus-browser", singleOn)).toBe(true);
    expect(isBuiltinSkillEnabled("ramulus-genui", singleOn)).toBe(false);
    expect(countEnabledBuiltinSkills(all, singleOn)).toBe(1);

    // Master toggle ON enables all
    expect(toggleAllBuiltinSkillsInPolicy(true)).toEqual({ enabled: true, disabled: [] });
    expect(toggleAllBuiltinSkillsInPolicy(false)).toEqual({ enabled: false, disabled: [] });
  });

  it("compares policies canonically with and without known skill list", () => {
    const all = ["ramulus-genui", "ramulus-browser"];
    expect(
      builtinSkillsPoliciesEqual(
        { enabled: true, disabled: ["ramulus-browser", "ramulus-genui"] },
        { enabled: false, disabled: [] },
        all,
      ),
    ).toBe(true);
    expect(
      builtinSkillsPoliciesEqual(
        { enabled: true, disabled: ["ramulus-genui"] },
        { enabled: true, disabled: ["ramulus-browser"] },
      ),
    ).toBe(false);
  });
});
