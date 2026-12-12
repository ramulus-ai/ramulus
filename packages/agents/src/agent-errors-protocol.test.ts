import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { createAcpAdapter, geminiConfig } from "./acp.ts";
import { createClaudeAdapter } from "./claude.ts";
import { createCodexAdapter } from "./codex.ts";
import { binaryOverrideVar } from "./internal/process.ts";
import { createPiAdapter } from "./pi.ts";
import { EventLog, startOptions } from "./testing/harness.ts";

const sessions: AgentSession[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeScript(prefix: string, name: string, body: string): { dir: string; bin: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  const bin = join(dir, name);
  writeFileSync(bin, `#!/usr/bin/env node\n${body}`);
  chmodSync(bin, 0o755);
  return { dir, bin };
}

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra };
  delete env.RAMULUS_HOST_SOCKET;
  return env;
}

const text = (t: string) => ({ text: t, mentions: [] });

describe("multi-agent protocol error & notice handling", () => {
  it("Codex: maps CodexErrorInfo variants, additionalDetails, retry notices, warnings, and ModelProviderError", async () => {
    const { dir, bin } = makeScript(
      "ramulus-codex-err-",
      "fake-codex.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let turnNo = 0;
rl.on("line", (line) => {
  const f = JSON.parse(line);
  if (f.method === "initialize") {
    send({ id: f.id, result: { userAgent: "codex-test" } });
  } else if (f.method === "skills/list") {
    send({ id: f.id, result: { data: [] } });
  } else if (f.method === "thread/start") {
    if (process.env.FAKE_CODEX_PROVIDER_ERR === "1") {
      send({
        id: f.id,
        error: {
          code: -32603,
          message: "Model provider failed",
          data: {
            type: "modelProvider",
            message: "HTTP 402: insufficient credits",
            httpStatusCode: 402,
          },
        },
      });
      return;
    }
    send({ id: f.id, result: { thread: { id: "thr-err-1" } } });
  } else if (f.method === "turn/start") {
    const prompt = f.params?.input?.[0]?.text ?? "";
    const turnId = "t-" + (++turnNo);
    send({ id: f.id, result: { turn: { id: turnId } } });
    send({ method: "turn/started", params: { threadId: "thr-err-1", turn: { id: turnId } } });
    if (prompt === "retry-then-ctx") {
      send({
        method: "error",
        params: {
          threadId: "thr-err-1",
          turnId,
          willRetry: true,
          error: { message: "Upstream 503, retrying (attempt 1/3)...", codexErrorInfo: "serverOverloaded" },
        },
      });
      send({ method: "warning", params: { message: "Slow upstream response detected" } });
      send({
        method: "turn/completed",
        params: {
          threadId: "thr-err-1",
          turn: {
            id: turnId,
            status: "failed",
            error: {
              message: "Context window limit reached",
              codexErrorInfo: "contextWindowExceeded",
              additionalDetails: "tokens=205120 max=200000",
            },
          },
        },
      });
    } else if (prompt === "spend-limit") {
      send({
        method: "turn/completed",
        params: {
          threadId: "thr-err-1",
          turn: {
            id: turnId,
            status: "failed",
            error: {
              message: "API key spend limit reached",
              codexErrorInfo: "apiKeySpendLimitExceeded",
            },
          },
        },
      });
    } else if (prompt === "http-429") {
      send({
        method: "turn/completed",
        params: {
          threadId: "thr-err-1",
          turn: {
            id: turnId,
            status: "failed",
            error: {
              message: "Rate limit exceeded; retry-after: 25s",
              codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } },
            },
          },
        },
      });
    }
  }
});
`,
    );

    const providerErrAdapter = createCodexAdapter({
      env: cleanEnv({ [binaryOverrideVar("codex")]: bin, FAKE_CODEX_PROVIDER_ERR: "1" }),
    });
    await expect(providerErrAdapter.start(startOptions(dir, { permissionMode: "ask" }))).rejects.toMatchObject({
      code: "billing_required",
      retryable: false,
    });

    const adapter = createCodexAdapter({ env: cleanEnv({ [binaryOverrideVar("codex")]: bin }) });
    const session = await adapter.start(startOptions(dir, { permissionMode: "ask" }));
    sessions.push(session);
    const events = new EventLog(session);

    await session.send(text("retry-then-ctx"));
    const ctxErr = await events.waitFor("error");
    expect(ctxErr).toMatchObject({
      type: "error",
      code: "context_overflow",
      nativeCode: "contextWindowExceeded",
      retryable: false,
      detail: "tokens=205120 max=200000",
    });
    const notices = events.of("status.notice");
    expect(notices.some((n) => n.level === "retry" && n.message.includes("retrying"))).toBe(true);
    expect(notices.some((n) => n.level === "warning" && n.message.includes("Slow upstream"))).toBe(true);

    events.events.length = 0;
    await session.send(text("spend-limit"));
    expect(await events.waitFor("error")).toMatchObject({
      type: "error",
      code: "billing_required",
      nativeCode: "apiKeySpendLimitExceeded",
      retryable: false,
    });

    events.events.length = 0;
    await session.send(text("http-429"));
    expect(await events.waitFor("error")).toMatchObject({
      type: "error",
      code: "rate_limited",
      retryable: true,
      retryAfterSec: 25,
    });
  });

  it("Claude: captures synthetic assistant errors without fake prose, api_retry notices, rate_limit resetsAt, and budget errors", async () => {
    const { dir, bin } = makeScript(
      "ramulus-claude-err-",
      "fake-claude.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (line) => {
  const f = JSON.parse(line);
  if (f.type === "control_request" && f.request?.subtype === "initialize") {
    send({ type: "control_response", response: { subtype: "success", request_id: f.request_id, response: { models: [] } } });
    send({ type: "system", subtype: "init", session_id: "cl-err-1" });
  } else if (f.type === "user") {
    const content = f.message?.content;
    const prompt = Array.isArray(content)
      ? content.map((block) => block?.text ?? "").join("")
      : typeof content === "string"
        ? content
        : "";
    if (prompt === "rate-limit") {
      send({
        type: "system",
        subtype: "api_retry",
        attempt: 2,
        max_retries: 4,
        retry_delay_ms: 4000,
        error_status: 429,
        error: "rate_limit",
      });
      send({
        type: "rate_limit_event",
        rate_limit_info: { status: "rejected", resetsAt: Math.floor(Date.now() / 1000) + 45 },
      });
      send({
        type: "assistant",
        error: "rate_limit",
        isApiErrorMessage: true,
        message: { id: "msg-err-1", content: [{ type: "text", text: "Rate limit exceeded" }] },
      });
      send({
        type: "result",
        subtype: "success",
        is_error: true,
        result: "",
      });
    } else if (prompt === "max-budget") {
      send({
        type: "result",
        subtype: "error_max_budget_usd",
        is_error: true,
        errors: ["Maximum budget of $2.00 reached"],
      });
    } else if (prompt === "refusal") {
      send({
        type: "result",
        subtype: "success",
        is_error: false,
        stop_reason: "refusal",
        result: "I cannot comply with that request.",
      });
    }
  }
});
`,
    );

    const adapter = createClaudeAdapter({ env: cleanEnv({ [binaryOverrideVar("claude")]: bin }) });
    const session = await adapter.start(startOptions(dir, { permissionMode: "ask" }));
    sessions.push(session);
    const events = new EventLog(session);

    await session.send(text("rate-limit"));
    const rlErr = await events.waitFor("error");
    expect(rlErr.code).toBe("rate_limited");
    expect(rlErr.message).toBe("Rate limit exceeded");
    expect(rlErr.message).not.toBe("success");
    expect(rlErr.retryable).toBe(true);
    expect(rlErr.retryAfterSec).toBeGreaterThanOrEqual(40);
    expect(events.of("text.delta")).toHaveLength(0);
    expect(events.of("text.done")).toHaveLength(0);
    expect(events.of("status.notice")).toContainEqual(
      expect.objectContaining({
        level: "retry",
        attempt: 2,
        maxAttempts: 4,
        retryDelayMs: 4000,
      }),
    );

    events.events.length = 0;
    await session.send(text("max-budget"));
    expect(await events.waitFor("error")).toMatchObject({
      type: "error",
      code: "billing_required",
      nativeCode: "error_max_budget_usd",
      retryable: false,
    });

    events.events.length = 0;
    await session.send(text("refusal"));
    expect(await events.waitFor("error")).toMatchObject({
      type: "error",
      code: "content_filtered",
      nativeCode: "refusal",
      retryable: false,
    });
  });

  it("Pi: emits status.notice for auto_retry, extension_error, compaction_end, and structured errors on failure", async () => {
    const { dir, bin } = makeScript(
      "ramulus-pi-err-",
      "fake-pi.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const ok = (id, command, data) => send({ type: "response", id, command, success: true, data });
rl.on("line", (line) => {
  const f = JSON.parse(line);
  if (f.type === "get_state") {
    ok(f.id, f.type, { sessionId: "pi-err-1", model: { provider: "anthropic", id: "claude" } });
  } else if (f.type === "get_commands") {
    ok(f.id, f.type, { commands: [] });
  } else if (f.type === "prompt") {
    ok(f.id, f.type);
    send({ type: "agent_start" });
    send({ type: "turn_start" });
    send({
      type: "auto_retry_start",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 2000,
      errorMessage: "HTTP 529 overloaded_error",
    });
    send({ type: "extension_error", extensionPath: "my-ext", event: "turn_start", error: "Hook failed safely" });
    send({ type: "compaction_end", aborted: false, errorMessage: "Compaction skipped due to empty context" });
    send({
      type: "auto_retry_end",
      success: false,
      attempt: 3,
      finalError: "prompt is too long: 210000 tokens > 200000 maximum",
    });
    send({ type: "agent_end", messages: [], willRetry: false });
    send({ type: "agent_settled", aborted: false });
  } else {
    ok(f.id, f.type);
  }
});
`,
    );

    const adapter = createPiAdapter({ env: cleanEnv({ [binaryOverrideVar("pi")]: bin }) });
    const session = await adapter.start(startOptions(dir, { permissionMode: "auto" }));
    sessions.push(session);
    const events = new EventLog(session);

    await session.send(text("trigger"));
    const err = await events.waitFor("error");
    expect(err).toMatchObject({
      type: "error",
      code: "context_overflow",
      retryable: false,
    });
    const notices = events.of("status.notice");
    expect(notices.some((n) => n.level === "retry" && n.attempt === 1 && n.maxAttempts === 3)).toBe(true);
    expect(notices.some((n) => n.level === "warning" && n.message.includes("Hook failed safely"))).toBe(true);
    expect(notices.some((n) => n.level === "warning" && n.message.includes("Compaction skipped"))).toBe(true);
  });

  it("ACP: unwraps object RequestError.data, handles HTTP error codes, -32800 cancel, stopReason error/refusal, and notice updates", async () => {
    const { dir, bin } = makeScript(
      "ramulus-acp-err-",
      "fake-acp.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let initCapabilities = null;
rl.on("line", (line) => {
  const f = JSON.parse(line);
  if (f.method === "initialize") {
    initCapabilities = f.params?.clientCapabilities ?? null;
    send({
      jsonrpc: "2.0",
      id: f.id,
      result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "fake", version: "1.0.0" } },
    });
  } else if (f.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: f.id,
      result: {
        sessionId: "acp-err-1",
        modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
      },
    });
  } else if (f.method === "session/prompt") {
    const prompt = f.params?.prompt?.[0]?.text ?? "";
    if (prompt === "obj-data-billing") {
      send({
        jsonrpc: "2.0",
        id: f.id,
        error: {
          code: -32603,
          message: "Internal error",
          data: { details: "You exceeded your current quota, please check your plan and billing details." },
        },
      });
    } else if (prompt === "http-429-code") {
      send({
        jsonrpc: "2.0",
        id: f.id,
        error: {
          code: 429,
          message: "Too Many Requests",
          data: { details: "Resource exhausted; try again in 30s" },
        },
      });
    } else if (prompt === "rpc-cancel") {
      send({
        jsonrpc: "2.0",
        id: f.id,
        error: { code: -32800, message: "Request cancelled" },
      });
    } else if (prompt === "stop-error-with-notice") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "acp-err-1",
          update: {
            sessionUpdate: "notice",
            severity: "warning",
            title: "Upstream delay",
            message: "Retrying model request...",
            _meta: { noticesSupported: Boolean(initCapabilities?.session?.notices) },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "acp-err-1",
          update: {
            sessionUpdate: "notice",
            severity: "error",
            message: "Model gpt-missing not found",
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: f.id,
        result: { stopReason: "error" },
      });
    } else if (prompt === "stop-refusal") {
      send({
        jsonrpc: "2.0",
        id: f.id,
        result: { stopReason: "refusal" },
      });
    }
  }
});
`,
    );

    const adapter = createAcpAdapter(geminiConfig, { env: cleanEnv({ [binaryOverrideVar("gemini")]: bin }) });
    const session = await adapter.start(startOptions(dir, { permissionMode: "ask" }));
    sessions.push(session);
    const events = new EventLog(session);

    await session.send(text("obj-data-billing"));
    expect(await events.waitFor("error")).toMatchObject({
      type: "error",
      code: "billing_required",
      retryable: false,
    });

    events.events.length = 0;
    await session.send(text("http-429-code"));
    expect(await events.waitFor("error")).toMatchObject({
      type: "error",
      code: "rate_limited",
      retryable: true,
      retryAfterSec: 30,
    });

    events.events.length = 0;
    await session.send(text("rpc-cancel"));
    expect(await events.waitFor("turn.done")).toMatchObject({
      type: "turn.done",
      status: "interrupted",
    });
    expect(events.of("error")).toHaveLength(0);

    events.events.length = 0;
    await session.send(text("stop-error-with-notice"));
    expect(await events.waitFor("error")).toMatchObject({
      type: "error",
      code: "model_unavailable",
      retryable: false,
    });
    expect(events.of("status.notice")).toContainEqual(
      expect.objectContaining({ level: "warning", title: "Upstream delay" }),
    );

    events.events.length = 0;
    await session.send(text("stop-refusal"));
    expect(await events.waitFor("error")).toMatchObject({
      type: "error",
      code: "content_filtered",
      nativeCode: "refusal",
      retryable: false,
    });
  });
});
