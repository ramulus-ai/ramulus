import { z } from "zod";
import { containsSensitivePluginText } from "./source-files.ts";
import { PluginDigest, PluginLocalId, PluginRef } from "./values.ts";

const utf8 = new TextEncoder();

/** The package's entire guide is shared with anyone allowed to use one of its
 * tools. It is plain reference data, never a native Skill or a system prompt. */
export const PluginGuideText = z
  .string()
  .min(1)
  .max(8192)
  .refine(
    (text) =>
      !!text.trim() &&
      utf8.encode(text).length <= 8192 &&
      !containsSensitivePluginText(text) &&
      !/(?![\n\r\t])[\p{Cc}\p{Cf}\p{Cs}]|\r(?!\n)/u.test(text),
  );

export const PluginGuide = z.strictObject({
  workspaceId: PluginRef,
  installationId: PluginRef,
  actionId: PluginLocalId,
  generation: z.int().positive(),
  digest: PluginDigest,
  trust: z.literal("untrusted"),
  markdown: PluginGuideText.nullable(),
});
export type PluginGuide = z.infer<typeof PluginGuide>;
