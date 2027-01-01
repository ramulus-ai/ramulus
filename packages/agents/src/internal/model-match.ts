import { type EffortAdjustment, splitFastEffortToken } from "@ramulus/core";
import { arr, type JsonObject, obj, str } from "./json.ts";

export { clampCanonicalEffort, matchModelOption, matchWireModelId } from "@ramulus/core";

/** Compare semantic levels, so e.g. "maximum" and "max" count as an exact acknowledgement. */
export function effortAdjustment(requested: string, sent: string, reported?: string): EffortAdjustment | null {
  const target = splitFastEffortToken(requested).effort;
  const level = splitFastEffortToken(sent).effort;
  if (target === level && (!reported || splitFastEffortToken(reported).effort === target)) return null;
  return { sent: level, ...(reported ? { reported } : {}) };
}

/** Native catalogs can advertise the same Fast mode through several fields. Only expose the capability. */
export function nativeFastSupport(model: JsonObject): boolean | undefined {
  if (model.supportsFast === true || model.supportsFastMode === true) return true;
  if (model.supportsFast === false || model.supportsFastMode === false) return false;
  const sources = [model.serviceTiers, model.additionalSpeedTiers, model.supportedServiceTiers];
  if (!sources.some(Array.isArray)) return undefined;
  return sources.flatMap(arr).some((tier) => {
    const info = obj(tier);
    const value = str(tier) || str(info.id) || str(info.value) || str(info.name);
    return /^(fast|priority|ultrafast|highspeed|turbo|lightning)$/i.test(value.trim());
  });
}
