import { request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import { isAnonymousMagpieKey, verifyLocalMagpieModels } from "@ramulus/agents";
import type { PiReview } from "@ramulus/agents/pi-review";
import { type HostCredential, type PluginModelAccount, PluginReviewer, pluginReviewRole } from "@ramulus/core";
import { digestOf } from "../application/plugins/build.ts";
import { reject } from "../application/plugins/context.ts";
import type { ModelConnector } from "../application/plugins/model-review.ts";
import type { SecretVault } from "../security/vault.ts";
import { readReviewResponse } from "./review-response.ts";
import { safePluginText } from "./source-policy.ts";

type Vault = Pick<SecretVault, "get" | "list" | "readSecrets">;
function target(c: HostCredential): PluginModelAccount | null {
  if (
    c.provider !== "magpie" ||
    c.kind !== "custom_gateway" ||
    !c.baseUrl ||
    c.headerNames.length ||
    !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}(?:\/v1)?\/?$/.test(c.baseUrl) ||
    !safePluginText(c.label) ||
    /[\p{Cc}\p{Cf}\p{Cs}]/u.test(c.label) ||
    c.gatewayAuth === "agent_key"
  )
    return null;
  try {
    const url = new URL(c.baseUrl);
    if (!url.port) return null;
    const recipient = `${url.origin}/v1/chat/completions`;
    return {
      id: c.id,
      label: c.label,
      recipient,
      revision: digestOf(JSON.stringify([c.id, c.configRevision ?? c.createdAt, c.label, recipient])),
    };
  } catch {
    return null;
  }
}

// This adapter only accepts an existing operator-owned loopback account.
// One message, one response, no prompt history, tools, redirects or retry.
export function createMagpieReviews(vault: Vault, pi?: PiReview): ModelConnector {
  function resolve(expected: PluginModelAccount) {
    const credential = vault.get(expected.id);
    const account = credential && target(credential);
    if (!account || account.revision !== expected.revision || account.recipient !== expected.recipient)
      reject("scope_changed");
    const record = vault.readSecrets(account.id);
    if (!record || Object.keys(record.headers ?? {}).length || record.secrets.factoryApiKey)
      reject("permission_denied");
    const secret = record.secrets.apiKey ?? record.secrets.token ?? record.secrets.bearerToken;
    if (!isAnonymousMagpieKey(secret) && (!secret || !/^[\x21-\x7e]{8,4096}$/.test(secret)))
      reject("permission_denied");
    return isAnonymousMagpieKey(secret) ? "" : (secret ?? "");
  }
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
    accounts: () =>
      vault
        .list()
        .flatMap((credential) => {
          const entry = target(credential);
          return entry ? [entry] : [];
        })
        .slice(0, 64),
    safe: safePluginText,
    async routes(account, signal, check) {
      signal.throwIfAborted();
      check();
      const secret = resolve(account);
      const list = await verifyLocalMagpieModels(new URL(account.recipient).origin, secret, signal);
      signal.throwIfAborted();
      check();
      resolve(account);
      return list.filter(safePluginText);
    },
    async send(input, signal, beforeSend, onBytes) {
      signal.throwIfAborted();
      const url = new URL(input.account.recipient);
      const payload = JSON.stringify({
        model: input.model,
        messages: [
          ...(input.reviewer ? [{ role: "system", content: input.reviewer.role }] : []),
          { role: "user", content: input.content },
        ],
        max_completion_tokens: input.outputTokens,
        stream: true,
        stream_options: { include_usage: true },
      });
      resolve(input.account);
      return new Promise<Awaited<ReturnType<typeof readReviewResponse>>>((resolveText, fail) => {
        const unavailable = () => fail(Error("unavailable"));
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port: Number(url.port),
            method: "POST",
            path: "/v1/chat/completions",
            agent: false,
            signal,
            headers: {
              "Content-Type": "application/json",
              Accept: "text/event-stream, application/json",
              "Content-Length": Buffer.byteLength(payload),
            },
          },
          (res) => {
            const media = res.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
            if (res.statusCode !== 200 || !media || !["text/event-stream", "application/json"].includes(media)) {
              res.destroy();
              return unavailable();
            }
            void readReviewResponse(Readable.toWeb(res) as ReadableStream<Uint8Array>, media, signal, onBytes)
              .then((result) => {
                signal.throwIfAborted();
                const secret = resolve(input.account);
                if ((secret && result.answer.includes(secret)) || !safePluginText(result.answer)) return unavailable();
                resolveText(result);
              })
              .catch(() => {
                res.destroy();
                unavailable();
              });
          },
        );
        req.once("error", unavailable);
        req.once("socket", (socket) => {
          socket.once("connect", () => {
            try {
              signal.throwIfAborted();
              if (socket.remoteAddress !== "127.0.0.1" || socket.remotePort !== Number(url.port)) throw Error();
              const secret = resolve(input.account);
              if (secret) req.setHeader("Authorization", `Bearer ${secret}`);
              beforeSend();
              req.end(payload);
            } catch {
              req.destroy();
              unavailable();
            }
          });
        });
      });
    },
  };
}
