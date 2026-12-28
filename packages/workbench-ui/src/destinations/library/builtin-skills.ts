import { type BuiltinSkillsPolicy, isBuiltinSkillEnabled, normalizeBuiltinSkillsPolicy } from "@ramulus/core";
import { computerLiveUiEnabled } from "../../computer/live-ui.ts";

const liveSkill = "ramulus-computer-live";

export function isVisibleBuiltinSkill(name: string): boolean {
  return name !== liveSkill || computerLiveUiEnabled();
}

// Editing the visible list must not silently opt a disabled skill back in.
export function applyVisibleSkillChanges(current: BuiltinSkillsPolicy, next: BuiltinSkillsPolicy): BuiltinSkillsPolicy {
  if (!next.enabled || isVisibleBuiltinSkill(liveSkill)) return normalizeBuiltinSkillsPolicy(next);
  const disabled = new Set(next.disabled);
  if (isBuiltinSkillEnabled(liveSkill, current)) disabled.delete(liveSkill);
  else disabled.add(liveSkill);
  return normalizeBuiltinSkillsPolicy({ ...next, disabled: [...disabled] });
}
