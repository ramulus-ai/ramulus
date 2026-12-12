// Bounded loopback-only local AI service discovery (Magpie, Ollama, LM Studio, and any
// loopback gateways configured in local Agent CLI configs).
// Never reaches outside 127.0.0.1 / localhost; every probe has a strict 600ms budget.
import { discoverNativeLoopbackGateways } from "@ramulus/agents";
import type { DiscoveredLocalService } from "@ramulus/core";

const PROBE_TIMEOUT_MS = 600;
const LOCAL_SERVICES_CACHE_TTL_MS = 15_000;

let cachedLocalServices: { value: DiscoveredLocalService[]; expiresAt: number } | null = null;
let inFlightDiscovery: Promise<DiscoveredLocalService[]> | null = null;

async function probeOpenAiLoopback(
  id: string,
  kind: DiscoveredLocalService["kind"],
  name: string,
  baseUrl: string,
  detail: string,
): Promise<DiscoveredLocalService | null> {
  try {
    const res = await fetch(`${baseUrl}/models`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      await res.body?.cancel();
      // Local gateways (e.g. Magpie, LiteLLM, NewAPI) may require a gateway key on /v1/models (401/403)
      // — that still confirms the service is running locally!
      if ((kind === "magpie" || kind === "openai-compatible") && (res.status === 401 || res.status === 403)) {
        return {
          id,
          kind,
          name,
          baseUrl,
          models: [],
          healthy: true,
          requiresAuth: true,
          detail: `${detail} (gateway key or local auth bypass required)`,
        };
      }
      return null;
    }
    const json = (await res.json()) as { data?: Array<{ id?: string }> };
    const models = (json.data ?? [])
      .map((item) => (typeof item.id === "string" ? item.id.trim() : ""))
      .filter(Boolean)
      .slice(0, 30);
    return {
      id,
      kind,
      name,
      baseUrl,
      models,
      healthy: true,
      requiresAuth: false,
      detail: models.length > 0 ? `${detail} · ${models.length} models available` : detail,
    };
  } catch {
    return null;
  }
}

async function probeOllama(): Promise<DiscoveredLocalService | null> {
  try {
    const res = await fetch("http://127.0.0.1:11434/api/tags", {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const json = (await res.json()) as { models?: Array<{ name?: string }> };
    const models = (json.models ?? [])
      .map((item) => (typeof item.name === "string" ? item.name.trim() : ""))
      .filter(Boolean)
      .slice(0, 30);
    return {
      id: "local-ollama",
      kind: "ollama",
      name: "Ollama Local Models",
      baseUrl: "http://127.0.0.1:11434/v1",
      models,
      healthy: true,
      requiresAuth: false,
      detail: models.length > 0 ? `Running locally · ${models.length} models` : "Running locally",
    };
  } catch {
    return null;
  }
}

export async function discoverLocalServices(
  env: NodeJS.ProcessEnv = process.env,
  options: { forceRefresh?: boolean } = {},
): Promise<DiscoveredLocalService[]> {
  if (env.RAMULUS_DISABLE_LOCAL_DISCOVERY === "1") return [];
  if (env.VITEST === "true" && env.RAMULUS_ENABLE_LOCAL_DISCOVERY !== "1") return [];

  if (!options.forceRefresh && cachedLocalServices && Date.now() < cachedLocalServices.expiresAt) {
    return [...cachedLocalServices.value];
  }
  if (!options.forceRefresh && inFlightDiscovery) {
    return inFlightDiscovery.then((services) => [...services]);
  }

  const run = (async (): Promise<DiscoveredLocalService[]> => {
    const knownOrigins = new Set([
      "http://127.0.0.1:3425",
      "http://localhost:3425",
      "http://127.0.0.1:11434",
      "http://localhost:11434",
      "http://127.0.0.1:1234",
      "http://localhost:1234",
    ]);
    const nativeLoopbacks = await discoverNativeLoopbackGateways(env).catch(() => []);
    const extraProbes: Array<Promise<DiscoveredLocalService | null>> = [];
    for (const gw of nativeLoopbacks) {
      let origin = "";
      try {
        origin = new URL(gw.baseUrl).origin.toLowerCase();
      } catch {
        continue;
      }
      if (!origin || knownOrigins.has(origin)) continue;
      knownOrigins.add(origin);
      const safeId = `local-gw-${origin.replace(/[^a-z0-9]+/gi, "-")}`;
      const via = gw.sourceExecutors.slice(0, 3).join(", ");
      extraProbes.push(
        probeOpenAiLoopback(
          safeId,
          "openai-compatible",
          gw.name,
          gw.baseUrl,
          via ? `Configured in ${via}` : "Detected from local CLI config",
        ),
      );
    }

    const results = await Promise.all([
      probeOpenAiLoopback(
        "local-magpie",
        "magpie",
        "Magpie Local Gateway",
        "http://127.0.0.1:3425/v1",
        "Local unified model routing gateway",
      ),
      probeOllama(),
      probeOpenAiLoopback(
        "local-lmstudio",
        "lmstudio",
        "LM Studio",
        "http://127.0.0.1:1234/v1",
        "Local OpenAI-compatible server",
      ),
      ...extraProbes,
    ]);
    const found = results.filter((s): s is DiscoveredLocalService => s !== null);
    cachedLocalServices = { value: found, expiresAt: Date.now() + LOCAL_SERVICES_CACHE_TTL_MS };
    return found;
  })();

  inFlightDiscovery = run;
  void run.finally(() => {
    if (inFlightDiscovery === run) inFlightDiscovery = null;
  });
  return run.then((services) => [...services]);
}
