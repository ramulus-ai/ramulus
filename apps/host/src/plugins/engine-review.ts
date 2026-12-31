import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { isAnonymousMagpieKey } from "@ramulus/agents";
import type { PiReview } from "@ramulus/agents/pi-review";
import {
  getProviderCatalogEntry,
  type HostCredential,
  type PluginModelAccount,
  PluginModelRoute,
  PluginReviewer,
  pluginReviewMaxBytes,
  pluginReviewRole,
  resolveProviderBaseUrl,
  resolveProviderProtocol,
} from "@ramulus/core";
import {
  type EngineProviderConfig,
  probeProviderModels,
  requestOpenAiCompletion,
  streamAnthropic,
  streamGemini,
} from "@ramulus/engine/providers";
import { digestOf } from "../application/plugins/build.ts";
import { reject } from "../application/plugins/context.ts";
import type { ModelConnector, ProviderLookup } from "../application/plugins/model-review.ts";
import type { SecretVault } from "../security/vault.ts";
import { CachedFetcher } from "../util/cached-fetcher.ts";
import { publicAddress, publicHost, type ResolveHost } from "./public-address.ts";
import { readReviewResponse } from "./review-response.ts";
import { safePluginText } from "./source-policy.ts";

type Vault = Pick<SecretVault, "get" | "list" | "readSecrets"> & Partial<Pick<SecretVault, "pluginProviderBinding">>;
type ProviderTarget = {
  account: PluginModelAccount;
  kind: EngineProviderConfig["kind"];
  baseUrl: string;
  provider: string;
  models?: string[];
};
export type EngineReviewOptions = {
  openAiMaxTokensField?: "max_tokens" | "max_completion_tokens";
  /** Override DNS in tests. Production resolves every provider host before sending. */
  resolveHost?: ResolveHost;
  /** Inject a complete transport for deterministic tests or a Host-owned proxy. */
  fetch?: typeof globalThis.fetch;
};

function portAllowed(url: URL) {
  if (!url.port) return true;
  const port = Number(url.port);
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

/** WHATWG URL keeps IPv6 literals bracketed in `hostname`, while Node's
 * `net.isIP` and request options expect the address without brackets. Keep
 * this normalization at the network boundary so validation and connection
 * pinning inspect the same host value on every supported Node release. */
function hostnameOf(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, "");
}

function validBaseUrl(value: string, allowLoopbackHttp: boolean) {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash || !portAllowed(url)) return null;
    if (url.protocol === "https:") return url;
    if (allowLoopbackHttp && url.port && url.protocol === "http:" && url.hostname === "127.0.0.1") return url;
  } catch {
    // Invalid user-controlled URL.
  }
  return null;
}

