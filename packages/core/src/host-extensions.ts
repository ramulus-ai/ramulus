import { z } from "zod";

export const ExtensionManifest = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  kind: z.enum(["agent", "computer"]),
  name: z.string().min(1),
  version: z.string().min(1),
  contractVersion: z.literal(1),
});
export type ExtensionManifest = z.infer<typeof ExtensionManifest>;

export const ExtensionReadiness = z.object({
  status: z.enum(["ready", "not-installed", "permissions-required", "unavailable", "unsupported"]),
  version: z.string().nullable(),
  message: z.string().nullable(),
});
export type ExtensionReadiness = z.infer<typeof ExtensionReadiness>;

export const HostExtensionInfo = z.object({
  manifest: ExtensionManifest,
  /** Agent readiness is reported by the Executor inventory. */
  readiness: ExtensionReadiness.nullable(),
});
export type HostExtensionInfo = z.infer<typeof HostExtensionInfo>;

export const HostExtensionsRoute = "/api/host-extensions";
