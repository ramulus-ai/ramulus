import { z } from "zod";
import { restrictedPluginBuild } from "./channel.ts";

// Plugins supply seeds to the same contrast-aware palette as personal themes.
// Raw CSS, token names, URLs and asset references never enter that pipeline.
const color = z.string().regex(/^#[0-9a-f]{6}$/i);
const variant = z.strictObject({ base: color, accent: color, contrast: z.number().min(0).max(100).optional() });
export const PluginTheme = z.strictObject({ light: variant, dark: variant });
export type PluginTheme = z.infer<typeof PluginTheme>;

// This describes a destination for an explicit account setup. Credentials,
// headers and the actual network request stay with the Host.
const providerAddress = z
  .string()
  .max(512)
  .regex(/^https:\/\/[a-zA-Z0-9.-]+(?::\d{1,5})?(?:\/[a-zA-Z0-9._~-]+)*\/?$/)
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const { hostname, port } = new URL(value);
    return (
      hostname.includes(".") &&
      hostname.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
      !/(?:\.\d+|\.localhost|\.local|\.internal|\.lan|\.home\.arpa)$/i.test(hostname) &&
      port !== "0" &&
      !/\/\.{1,2}(?:\/|$)/.test(value)
    );
  });
export const PluginProvider = z.strictObject({
  protocol: z.enum(["openai", "anthropic", "gemini"]),
  baseUrl: providerAddress,
  models: z
    .array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/))
    .min(1)
    .max(32)
    .refine((values) => new Set(values).size === values.length)
    .optional(),
});
export type PluginProvider = z.infer<typeof PluginProvider>;

/** Literal, digest-bound contributions. None of these grants execution access. */
export const PluginExtensions = z.strictObject({
  tab: (restrictedPluginBuild ? z.never() : z.literal(true)).optional(),
  theme: (restrictedPluginBuild ? z.never() : PluginTheme).optional(),
  provider: (restrictedPluginBuild ? z.never() : PluginProvider).optional(),
});
export type PluginExtensions = z.infer<typeof PluginExtensions>;
