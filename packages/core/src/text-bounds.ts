// Pure UTF-16 surrogate-safe text bounding helpers for Host-projected read models.
// Keeps read-side display/metadata fields bounded without rejecting entire records or snapshots.
import { z } from "zod";

/** Normalize endpoint suffixes in one backwards pass, leaving the rest intact. */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end--;
  return value.slice(0, end);
}

/**
 * Truncates `value` to at most `maxLength` UTF-16 code units without splitting a surrogate pair.
 * Appends `ellipsis` when truncated and space permits.
 */
export function clampText(value: string, maxLength: number, ellipsis = "…"): string {
  if (maxLength <= 0) return "";
  if (value.length <= maxLength) return value;
  const keep = maxLength > ellipsis.length ? maxLength - ellipsis.length : maxLength;
  let end = keep;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  const head = value.slice(0, end);
  return maxLength > ellipsis.length ? `${head}${ellipsis}` : head;
}

/** Trims and clamps a string to `maxLength` code units. */
export function trimAndClampText(value: string, maxLength: number, ellipsis = "…"): string {
  return clampText(value.trim(), maxLength, ellipsis);
}

/**
 * Read-model string schema that clamps overlong display strings instead of throwing `too_big`.
 * Reserve strict `.max()` checks for caller-supplied write/command validation.
 */
export function boundedString(maxLength: number): z.ZodType<string, string> {
  return z.string().transform((value) => clampText(value, maxLength));
}

/** Read-model non-empty string schema that trims, clamps, and falls back instead of rejecting. */
export function boundedNonEmptyString(maxLength: number, fallback: string): z.ZodType<string, string> {
  return z.string().transform((value) => {
    const trimmed = value.trim();
    return trimmed ? clampText(trimmed, maxLength) : fallback;
  });
}

/** Read-model nullable string schema that trims and clamps, mapping blank strings to `null`. */
export function boundedTrimmedNullableString(maxLength: number): z.ZodType<string | null, string | null> {
  return z
    .string()
    .nullable()
    .transform((value) => {
      if (value === null) return null;
      const trimmed = value.trim();
      return trimmed ? clampText(trimmed, maxLength) : null;
    });
}

/** Read-model bounded array of bounded strings (clamps both item count and per-item length). */
export function boundedStringArray(maxItems: number, maxItemLength: number): z.ZodType<string[], string[]> {
  return z
    .array(z.string().transform((value) => clampText(value, maxItemLength)))
    .transform((items) => items.slice(0, maxItems));
}