function apiRoot(base: string) {
  const trimmed = base.replace(/\/+$/, "");
  return /\/v\d+(?:alpha|beta)?$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

function recipient(protocol: EngineProviderConfig["kind"], base: string) {
  if (protocol === "openai-compatible") return `${apiRoot(base)}/chat/completions`;
  if (protocol === "anthropic") {
    const trimmed = base.replace(/\/+$/, "");
    return /\/v\d+$/i.test(trimmed) ? `${trimmed}/messages` : `${trimmed}/v1/messages`;
  }
  return `${base.replace(/\/+$/, "")}/v1beta`;
}

function target(vault: Vault, credential: HostCredential, lookup?: ProviderLookup): ProviderTarget | null {
  // An explicitly invalid credential is not a selectable model destination.
  // Include this health state in the revision so an approval issued before
  // invalidation fails during the send-time recheck.
  if ((credential.kind !== "api_key" && credential.kind !== "custom_gateway") || credential.verifyStatus === "invalid")
    return null;
  if (
    !safePluginText(credential.label) ||
    /[\p{Cc}\p{Cf}\p{Cs}]/u.test(credential.label) ||
    credential.headerNames.length ||
    credential.gatewayAuth === "agent_key"
  )
    return null;
  const protocol = resolveProviderProtocol(credential.provider, credential.kind);
  const kind =
    protocol === "openai"
      ? "openai-compatible"
      : protocol === "anthropic"
        ? "anthropic"
        : protocol === "gemini"
          ? "gemini"
          : null;
  if (!kind) return null;
  const base = resolveProviderBaseUrl(credential.provider, credential.baseUrl);
  if (!base) return null;
  // A plugin can suggest an endpoint but cannot retarget a user's saved key.
  // A fresh installation, a different protocol or an address change needs a new account.
  const binding = vault.pluginProviderBinding?.(credential.id);
  const installed = binding?.installationId ? lookup?.(binding.installationId) : undefined;
  const preset = installed?.provider;
  if (
    binding &&
    (!preset ||
      !installed ||
      installed.status !== "active" ||
      installed.unavailable ||
      installed.installationId !== binding.installationId ||
      !installed.installedGeneration ||
      String(installed.installedGeneration) !== binding.installedGeneration ||
      credential.kind !== "custom_gateway" ||
      credential.provider !== `${preset.protocol}-compatible` ||
      preset.protocol !== binding.protocol ||
      preset.baseUrl !== binding.baseUrl ||
      credential.baseUrl !== preset.baseUrl)
  )
    return null;
  const url = validBaseUrl(base, credential.provider === "magpie" || credential.kind === "custom_gateway");
  if (!url) return null;
  const hostname = hostnameOf(url);
  if (url.protocol === "https:" && !publicHost(hostname)) return null;
  // Engine appends the version to native API roots, but OpenAI-compatible
  // gateways also accept versioned prefixes such as /v2.
  const root = url.toString().replace(/\/+$/, "");
  const baseUrl =
    kind === "openai-compatible" ? apiRoot(root) : root.replace(kind === "anthropic" ? /\/v1$/ : /\/v1beta$/, "");
  const endpoint = recipient(kind, baseUrl);
  return {
    ...(preset?.models ? { models: preset.models } : {}),
    provider: credential.provider,
    kind,
    baseUrl,
    account: {
      id: credential.id,
      label: credential.label,
      recipient: endpoint,
      revision: digestOf(
        JSON.stringify([
          credential.id,
          credential.configRevision ?? credential.createdAt,
          credential.kind,
          credential.organizationId,
          credential.label,
          credential.provider,
          url.toString(),
          kind,
          endpoint,
          credential.verifyStatus,
          ...(installed ? [installed.installationId, installed.generation, installed.digest] : []),
        ]),
      ),
    },
  };
}

function secret(vault: Vault, expected: PluginModelAccount, current: ProviderTarget) {
  const record = vault.readSecrets(expected.id);
  if (!record || Object.keys(record.headers ?? {}).length || record.secrets.factoryApiKey) reject("permission_denied");
  const value = record.secrets.apiKey ?? record.secrets.token ?? record.secrets.bearerToken ?? "";
  const localKeyless =
    current.baseUrl.startsWith("http://127.0.0.1:") &&
    Boolean(getProviderCatalogEntry(current.provider)?.keylessAllowed);
  // Legacy local profiles store public placeholders such as "local-no-key".
  // They must never become credentials after a gateway URL or provider change.
  if (isAnonymousMagpieKey(value)) {
    if (!localKeyless) reject("permission_denied");
    return "";
  }
  if (!/^[\x21-\x7e]{8,4096}$/.test(value)) reject("permission_denied");
  return value;
}

function config(
  vault: Vault,
  expected: PluginModelAccount,
  options: EngineReviewOptions,
  lookup?: ProviderLookup,
): { target: ProviderTarget; provider: EngineProviderConfig } {
  const credential = vault.get(expected.id);
  const current = credential && target(vault, credential, lookup);
  if (!current || current.account.revision !== expected.revision || current.account.recipient !== expected.recipient)
    reject("scope_changed");
  const apiKey = secret(vault, expected, current);
  return {
    target: current,
    provider: {
      id: expected.id,
      provider: current.provider,
      kind: current.kind,
      label: expected.label,
      source: "host_vault",
      apiKey,
      baseUrl: current.baseUrl,
      maxTokens: 1024,
      ...(current.kind === "openai-compatible" ? { openAiBaseUrlIsApiRoot: true } : {}),
      ...(current.provider === "magpie" || current.provider === "openai"
        ? { openAiMaxTokensField: "max_completion_tokens" as const }
        : {}),
      ...(options.openAiMaxTokensField ? { openAiMaxTokensField: options.openAiMaxTokensField } : {}),
      defaultModels: [],
    },
  };
}

// Dial the approved numeric address with a fresh socket. Preserve the
// original authority for HTTP and TLS verification. Never follow redirects.
function pinnedFetch(url: URL, init: RequestInit, address: string): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("host", url.host);
  const requestOptions = {
    hostname: address,
    ...(url.port ? { port: Number(url.port) } : {}),
    path: url.pathname + url.search,
    method: init.method ?? "GET",
    headers: Object.fromEntries(headers),
    agent: false as const,
    ...(init.signal ? { signal: init.signal } : {}),
    ...(url.protocol === "https:" && !isIP(hostnameOf(url)) ? { servername: hostnameOf(url) } : {}),
  };
  return new Promise<Response>((resolve, rejectPromise) => {
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const client = request(requestOptions, (res) => {
      const status = res.statusCode ?? 0;
      if (status < 200 || (status >= 300 && status < 400)) {
        res.destroy();
        rejectPromise(new TypeError("Invalid provider status"));
        return;
      }
      try {
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
        }
        if (status === 204 || status === 205) {
          res.destroy();
          resolve(new Response(null, { status, headers }));
          return;
        }
        resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, headers }));
      } catch (error) {
        res.destroy();
        rejectPromise(error);
      }
    });
    client.once("error", rejectPromise);
    client.end(init.body ?? undefined);
  });
}

