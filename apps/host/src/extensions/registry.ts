import { type AgentAdapter, ExtensionManifest, ExtensionReadiness, type HostExtensionInfo } from "@ramulus/core";
import type { ComputerExtension, HostExtension } from "@ramulus/extensions";

const PROBE_TTL_MS = 10_000;
const unavailable: ExtensionReadiness = { status: "unavailable", version: null, message: null };

export class HostExtensions {
  private readonly plugins = new Map<string, { manifest: ExtensionManifest; plugin: HostExtension }>();
  private readonly lifetime = new AbortController();
  private probe: Promise<HostExtensionInfo[]> | null = null;
  private last: { at: number; entries: HostExtensionInfo[] } | null = null;
  private closing: Promise<void> | null = null;

  constructor(registrations: readonly HostExtension[]) {
    for (const plugin of registrations) {
      const manifest = ExtensionManifest.parse(plugin.manifest);
      if (this.plugins.has(manifest.id)) throw new Error(`Duplicate Host extension: ${manifest.id}`);
      if (
        manifest.kind === "agent" ? !("adapter" in plugin) || plugin.adapter.id !== manifest.id : !("probe" in plugin)
      ) {
        throw new Error(`Host extension does not implement its declared capability: ${manifest.id}`);
      }
      this.plugins.set(manifest.id, { manifest, plugin });
    }
  }

  /** Dynamically registers or replaces a Host extension (used for Custom ACP Agents). */
  register(plugin: HostExtension): void {
    const manifest = ExtensionManifest.parse(plugin.manifest);
    if (
      manifest.kind === "agent" ? !("adapter" in plugin) || plugin.adapter.id !== manifest.id : !("probe" in plugin)
    ) {
      throw new Error(`Host extension does not implement its declared capability: ${manifest.id}`);
    }
    this.plugins.set(manifest.id, { manifest, plugin });
    this.last = null;
  }

  /** Dynamically unregisters a Host extension by ID. */
  unregister(id: string): boolean {
    const removed = this.plugins.delete(id);
    if (removed) this.last = null;
    return removed;
  }

  adapters(): AgentAdapter[] {
    return [...this.plugins.values()].flatMap(({ plugin }) => ("adapter" in plugin ? [plugin.adapter] : []));
  }

  computer(id = "computer"): ComputerExtension | undefined {
    const entry = this.plugins.get(id);
    return entry?.manifest.kind === "computer" && "probe" in entry.plugin ? entry.plugin : undefined;
  }

  invalidateProbeCache(): void {
    this.last = null;
  }

  async list(): Promise<HostExtensionInfo[]> {
    if (this.lifetime.signal.aborted) return [];
    if (this.last && Date.now() - this.last.at < PROBE_TTL_MS) return this.last.entries;
    this.probe ??= Promise.all(
      [...this.plugins.values()].map(async ({ manifest, plugin }) => ({
        manifest,
        readiness: "probe" in plugin ? await this.probeComputer(plugin) : null,
      })),
    )
      .then((entries) => {
        this.last = { at: Date.now(), entries };
        return entries;
      })
      .finally(() => {
        this.probe = null;
      });
    return this.probe;
  }

  private async probeComputer(plugin: Extract<HostExtension, { probe: unknown }>): Promise<ExtensionReadiness> {
    try {
      return ExtensionReadiness.parse(await plugin.probe(this.lifetime.signal));
    } catch {
      return unavailable;
    }
  }

  close(): Promise<void> {
    this.lifetime.abort();
    this.closing ??= Promise.allSettled([
      this.probe,
      ...[...this.plugins.values()].map(({ plugin }) => Promise.resolve().then(() => plugin.close?.())),
    ]).then(() => undefined);
    return this.closing;
  }
}