function transport(base: URL, address: string, injected?: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (
      url.origin !== base.origin ||
      url.username ||
      url.password ||
      url.hash ||
      (init.body != null && typeof init.body !== "string")
    )
      reject("permission_denied");
    init.signal?.throwIfAborted();
    const response = await (injected
      ? injected(input, { ...init, redirect: "error" })
      : pinnedFetch(url, init, address));
    if (!response.body) return response;
    let remaining = 524288;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          remaining -= chunk.byteLength;
          if (remaining < 0) throw Error("Provider response too large");
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(body, { status: response.status, headers: response.headers });
  };
}

/** Model review adapter backed by the same Provider SPI as the built-in engine. */
export function createEngineReviews(vault: Vault, pi?: PiReview, options: EngineReviewOptions = {}): ModelConnector {
  const discovery = new CachedFetcher<string, string[]>({ ttlMs: 0 });
  const verification = new CachedFetcher<string, string[]>({ ttlMs: 0 });
  return scopedEngineReviews(vault, pi, options, discovery, verification);
}

function scopedEngineReviews(
  vault: Vault,
  pi: PiReview | undefined,
  options: EngineReviewOptions,
  discovery: CachedFetcher<string, string[]>,
  verification: CachedFetcher<string, string[]>,
  lookup?: ProviderLookup,
): ModelConnector {
  const accounts = () =>
    vault
      .list()
      .flatMap((credential) => {
        const entry = target(vault, credential, lookup);
        return entry ? [entry.account] : [];
      })
      .slice(0, 64);
  const resolve = (expected: PluginModelAccount) => config(vault, expected, options, lookup);
  return {
    ...(pi
      ? {
          delegate: {
            reviewer: PluginReviewer.parse({
              runtime: "pi",
              version: pi.version,
              revision: pi.revision,
              role: pluginReviewRole,
            }),
            run: pi.run,
          },
        }
      : {}),
    forProviders: (live) => scopedEngineReviews(vault, pi, options, discovery, verification, live),
    accounts,
    checkAccount(account) {
      resolve(account);
    },
    safe(text, account) {
      const value = account ? resolve(account).provider.apiKey : "";
      return (!value || !text.includes(value)) && safePluginText(text);
    },
    async routes(account, signal, check, purpose) {
      signal.throwIfAborted();
      check();
      const { target, provider } = resolve(account);
      const url = new URL(target.baseUrl);
      const read = async (cancel: AbortSignal) => {
        const address =
          url.protocol === "http:" ? "127.0.0.1" : await publicAddress(hostnameOf(url), cancel, options.resolveHost);
        cancel.throwIfAborted();
        const beforeSecret = resolve(account).provider.apiKey;
        if (beforeSecret !== provider.apiKey) reject("scope_changed");
        const result = await probeProviderModels(provider, cancel, transport(url, address, options.fetch));
        if (result.authFailed) reject("permission_denied");
        const afterSecret = resolve(account).provider.apiKey;
        if (beforeSecret !== afterSecret) reject("scope_changed");
        const prefix = `${account.id}/`;
        return result.models
          .map((model) => (model.id.startsWith(prefix) ? model.id.slice(prefix.length) : model.id))
          .filter(
            (id) =>
              PluginModelRoute.safeParse(id).success &&
              safePluginText(id) &&
              !id.includes(account.id) &&
              (!afterSecret || !id.includes(afterSecret)),
          );
      };
      const list = await (purpose === "discover"
        ? discovery.get(account.revision, read, signal)
        : verification.get(account.revision, read, signal));
      signal.throwIfAborted();
      check();
      resolve(account);
      return target.models ? target.models.filter((id) => list.includes(id)) : list.slice();
    },
    async send(input, signal, beforeSend, onBytes) {
      signal.throwIfAborted();
      const { target, provider } = resolve(input.account);
      const url = new URL(target.baseUrl);
      const address =
        url.protocol === "http:" ? "127.0.0.1" : await publicAddress(hostnameOf(url), signal, options.resolveHost);
      signal.throwIfAborted();
      const model = input.model;
      if (
        !PluginModelRoute.safeParse(model).success ||
        !safePluginText(model) ||
        (target.models && !target.models.includes(model))
      )
        reject("scope_changed");
      const fetchSafe = transport(url, address, options.fetch);
      let dispatched = false;
      const fetchImpl: typeof globalThis.fetch = async (request, init) => {
        const to = new URL(request instanceof Request ? request.url : request);
        const expected =
          target.kind === "gemini"
            ? `${input.account.recipient}/models/${encodeURIComponent(model)}:streamGenerateContent`
            : input.account.recipient;
        signal.throwIfAborted();
        if (
          dispatched ||
          init?.method !== "POST" ||
          to.origin + to.pathname !== expected ||
          resolve(input.account).provider.apiKey !== provider.apiKey
        )
          reject("scope_changed");
        beforeSend();
        dispatched = true;
        return fetchSafe(request, init);
      };
      const reportProgress = (bytes: number) => {
        signal.throwIfAborted();
        // Recheck the in-memory secret even between buffered events. Full
        // account resolution also queries storage, so keep it at the boundaries.
        if (secret(vault, input.account, target) !== provider.apiKey) reject("scope_changed");
        onBytes(bytes);
      };
      let textBytes = 0;
      const turn: Parameters<typeof requestOpenAiCompletion>[0] = {
        provider,
        model,
        effort: null,
        systemPrompt: input.reviewer?.role ?? "",
        messages: [{ role: "user", text: input.content, timestamp: Date.now() }],
        tools: [],
        signal,
        onTextDelta: (delta) => {
          textBytes += Buffer.byteLength(delta);
          if (textBytes > pluginReviewMaxBytes) throw Error("Provider response too large");
          reportProgress(textBytes);
        },
        onReasoningDelta: () => {},
        fetch: fetchImpl,
        idleTimeoutMs: 30_000,
        maxRetries: 0,
        singleRequest: true,
        requireCompleteText: true,
      };
      const complete = async () => {
        if (target.kind === "openai-compatible") {
          const { response, body } = await requestOpenAiCompletion(turn);
          const media = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
          return readReviewResponse(body, media, signal, reportProgress);
        }
        const result = await (target.kind === "anthropic" ? streamAnthropic(turn) : streamGemini(turn));
        if (result.stopReason !== "end_turn" || result.toolCalls.length || result.usage.outputTokens > 1024)
          throw Error("Invalid model reply");
        return {
          answer: result.text,
          ...(result.usage.outputTokens > 0
            ? {
                usage: {
                  ...(result.usage.inputTokens > 0 ? { inputTokens: result.usage.inputTokens } : {}),
                  outputTokens: result.usage.outputTokens,
                },
              }
            : {}),
        };
      };
      const reply = await complete();
      signal.throwIfAborted();
      if (resolve(input.account).provider.apiKey !== provider.apiKey) reject("scope_changed");
      if (
        !reply.answer.trim() ||
        (provider.apiKey && reply.answer.includes(provider.apiKey)) ||
        !safePluginText(reply.answer)
      )
        throw Error("unsafe_response");
      return reply;
    },
  };
}
